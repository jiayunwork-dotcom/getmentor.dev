'use strict'

/**
 * Regression tests for scripts/filter-sourcemaps.js — the release + Faro
 * troubleshooting source-map pipeline.
 *
 * These tests pin the two regressions called out in the release scenario:
 *   1. The old filter blanked `mappings`, so `src/` locations became
 *      unresolvable after filtering. Mappings must be rewritten with
 *      compacted source indices and stay position-accurate.
 *   2. Third-party column ranges on a shared generated line must resolve to
 *      no source after filtering, while application positions on both sides
 *      stay exact and the uploaded maps contain no third-party source body.
 *
 * The CLI-level tests exercise the exact existing command
 * (`node scripts/filter-sourcemaps.js`, i.e. `yarn faro:filter-sourcemaps`)
 * on hermetic temporary `.next/static` trees.
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const { SourceMapConsumer } = require('source-map')

const filter = require('../filter-sourcemaps')
const {
  APP_BEFORE_SOURCE,
  VENDOR_SOURCE,
  APP_AFTER_SOURCE,
  VENDOR_BODY,
  APP_BEFORE_BODY,
  APP_AFTER_BODY,
  buildMixedMap,
  buildVendorOnlyMap,
  buildAppCssMap,
  writeFixtureStaticTree,
} = require('../test-helpers/sourcemap-fixture')

const SCRIPT_PATH = path.join(__dirname, '..', 'filter-sourcemaps.js')

/** Resolve a generated position with the standard source-map consumer. */
function resolve(mapJson, line, column) {
  return new SourceMapConsumer(mapJson).originalPositionFor({ line, column })
}

function collectMapFiles(dir) {
  return filter.findMapFiles(dir)
}

describe('VLQ codec', () => {
  it('round-trips signed integers across the full range used by mappings', () => {
    const values = [0, 1, -1, 2, -2, 40, -40, 127, -128, 16383, -16384, 100000]
    for (const value of values) {
      const encoded = filter.encodeVlqNumber(value)
      const decoded = filter.decodeVlqNumber(encoded, 0)
      expect(decoded.value).toBe(value)
      expect(decoded.position).toBe(encoded.length)
    }
  })

  it('uses canonical source-map VLQ vectors', () => {
    // encodeVlqNumber applies zig-zag then 5-bit VLQ: 0 -> 'A', 2 -> 'E'.
    expect(filter.encodeVlqNumber(0)).toBe('A')
    expect(filter.encodeVlqNumber(2)).toBe('E')
    expect(filter.decodeVlqNumber('AA', 0).value).toBe(0)
  })
})

describe('isAppSource', () => {
  it('recognises Turbopack project src sources', () => {
    expect(
      filter.isAppSource('turbopack:///[project]/src/pages/privacy.tsx'),
    ).toBe(true)
    expect(
      filter.isAppSource(
        'turbopack:///[project]/src/components/layout/NavHeader.module.css [client] (css module)',
      ),
    ).toBe(true)
    expect(filter.isAppSource('turbopack:///[project]/next.config.js')).toBe(true)
  })

  it('rejects node_modules and Next-internal sources', () => {
    expect(
      filter.isAppSource('turbopack:///[project]/node_modules/react/cjs/react.production.js'),
    ).toBe(false)
    expect(
      filter.isAppSource('turbopack:///[project]/node_modules/@grafana/faro-web-sdk/dist/index.js'),
    ).toBe(false)
    expect(filter.isAppSource('turbopack:///[next]/entry/page-loader.ts')).toBe(false)
  })

  it('recognises webpack and plain repository paths', () => {
    expect(filter.isAppSource('webpack://getmentor/./src/lib/faro.ts')).toBe(true)
    expect(filter.isAppSource('webpack:///./src/pages/index.tsx')).toBe(true)
    expect(filter.isAppSource('/workspace/src/server/mentors-data.ts')).toBe(true)
    expect(filter.isAppSource('/workspace/node_modules/lodash/lodash.js')).toBe(false)
    expect(filter.isAppSource('')).toBe(false)
  })
})

