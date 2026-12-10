#!/usr/bin/env node
/**
 * filter-sourcemaps.js
 *
 * Prepare the Next.js / Turbopack production source maps of the GetMentor
 * build for Grafana Faro upload, and keep the published static tree free of
 * debug-only source map artifacts.
 *
 * The previous implementation removed third-party `sources` but replaced the
 * whole `mappings` string with `''`, which destroyed every mapping and made
 * the `src/` locations unresolvable after filtering. This version:
 *
 *  1. Decodes the VLQ mappings and rewrites them so source indices point at
 *     the compacted, application-only `sources` array. Segments belonging to
 *     removed (third-party) sources are dropped.
 *  2. Emits a sourceless "tombstone" segment at the generated column of every
 *     dropped segment. A source-map consumer therefore resolves the column
 *     range occupied by third-party code to *no* source, while application
 *     segments immediately before and after that range keep their exact
 *     generated line/column -> repository file/line/column mapping.
 *  3. Removes third-party entries from `sources` and `sourcesContent`, so the
 *     maps uploaded to Faro never contain third-party source bodies.
 *  4. Remaps `ignoreList` / `x_google_ignoreList` to the compacted indices.
 *  5. Handles indexed maps (`{ version, sections: [{ offset, map }] }`) by
 *     filtering every section independently and dropping emptied sections.
 *  6. Strips `//# sourceMappingURL=...` (JavaScript) and
 *     `/*# sourceMappingURL=... *\/` (CSS / block) directives from the
 *     shipped `.js` / `.css` assets, including inline `data:` maps. Only
 *     directives that really start a comment line are touched, so string
 *     literals that merely mention the API (e.g. a bundled source-map
 *     library) are preserved.
 *  7. With `--clean` (or `FARO_CLEAN_MAPS=1`) deletes every `.map` file after
 *     processing, producing a delivery directory whose map URLs 404.
 *
 * The transformation is deterministic and idempotent: filtering an already
 * filtered map (for example when `yarn faro:filter-sourcemaps` was run by hand
 * before `yarn faro:sourcemaps` runs it again) produces the same maps and the
 * same asset contents as filtering the original build once.
 *
 * Usage:
 *   node scripts/filter-sourcemaps.js [--dir <staticDir>] [--clean] [--verbose]
 *
 * Default static directory: <cwd>/.next/static (keeps the existing
 * `yarn faro:filter-sourcemaps` command unchanged).
 */

const fs = require('fs')
const path = require('path')

const DEFAULT_STATIC_DIR = path.join(process.cwd(), '.next', 'static')

// ---------------------------------------------------------------------------
// VLQ (Base64 Variable-Length Quantity) codec, per the source map spec.
// Each Base64 digit carries 6 bits: low 5 bits of data and the top bit as
// the continuation flag. The least significant bit of the decoded value is
// the sign; the remaining bits are the magnitude (zig-zag encoding).
// ---------------------------------------------------------------------------

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const BASE64_INDEX = new Map(Array.from(BASE64_CHARS, (char, index) => [char, index]))
const VLQ_DATA_MASK = 0x1f // 5 data bits
const VLQ_CONTINUATION_BIT = 0x20 // 6th bit

/**
 * Decode one VLQ value starting at `position` in `input`.
 * @param {string} input
 * @param {number} position
 * @returns {{ value: number, position: number }} The signed delta and the
 *          position immediately after the encoded value.
 */
function decodeVlqNumber(input, position) {
  let result = 0
  let shift = 0
  let digit = 0

  do {
    const char = input[position++]
    digit = BASE64_INDEX.get(char)
    if (digit === undefined) {
      throw new Error(`Invalid VLQ base64 character ${JSON.stringify(char)} at position ${position - 1}`)
    }
    result += (digit & VLQ_DATA_MASK) << shift
    shift += 5
  } while (digit & VLQ_CONTINUATION_BIT)

  const isNegative = result & 1
  const magnitude = result >> 1
  return { value: isNegative ? -magnitude : magnitude, position }
}

/**
 * Encode a signed integer as a VLQ string.
 * @param {number} value
 * @returns {string}
 */
function encodeVlqNumber(value) {
  let zigZag = value < 0 ? (-value << 1) | 1 : value << 1
  let encoded = ''

  do {
    let digit = zigZag & VLQ_DATA_MASK
    zigZag >>= 5
    if (zigZag > 0) {
      digit |= VLQ_CONTINUATION_BIT
    }
    encoded += BASE64_CHARS[digit]
  } while (zigZag > 0)

  return encoded
}