describe('rewriteSourceMap — the release column-interval scenario', () => {
  let original
  let filtered

  beforeEach(() => {
    original = buildMixedMap()
    filtered = filter.rewriteSourceMap(original)
  })

  it('keeps only application sources and their content', () => {
    expect(filtered.sources).toEqual([APP_BEFORE_SOURCE, APP_AFTER_SOURCE])
    expect(filtered.sources).not.toContain(VENDOR_SOURCE)
    expect(filtered.sourcesContent).toEqual([APP_BEFORE_BODY, APP_AFTER_BODY])
    const serialized = JSON.stringify(filtered)
    expect(serialized).not.toContain('VENDOR-THIRD-PARTY-SECRET-BODY-MARKER')
    expect(serialized).not.toContain('vendorSecret')
    expect(serialized).toContain('APP-BEFORE-BODY-MARKER')
    expect(serialized).toContain('APP-AFTER-BODY-MARKER')
  })

  it('does not blank the mappings (the original regression)', () => {
    expect(typeof filtered.mappings).toBe('string')
    expect(filtered.mappings.length).toBeGreaterThan(0)
    // The broken implementation produced mappings === ''.
    expect(filtered.mappings).not.toBe('')
  })

  it('resolves the application position before the third-party interval exactly', () => {
    // Generated line 1 (1-based), column 0 -> BeforePanel.tsx line 10 col 2.
    const before = resolve(filtered, 1, 0)
    expect(before.source).toBe(APP_BEFORE_SOURCE)
    expect(before.line).toBe(10)
    expect(before.column).toBe(2)
    expect(before.name).toBe('renderBefore')
  })

  it('resolves the application position after the third-party interval exactly', () => {
    // Generated line 1, column 80 -> Privacy.tsx line 20 col 5.
    const after = resolve(filtered, 1, 80)
    expect(after.source).toBe(APP_AFTER_SOURCE)
    expect(after.line).toBe(20)
    expect(after.column).toBe(5)
    expect(after.name).toBe('PrivacyPage')
  })

  it('makes every column inside the third-party range resolve to no source', () => {
    // Vendor segments occupy columns 40..60 on the same generated line; the
    // tombstone markers must make lookups across the whole interval empty.
    for (const column of [40, 41, 50, 55, 60, 61, 70, 79]) {
      const position = resolve(filtered, 1, column)
      expect(position.source).toBeNull()
      expect(position.line).toBeNull()
      expect(position.column).toBeNull()
    }
  })

  it('emits sourceless tombstone segments at the removed vendor columns', () => {
    const lines = filter.decodeMappings(filtered.mappings)
    const line = lines[0]
    const tombstones = line.filter(segment => segment.sourceIndex === undefined)
    const tombstoneColumns = tombstones.map(segment => segment.generatedColumn)
    expect(tombstoneColumns).toEqual(expect.arrayContaining([40, 60]))

    const mappedColumns = line
      .filter(segment => segment.sourceIndex !== undefined)
      .map(segment => segment.generatedColumn)
    // Only the two application anchors remain mapped.
    expect(mappedColumns).toEqual([0, 80])
  })

  it('remaps ignoreList indices onto the compacted sources', () => {
    // Original ignoreList [1] pointed at the vendor source (old index 1),
    // which is removed, so the remapped ignoreList is empty/omitted.
    expect(filtered.ignoreList).toBeUndefined()
  })

  it('is deterministic and idempotent', () => {
    const secondPass = filter.rewriteSourceMap(filtered)
    expect(JSON.stringify(secondPass)).toBe(JSON.stringify(filtered))

    // Re-decoding the twice-filtered map yields identical resolution.
    expect(resolve(secondPass, 1, 0)).toEqual(resolve(filtered, 1, 0))
    expect(resolve(secondPass, 1, 80)).toEqual(resolve(filtered, 1, 80))
    expect(resolve(secondPass, 1, 50).source).toBeNull()
  })

  it('returns null when a map has no application sources', () => {
    expect(filter.rewriteSourceMap(buildVendorOnlyMap())).toBeNull()
  })

  it('keeps a map that contains only application sources usable', () => {
    const appCss = buildAppCssMap()
    const rewritten = filter.rewriteSourceMap(appCss)
    expect(rewritten.sources).toEqual(['turbopack:///[project]/src/styles/globals.css'])
    const position = resolve(rewritten, 1, 0)
    expect(position.source).toBe('turbopack:///[project]/src/styles/globals.css')
    expect(position.line).toBe(1)
    expect(position.column).toBe(0)
  })
})

describe('rewriteSourceMap — multi-line delta state', () => {
  it('keeps source/line/name delta state across generated line boundaries', () => {
    // Two generated lines. Line 2 reuses source index 0 but advances the
    // original line and name index; the encoder must not reset cross-line
    // VLQ state at the ';' boundary.
    const map = {
      version: 3,
      sources: ['turbopack:///[project]/src/pages/Multi.tsx', VENDOR_SOURCE],
      sourcesContent: ['// multi app\n', VENDOR_BODY],
      names: ['firstName', 'secondName'],
      mappings: filter.encodeMappings([
        [
          { generatedColumn: 0, sourceIndex: 0, originalLine: 0, originalColumn: 0, nameIndex: 0 },
          { generatedColumn: 30, sourceIndex: 1, originalLine: 10, originalColumn: 0, nameIndex: 1 },
        ],
        [
          // Next generated line: generated column restarts at 0; source and
          // original coordinates continue the stream-level delta chain.
          { generatedColumn: 0, sourceIndex: 0, originalLine: 40, originalColumn: 12, nameIndex: 1 },
          { generatedColumn: 25, sourceIndex: 0, originalLine: 41, originalColumn: 3, nameIndex: 1 },
        ],
      ]),
    }

    const rewritten = filter.rewriteSourceMap(map)
    expect(rewritten.sources).toEqual(['turbopack:///[project]/src/pages/Multi.tsx'])

    const consumer = new SourceMapConsumer(rewritten)
    const line1 = consumer.originalPositionFor({ line: 1, column: 0 })
    expect(line1.source).toContain('src/pages/Multi.tsx')
    expect(line1.line).toBe(1)
    expect(line1.column).toBe(0)

    const line2First = consumer.originalPositionFor({ line: 2, column: 0 })
    expect(line2First.source).toContain('src/pages/Multi.tsx')
    expect(line2First.line).toBe(41)
    expect(line2First.column).toBe(12)
    expect(line2First.name).toBe('secondName')

    const line2Second = consumer.originalPositionFor({ line: 2, column: 25 })
    expect(line2Second.line).toBe(42)
    expect(line2Second.column).toBe(3)
    expect(line2Second.name).toBe('secondName')

    // Vendor segment on line 1 becomes a tombstone -> no source at col 30.
    expect(consumer.originalPositionFor({ line: 1, column: 30 }).source).toBeNull()
  })
})

describe('rewriteSourceMap — indexed sections maps (CSS)', () => {
  it('filters each section and drops sections without app sources', () => {
    // Mirrors the real Turbopack CSS map, which carries an empty top-level
    // `sources: []` together with `sections`.
    const indexed = {
      version: 3,
      sources: [],
      sections: [
        { offset: { line: 0, column: 0 }, map: buildAppCssMap() },
        { offset: { line: 1, column: 0 }, map: buildVendorOnlyMap() },
      ],
    }

    const rewritten = filter.rewriteSourceMap(indexed)
    expect(rewritten.sources).toEqual([])
    expect(rewritten.sections).toHaveLength(1)
    expect(rewritten.sections[0].offset).toEqual({ line: 0, column: 0 })
    expect(rewritten.sections[0].map.sources).toEqual([
      'turbopack:///[project]/src/styles/globals.css',
    ])
    expect(JSON.stringify(rewritten)).not.toContain('VENDOR-ONLY-BODY-MARKER')

    // Idempotent even with the empty top-level sources.
    expect(JSON.stringify(filter.rewriteSourceMap(rewritten))).toBe(
      JSON.stringify(rewritten),
    )
  })

  it('returns null when every section is third-party', () => {
    const indexed = {
      version: 3,
      sources: [],
      sections: [{ offset: { line: 0, column: 0 }, map: buildVendorOnlyMap() }],
    }
    expect(filter.rewriteSourceMap(indexed)).toBeNull()
  })
})