/**
 * Decode a source map `mappings` string into absolute segment coordinates.
 *
 * The returned structure is an array of generated lines; each line is an
 * array of segments sorted by generated column. A segment always has
 * `generatedColumn`; the source-related fields are present only when the
 * segment carries them:
 *   { generatedColumn, sourceIndex?, originalLine?, originalColumn?, nameIndex? }
 *
 * Delta state for source index / original line / original column / name
 * index spans the whole mapping stream; the generated-column delta resets
 * at every line (each `;`).
 *
 * @param {string} mappings
 * @returns {Array<Array<{generatedColumn: number, sourceIndex?: number, originalLine?: number, originalColumn?: number, nameIndex?: number}>>}
 */
function decodeMappings(mappings) {
  const lines = []
  let sourceIndex = 0
  let originalLine = 0
  let originalColumn = 0
  let nameIndex = 0

  const rawLines = typeof mappings === 'string' ? mappings.split(';') : []

  for (const rawLine of rawLines) {
    let generatedColumn = 0
    /** @type {Array<object>} */
    const segments = []

    if (rawLine.length > 0) {
      for (const rawSegment of rawLine.split(',')) {
        let position = 0

        const generatedDelta = decodeVlqNumber(rawSegment, position)
        position = generatedDelta.position
        generatedColumn += generatedDelta.value

        /** @type {any} */
        const segment = { generatedColumn }

        if (position < rawSegment.length) {
          const delta = decodeVlqNumber(rawSegment, position)
          position = delta.position
          sourceIndex += delta.value
          segment.sourceIndex = sourceIndex
        }
        if (position < rawSegment.length) {
          const delta = decodeVlqNumber(rawSegment, position)
          position = delta.position
          originalLine += delta.value
          segment.originalLine = originalLine
        }
        if (position < rawSegment.length) {
          const delta = decodeVlqNumber(rawSegment, position)
          position = delta.position
          originalColumn += delta.value
          segment.originalColumn = originalColumn
        }
        if (position < rawSegment.length) {
          const delta = decodeVlqNumber(rawSegment, position)
          position = delta.position
          nameIndex += delta.value
          segment.nameIndex = nameIndex
        }

        segments.push(segment)
      }
    }

    lines.push(segments)
  }

  return lines
}

/**
 * Encode absolute segment coordinates back into a source map `mappings`
 * string, recomputing all VLQ deltas. Lines that contain no segments become
 * empty strings, preserving the number of generated lines (and therefore
 * generated line coordinates) exactly.
 *
 * @param {Array<Array<object>>} lines
 * @returns {string}
 */
function encodeMappings(lines) {
  // Delta state for the source-related fields spans the whole mapping stream
  // and is NOT reset at line boundaries; only the generated-column delta
  // restarts at 0 for every generated line.
  let sourceIndex = 0
  let originalLine = 0
  let originalColumn = 0
  let nameIndex = 0

  return lines
    .map(segments => {
      let generatedColumn = 0

      return segments
        .map(segment => {
          let encoded = encodeVlqNumber(segment.generatedColumn - generatedColumn)
          generatedColumn = segment.generatedColumn

          if (segment.sourceIndex !== undefined && segment.sourceIndex !== null) {
            encoded += encodeVlqNumber(segment.sourceIndex - sourceIndex)
            sourceIndex = segment.sourceIndex

            encoded += encodeVlqNumber(segment.originalLine - originalLine)
            originalLine = segment.originalLine

            encoded += encodeVlqNumber(segment.originalColumn - originalColumn)
            originalColumn = segment.originalColumn

            if (segment.nameIndex !== undefined && segment.nameIndex !== null) {
              encoded += encodeVlqNumber(segment.nameIndex - nameIndex)
              nameIndex = segment.nameIndex
            }
          }

          return encoded
        })
        .join(',')
    })
    .join(';')
}

/**
 * Decide whether a source-map `sources` entry belongs to the application
 * (the repository's own `src/` code or other project-root files) rather than
 * a third-party dependency.
 *
 * Recognised forms:
 *  - Turbopack: `turbopack:///[project]/src/...`,
 *    `turbopack:///[project]/node_modules/...` (excluded),
 *    `turbopack:///[next]/...` (Next internals, not project sources)
 *  - webpack:   `webpack:///<name>/./src/...` or `webpack:///./src/...`
 *  - plain file / URL paths containing `/src/` outside `node_modules`
 *
 * @param {string} source
 * @returns {boolean}
 */