describe('stripSourceMappingDirectives', () => {
  it('removes the trailing JavaScript line directive', () => {
    const content = 'var code = 1;\n\n//# sourceMappingURL=app-chunk.js.map'
    const result = filter.stripSourceMappingDirectives(content)
    expect(result.removed).toBe(1)
    expect(result.content).not.toContain('sourceMappingURL')
    expect(result.content).toContain('var code = 1;')
  })

  it('removes CSS block directives', () => {
    const content = '.a { color: red; }\n/*# sourceMappingURL=styles.css.map */'
    const result = filter.stripSourceMappingDirectives(content)
    expect(result.removed).toBe(1)
    expect(result.content).not.toContain('sourceMappingURL=')
    expect(result.content).toContain('.a { color: red; }')
  })

  it('removes inline data: map directives', () => {
    const dataUri = '//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozfQ=='
    const result = filter.stripSourceMappingDirectives(`code\n${dataUri}`)
    expect(result.removed).toBe(1)
    expect(result.content).not.toContain('data:application/json')
  })

  it('preserves sourceMappingURL text inside minified string literals', () => {
    // A bundled source-map library contains the API name inside strings and
    // regexes on the same generated line; only real comment directives may
    // be removed.
    const codeWithLiterals =
      'var lib = "/*# sourceMappingURL=" + url + " */";' +
      'var re = /\\/\\*\\s*# sourceMappingURL=/g;\n' +
      'tailCode();\n//# sourceMappingURL=chunk.js.map'
    const result = filter.stripSourceMappingDirectives(codeWithLiterals)
    expect(result.removed).toBe(1)
    expect(result.content).toContain('sourceMappingURL=" + url')
    expect(result.content).toContain('sourceMappingURL=/g')
    expect(result.content).toContain('tailCode();')
    expect(result.content).not.toMatch(/\/\/# sourceMappingURL=chunk\.js\.map/)
  })

  it('leaves assets without directives untouched', () => {
    const content = 'console.log("no maps here")\n'
    const result = filter.stripSourceMappingDirectives(content)
    expect(result.removed).toBe(0)
    expect(result.content).toBe(content)
  })
})

describe('processStaticDirectory / CLI (yarn faro:filter-sourcemaps)', () => {
  /** @type {string[]} */
  let roots = []

  afterEach(() => {
    for (const root of roots) {
      fs.rmSync(root, { recursive: true, force: true })
    }
    roots = []
  })

  function track(tree) {
    roots.push(tree.root)
    return tree
  }

  it('rewrites mixed maps, removes app-less maps and strips asset directives', () => {
    const tree = track(writeFixtureStaticTree())
    const result = filter.processStaticDirectory(tree.staticDir)

    expect(result.mapFiles).toBe(3)
    expect(result.mapsRewritten + result.mapsKept).toBe(2) // mixed JS map + app CSS map
    expect(result.mapsRemoved).toBe(1) // vendor-only JS map
    expect(result.assetsStripped).toBe(3)
    expect(result.directivesRemoved).toBe(3)
    expect(result.errors).toHaveLength(0)

    // Vendor map file is gone.
    expect(fs.existsSync(path.join(tree.chunksDir, 'vendor-chunk.js.map'))).toBe(false)

    // Mixed map is valid and keeps the accurate app mappings.
    const mixed = JSON.parse(fs.readFileSync(path.join(tree.chunksDir, 'app-chunk.js.map'), 'utf8'))
    expect(mixed.sources).toEqual([APP_BEFORE_SOURCE, APP_AFTER_SOURCE])
    expect(resolve(mixed, 1, 0)).toMatchObject({ source: APP_BEFORE_SOURCE, line: 10, column: 2 })
    expect(resolve(mixed, 1, 80)).toMatchObject({ source: APP_AFTER_SOURCE, line: 20, column: 5 })
    expect(resolve(mixed, 1, 50).source).toBeNull()

    // Directives are gone from every shipped asset.
    for (const asset of ['app-chunk.js', 'vendor-chunk.js', 'styles.css']) {
      const content = fs.readFileSync(path.join(tree.chunksDir, asset), 'utf8')
      const stripped = filter.stripSourceMappingDirectives(content)
      expect(stripped.removed).toBe(0)
    }
  })

  it('is idempotent across two CLI invocations on the same build', () => {
    const tree = track(writeFixtureStaticTree())

    const first = spawnSync(process.execPath, [SCRIPT_PATH], { cwd: tree.root, encoding: 'utf8' })
    expect(first.status).toBe(0)
    expect(first.stdout).toContain('Source maps:')

    const mapsAfterFirst = collectMapFiles(tree.staticDir).map(file => ({
      file: path.relative(tree.staticDir, file),
      sha: fs.readFileSync(file),
    }))
    const assetsAfterFirst = ['app-chunk.js', 'vendor-chunk.js', 'styles.css'].map(name => ({
      name,
      bytes: fs.readFileSync(path.join(tree.chunksDir, name)),
    }))

    // Simulate someone having run the filter by hand, then the command inside
    // `yarn faro:sourcemaps` running the filter a second time.
    const second = spawnSync(process.execPath, [SCRIPT_PATH], { cwd: tree.root, encoding: 'utf8' })
    expect(second.status).toBe(0)
    expect(second.stdout).toContain('Source maps:')
    // The second pass reports every remaining map as already application-only.
    expect(second.stdout).toMatch(/Source maps: \d+ kept, 0 rewritten, 0 removed/)

    const mapsAfterSecond = new Map(
      collectMapFiles(tree.staticDir).map(file => [
        path.relative(tree.staticDir, file),
        fs.readFileSync(file),
      ]),
    )
    expect(mapsAfterSecond.size).toBe(mapsAfterFirst.length)
    for (const { file, sha } of mapsAfterFirst) {
      expect(mapsAfterSecond.get(file)).toEqual(sha)
    }
    for (const { name, bytes } of assetsAfterFirst) {
      expect(fs.readFileSync(path.join(tree.chunksDir, name))).toEqual(bytes)
    }
  })

  it('supports --clean so a delivery tree contains no standalone maps', () => {
    const tree = track(writeFixtureStaticTree())
    const run = spawnSync(process.execPath, [SCRIPT_PATH, '--clean'], {
      cwd: tree.root,
      encoding: 'utf8',
    })
    expect(run.status).toBe(0)
    expect(run.stdout).toContain('deleted for delivery')
    expect(collectMapFiles(tree.staticDir)).toHaveLength(0)

    // And --dir can target an arbitrary static directory.
    const other = track(writeFixtureStaticTree())
    const runDir = spawnSync(
      process.execPath,
      [SCRIPT_PATH, '--dir', other.staticDir, '--clean', '--verbose'],
      { cwd: os.tmpdir(), encoding: 'utf8' },
    )
    expect(runDir.status).toBe(0)
    expect(collectMapFiles(other.staticDir)).toHaveLength(0)
  })

  it('fails cleanly when the static directory does not exist', () => {
    const missing = path.join(os.tmpdir(), `getmentor-missing-${Date.now()}-${Math.random()}`)
    const run = spawnSync(process.execPath, [SCRIPT_PATH, '--dir', missing], {
      encoding: 'utf8',
    })
    expect(run.status).toBe(1)
    expect(run.stderr).toContain('Static directory does not exist')
  })
})