function isAppSource(source) {
  if (typeof source !== 'string' || source.length === 0) {
    return false
  }

  // Turbopack project sources (the build used by this repository).
  if (source.includes('[project]/src/')) {
    return true
  }

  // Any `[project]/...` entry that is not a node_modules dependency is a
  // project-root file (config, scripts, etc.).
  if (source.includes('[project]/') && !source.includes('node_modules')) {
    return true
  }

  // webpack-style source paths, e.g. webpack://getmentor/./src/pages/x.tsx
  if (/webpack:\/\/\/?(?:[^/]+\/)?\.?\/?src\//.test(source)) {
    return true
  }

  // Plain repository paths / file URLs pointing at src outside node_modules.
  if (source.includes('/src/') || source.includes('\\src\\')) {
    return !source.includes('node_modules')
  }

  return false
}

/**
 * Remap an `ignoreList` (or the legacy `x_google_ignoreList`) from old
 * source indices to the compacted indices. Entries pointing at removed
 * sources are dropped; duplicates are collapsed.
 *
 * @param {number[]|undefined} ignoreList
 * @param {Map<number, number>} oldToNewIndex
 * @returns {number[]|undefined}
 */
function remapIgnoreList(ignoreList, oldToNewIndex) {
  if (!Array.isArray(ignoreList)) {
    return undefined
  }

  const remapped = []
  for (const oldIndex of ignoreList) {
    const newIndex = oldToNewIndex.get(oldIndex)
    if (newIndex !== undefined && !remapped.includes(newIndex)) {
      remapped.push(newIndex)
    }
  }
  return remapped.length > 0 ? remapped : undefined
}

/**
 * Rewrite a single source map so that it only references application
 * sources, with valid, position-accurate mappings.
 *
 * Returns `null` when the map (or one of its indexed sections) contains no
 * application sources at all; the caller then removes the map file.
 *
 * The output is canonical for a given input, so applying the transform
 * repeatedly is idempotent.
 *
 * @param {any} map parsed source map JSON
 * @returns {any|null} filtered source map JSON
 */
function rewriteSourceMap(map) {
  if (!map || typeof map !== 'object') {
    throw new Error('Source map is not a JSON object')
  }

  // Indexed source map: rewrite every section independently. Section offsets
  // stay untouched because the inner mappings keep their generated
  // coordinates relative to the section. Turbopack may additionally emit an
  // empty top-level `sources: []`, so detection keys off `sections`.
  if (Array.isArray(map.sections)) {
    const sections = []
    for (const section of map.sections) {
      if (!section || typeof section !== 'object' || !section.map) {
        continue
      }
      const rewrittenSectionMap = rewriteSourceMap(section.map)
      if (rewrittenSectionMap !== null) {
        sections.push({ offset: section.offset || { line: 0, column: 0 }, map: rewrittenSectionMap })
      }
    }
    if (sections.length === 0) {
      return null
    }
    return { ...map, sections }
  }

  const sources = Array.isArray(map.sources) ? map.sources : []
  const appOldIndices = sources
    .map((source, index) => (isAppSource(source) ? index : -1))
    .filter(index => index !== -1)

  if (appOldIndices.length === 0) {
    return null
  }

  /** @type {Map<number, number>} */
  const oldToNewIndex = new Map(appOldIndices.map((oldIndex, newIndex) => [oldIndex, newIndex]))

  const decodedLines = decodeMappings(typeof map.mappings === 'string' ? map.mappings : '')

  const rewrittenLines = decodedLines.map(segments => {
    /** @type {Array<object>} */
    const rewrittenSegments = []
    /** @type {Set<number>} */
    const tombstonedColumns = new Set()

    for (const segment of segments) {
      if (segment.sourceIndex === undefined || segment.sourceIndex === null) {
        // Source-less segment (generated-column marker): keep it verbatim.
        rewrittenSegments.push(segment)
        continue
      }

      if (oldToNewIndex.has(segment.sourceIndex)) {
        // Application segment: compact the source index; all absolute
        // coordinates are preserved and re-encoded below.
        rewrittenSegments.push({
          ...segment,
          sourceIndex: oldToNewIndex.get(segment.sourceIndex),
        })
      } else if (!tombstonedColumns.has(segment.generatedColumn)) {
        // Third-party segment removed: leave an explicit sourceless marker at
        // the same generated column. Lookups inside the stripped column range
        // then return no source instead of falling back to the preceding
        // application segment.
        rewrittenSegments.push({ generatedColumn: segment.generatedColumn })
        tombstonedColumns.add(segment.generatedColumn)
      }
    }

    // Valid maps are ordered, but sorting makes the rewrite robust and keeps
    // the canonical output stable. Array.prototype.sort is stable in Node 22.
    return rewrittenSegments.sort((a, b) => a.generatedColumn - b.generatedColumn)
  })

  /** @type {any} */
  const result = {
    version: map.version || 3,
    sources: appOldIndices.map(oldIndex => sources[oldIndex]),
  }

  if (Array.isArray(map.sourcesContent)) {
    result.sourcesContent = appOldIndices.map(oldIndex =>
      Object.prototype.hasOwnProperty.call(map.sourcesContent, oldIndex)
        ? map.sourcesContent[oldIndex]
        : null,
    )
  }

  if (Array.isArray(map.names)) {
    // Names are identifier tokens, not source bodies; keeping the full array
    // keeps name indices in retained segments valid.
    result.names = map.names
  }

  result.mappings = encodeMappings(rewrittenLines)

  const remappedIgnoreList = remapIgnoreList(map.ignoreList ?? map.x_google_ignoreList, oldToNewIndex)
  if (remappedIgnoreList) {
    result.ignoreList = remappedIgnoreList
  }

  // Preserve any other standard/unknown fields (file, sourceRoot, ...).
  const handledKeys = new Set([
    'version',
    'sources',
    'sourcesContent',
    'names',
    'mappings',
    'ignoreList',
    'x_google_ignoreList',
    'sections',
  ])
  for (const key of Object.keys(map)) {
    if (!handledKeys.has(key)) {
      result[key] = map[key]
    }
  }

  return result
}

// A real sourceMappingURL directive starts a comment on its own line (the
// Turbopack/Next output places it at EOF). Anchoring on the line start means
// the patterns never match the same text inside a minified string literal.
const JS_LINE_DIRECTIVE_RE = /(^|\r?\n)[ \t]*\/\/[#@][ \t]*sourceMappingURL=[^\r\n]*/g
const BLOCK_DIRECTIVE_RE = /(^|\r?\n)[ \t]*\/\*[#@]?[ \t]*sourceMappingURL=[\s\S]*?\*\//g

/**
 * Remove sourceMappingURL directives (external `.map` references and inline
 * `data:` maps) from JavaScript/CSS asset contents.
 *
 * @param {string} content asset file contents
 * @returns {{ content: string, removed: number }}
 */
function stripSourceMappingDirectives(content) {
  if (typeof content !== 'string' || !content.includes('sourceMappingURL')) {
    return { content, removed: 0 }
  }

  let removed = 0

  const withoutLineDirectives = content.replace(JS_LINE_DIRECTIVE_RE, (match, lineBreak) => {
    removed += 1
    return lineBreak
  })

  const withoutBlockDirectives = withoutLineDirectives.replace(BLOCK_DIRECTIVE_RE, (match, lineBreak) => {
    removed += 1
    return lineBreak
  })

  return { content: withoutBlockDirectives, removed }
}

/**
 * Recursively find files matching a predicate under `dir`.
 * @param {string} dir
 * @param {(name: string) => boolean} matcher
 * @returns {string[]} absolute file paths
 */
function findFiles(dir, matcher) {
  /** @type {string[]} */
  const results = []

  /**
   * @param {string} current
   */
  function walk(current) {
    const entries = fs.readdirSync(current, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name)
      if (entry.isDirectory()) {
        walk(fullPath)
      } else if (entry.isFile() && matcher(entry.name)) {
        results.push(fullPath)
      }
    }
  }

  walk(dir)
  return results
}

/**
 * Recursively find all `.map` files.
 * @param {string} dir
 * @returns {string[]}
 */
function findMapFiles(dir) {
  return findFiles(dir, name => name.endsWith('.map'))
}

const ASSET_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.css'])

/**
 * @typedef {Object} ProcessOptions
 * @property {boolean} [cleanMaps] delete every .map after processing (delivery mode)
 * @property {boolean} [verbose] log per-file actions
 * @property {(message?: string) => void} [log]
 */

/**
 * Process a static output directory: rewrite/filter maps, strip mapping
 * directives from shipped assets, and optionally remove the map files.
 *
 * @param {string} staticDir absolute path of the `.next/static` tree
 * @param {ProcessOptions} [options]
 * @returns {{
 *   mapFiles: number,
 *   mapsRewritten: number,
 *   mapsKept: number,
 *   mapsRemoved: number,
 *   mapsDeleted: number,
 *   assetsScanned: number,
 *   assetsStripped: number,
 *   directivesRemoved: number,
 *   errors: Array<{ file: string, error: string }>
 * }}
 */
function processStaticDirectory(staticDir, options = {}) {
  const { cleanMaps = false, verbose = false, log = console.log } = options
  const errors = []

  if (!fs.existsSync(staticDir) || !fs.statSync(staticDir).isDirectory()) {
    throw new Error(`Static directory does not exist: ${staticDir}`)
  }

  const mapFiles = findMapFiles(staticDir)

  let mapsRewritten = 0
  let mapsKept = 0
  let mapsRemoved = 0
  let mapsDeleted = 0
  let totalSizeBefore = 0
  let totalSizeAfter = 0

  for (const fullPath of mapFiles) {
    const relativePath = path.relative(staticDir, fullPath)
    const sizeBefore = fs.statSync(fullPath).size
    totalSizeBefore += sizeBefore

    try {
      const rawContent = fs.readFileSync(fullPath, 'utf8')
      const map = JSON.parse(rawContent)
      const rewritten = rewriteSourceMap(map)

      if (rewritten === null) {
        // No application sources in this map: drop it entirely.
        fs.unlinkSync(fullPath)
        mapsRemoved += 1
        if (verbose) {
          log(`Removed: ${relativePath} (no app sources)`)
        }
        continue
      }

      const serialized = JSON.stringify(rewritten)
      const originalAlreadyCanonical = rawContent === serialized
      fs.writeFileSync(fullPath, serialized)
      const sizeAfter = Buffer.byteLength(serialized, 'utf8')
      totalSizeAfter += sizeAfter

      if (originalAlreadyCanonical) {
        mapsKept += 1
        if (verbose) {
          log(`Kept: ${relativePath} (already application-only)`)
        }
      } else {
        mapsRewritten += 1
        if (verbose) {
          const sourceCount = Array.isArray(rewritten.sources)
            ? rewritten.sources.length
            : rewritten.sections?.reduce((sum, section) => sum + (section.map.sources?.length || 0), 0) || 0
          log(
            `Rewrote: ${relativePath} (${sourceCount} app source(s), ${(sizeBefore / 1024).toFixed(0)}KB -> ${(sizeAfter / 1024).toFixed(0)}KB)`,
          )
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      errors.push({ file: relativePath, error: message })
      log(`Error processing ${relativePath}: ${message}`)
      // Keep the original map on disk so an upload attempt can still proceed;
      // count it as kept for the size summary.
      mapsKept += 1
      totalSizeAfter += sizeBefore
    }
  }

  // Strip sourceMappingURL directives from every shipped script/style.
  const assetFiles = findFiles(staticDir, name => ASSET_EXTENSIONS.has(path.extname(name).toLowerCase()))
  let assetsScanned = 0
  let assetsStripped = 0
  let directivesRemoved = 0

  for (const fullPath of assetFiles) {
    assetsScanned += 1
    const relativePath = path.relative(staticDir, fullPath)
    try {
      const content = fs.readFileSync(fullPath, 'utf8')
      if (!content.includes('sourceMappingURL')) {
        continue
      }
      const { content: stripped, removed } = stripSourceMappingDirectives(content)
      if (removed > 0 && stripped !== content) {
        fs.writeFileSync(fullPath, stripped)
        assetsStripped += 1
        directivesRemoved += removed
        if (verbose) {
          log(`Stripped ${removed} sourceMappingURL directive(s): ${relativePath}`)
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      errors.push({ file: relativePath, error: message })
      log(`Error stripping directives from ${relativePath}: ${message}`)
    }
  }

  // Delivery mode: no standalone maps may ship. The normal Faro upload flow
  // already deletes maps after a successful upload (faro-cli default), but
  // when upload is skipped (empty Faro settings) --clean makes the delivery
  // tree clean on its own.
  if (cleanMaps) {
    const remainingMaps = findMapFiles(staticDir)
    for (const fullPath of remainingMaps) {
      try {
        fs.unlinkSync(fullPath)
        mapsDeleted += 1
        if (verbose) {
          log(`Deleted map for delivery: ${path.relative(staticDir, fullPath)}`)
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        errors.push({ file: path.relative(staticDir, fullPath), error: message })
      }
    }
  }

  log(
    `Source maps: ${mapsKept} kept, ${mapsRewritten} rewritten, ${mapsRemoved} removed` +
      (cleanMaps ? `, ${mapsDeleted} deleted for delivery` : ''),
  )
  log(
    `Assets: ${assetsStripped}/${assetsScanned} scripts/styles stripped ` +
      `(${directivesRemoved} sourceMappingURL directive(s) removed)`,
  )
  log(
    `Map size: ${(totalSizeBefore / 1024 / 1024).toFixed(1)}MB -> ` +
      `${(totalSizeAfter / 1024 / 1024).toFixed(1)}MB`,
  )

  return {
    mapFiles: mapFiles.length,
    mapsRewritten,
    mapsKept,
    mapsRemoved,
    mapsDeleted,
    assetsScanned,
    assetsStripped,
    directivesRemoved,
    errors,
  }
}

/**
 * Minimal CLI argument parser.
 * @param {string[]} argv
 * @returns {{ dir?: string, cleanMaps: boolean, verbose: boolean, help: boolean }}
 */
function parseArgs(argv) {
  const options = { cleanMaps: false, verbose: false, help: false }

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--clean') {
      options.cleanMaps = true
    } else if (arg === '--verbose' || arg === '-v') {
      options.verbose = true
    } else if (arg === '--help' || arg === '-h') {
      options.help = true
    } else if (arg === '--dir' || arg === '-d') {
      index += 1
      options.dir = argv[index]
    } else if (arg.startsWith('--dir=')) {
      options.dir = arg.slice('--dir='.length)
    }
    // Unknown arguments (e.g. flags meant for a chained faro-cli invocation
    // that yarn appends elsewhere) are intentionally ignored here.
  }

  if (process.env.FARO_CLEAN_MAPS === '1' || process.env.FARO_CLEAN_MAPS === 'true') {
    options.cleanMaps = true
  }
  if (process.env.VERBOSE === '1' || process.env.VERBOSE === 'true') {
    options.verbose = true
  }

  return options
}

const HELP_TEXT = [
  'filter-sourcemaps — keep application sources for Faro and sanitize the delivery tree',
  '',
  'Usage: node scripts/filter-sourcemaps.js [options]',
  '',
  'Options:',
  '  -d, --dir <path>   Static directory to process (default: ./.next/static)',
  '      --clean         Delete all .map files after processing (clean delivery)',
  '  -v, --verbose       Log per-file actions',
  '  -h, --help          Show this help',
  '',
  'Environment:',
  '  VERBOSE=1           Equivalent to --verbose',
  '  FARO_CLEAN_MAPS=1   Equivalent to --clean',
].join('\n')

/**
 * CLI entry point.
 * @param {string[]} [argv]
 * @param {string} [cwd]
 * @returns {Promise<ReturnType<typeof processStaticDirectory>|null>}
 */
async function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  const args = parseArgs(argv)
  if (args.help) {
    console.log(HELP_TEXT)
    return null
  }

  const staticDir = path.resolve(cwd, args.dir || path.join('.next', 'static'))
  return processStaticDirectory(staticDir, { cleanMaps: args.cleanMaps, verbose: args.verbose })
}

module.exports = {
  BASE64_CHARS,
  decodeVlqNumber,
  encodeVlqNumber,
  decodeMappings,
  encodeMappings,
  isAppSource,
  remapIgnoreList,
  rewriteSourceMap,
  stripSourceMappingDirectives,
  findMapFiles,
  findFiles,
  processStaticDirectory,
  parseArgs,
  main,
  DEFAULT_STATIC_DIR,
}

// Run as a script (`yarn faro:filter-sourcemaps` / `node scripts/filter-sourcemaps.js`).
if (require.main === module) {
  main()
    .then(result => {
      if (result && result.errors.length > 0) {
        console.error(`filter-sourcemaps completed with ${result.errors.length} error(s)`)
        process.exitCode = 1
      }
    })
    .catch(error => {
      console.error('Failed to filter source maps:', error)
      process.exit(1)
    })
}
