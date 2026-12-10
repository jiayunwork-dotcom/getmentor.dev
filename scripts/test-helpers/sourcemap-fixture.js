'use strict'

/**
 * Deterministic source-map fixtures for the Faro sourcemap regression tests.
 *
 * The central fixture mirrors the real GetMentor/Turbopack build shape: a
 * minified generated line on which application code sits on both sides of a
 * contiguous third-party (node_modules) column range. The filter under test
 * must keep the app mappings exact while making the vendor range resolve to
 * no source and removing the vendor source body.
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const { encodeMappings } = require('../filter-sourcemaps')

const APP_BEFORE_SOURCE =
  'turbopack:///[project]/src/components/BeforePanel.tsx'
const VENDOR_SOURCE = 'turbopack:///[project]/node_modules/vendor-lib/dist/index.js'
const APP_AFTER_SOURCE = 'turbopack:///[project]/src/pages/Privacy.tsx'

const APP_BEFORE_BODY =
  '// APP-BEFORE-BODY-MARKER\nexport function BeforePanel() { return null }\n'
const VENDOR_BODY =
  '// VENDOR-THIRD-PARTY-SECRET-BODY-MARKER\nexport const vendorSecret = 0xdeadbeef\n'
const APP_AFTER_BODY =
  '// APP-AFTER-BODY-MARKER\nexport default function Privacy() { return null }\n'

// Generated line 1 (VLQ line index 0) layout, columns are 0-based.
//   col   0 -> app BeforePanel, original line 10 (0-based 9), col 2
//   col  40 -> vendor index.js,      original line 5  (0-based 4), col 1
//   col  60 -> vendor index.js,      original line 5  (0-based 4), col 20
//   col  80 -> app Privacy,         original line 20 (0-based 19), col 5
const REGION_SEGMENTS = [
  { generatedColumn: 0, sourceIndex: 0, originalLine: 9, originalColumn: 2, nameIndex: 0 },
  { generatedColumn: 40, sourceIndex: 1, originalLine: 4, originalColumn: 1, nameIndex: 1 },
  { generatedColumn: 60, sourceIndex: 1, originalLine: 4, originalColumn: 20, nameIndex: 1 },
  { generatedColumn: 80, sourceIndex: 2, originalLine: 19, originalColumn: 5, nameIndex: 2 },
]

function buildMixedMap() {
  return {
    version: 3,
    sources: [APP_BEFORE_SOURCE, VENDOR_SOURCE, APP_AFTER_SOURCE],
    sourcesContent: [APP_BEFORE_BODY, VENDOR_BODY, APP_AFTER_BODY],
    names: ['renderBefore', 'vendorFn', 'PrivacyPage'],
    mappings: encodeMappings([REGION_SEGMENTS]),
    ignoreList: [1],
  }
}

function buildVendorOnlyMap() {
  return {
    version: 3,
    sources: ['turbopack:///[project]/node_modules/vendor-only/pkg.js'],
    sourcesContent: ['// VENDOR-ONLY-BODY-MARKER\nmodule.exports = 1\n'],
    names: ['vendorOnly'],
    mappings: encodeMappings([
      [{ generatedColumn: 0, sourceIndex: 0, originalLine: 0, originalColumn: 0, nameIndex: 0 }],
    ]),
  }
}

function buildAppCssMap() {
  return {
    version: 3,
    sources: ['turbopack:///[project]/src/styles/globals.css'],
    sourcesContent: ['/* APP-CSS-BODY-MARKER */\n.a { color: rebeccapurple; }\n'],
    names: [],
    mappings: encodeMappings([
      [{ generatedColumn: 0, sourceIndex: 0, originalLine: 0, originalColumn: 0 }],
    ]),
  }
}

/**
 * Build a small but realistic `.next/static` tree with published scripts and
 * styles plus their maps. Returns the tree root and the pristine
 * script/style -> map correspondence parsed from the directives.
 *
 * @returns {{ root: string, staticDir: string, correspondence: Array<{assetUrl: string, assetPath: string, mapName: string}> }}
 */
function writeFixtureStaticTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'getmentor-faro-regression-'))
  const staticDir = path.join(root, '.next', 'static')
  const chunksDir = path.join(staticDir, 'chunks')
  fs.mkdirSync(chunksDir, { recursive: true })

  const appJs =
    'const before = () => 1;\n'.repeat(3) +
    '/* app chunk code */\n' +
    '\n//# sourceMappingURL=app-chunk.js.map'
  const vendorJs = '/* vendor chunk code */\nvar vendorOnly = 1;\n//# sourceMappingURL=vendor-chunk.js.map'
  const css = '.app { color: #123456; }\n/*# sourceMappingURL=styles.css.map */'

  fs.writeFileSync(path.join(chunksDir, 'app-chunk.js'), appJs)
  fs.writeFileSync(path.join(chunksDir, 'vendor-chunk.js'), vendorJs)
  fs.writeFileSync(path.join(chunksDir, 'styles.css'), css)
  fs.writeFileSync(path.join(chunksDir, 'app-chunk.js.map'), JSON.stringify(buildMixedMap()))
  fs.writeFileSync(path.join(chunksDir, 'vendor-chunk.js.map'), JSON.stringify(buildVendorOnlyMap()))
  fs.writeFileSync(path.join(chunksDir, 'styles.css.map'), JSON.stringify(buildAppCssMap()))

  const correspondence = [
    {
      assetUrl: '/_next/static/chunks/app-chunk.js',
      assetPath: path.join(chunksDir, 'app-chunk.js'),
      mapName: 'app-chunk.js.map',
    },
    {
      assetUrl: '/_next/static/chunks/vendor-chunk.js',
      assetPath: path.join(chunksDir, 'vendor-chunk.js'),
      mapName: 'vendor-chunk.js.map',
    },
    {
      assetUrl: '/_next/static/chunks/styles.css',
      assetPath: path.join(chunksDir, 'styles.css'),
      mapName: 'styles.css.map',
    },
  ]

  return { root, staticDir, chunksDir, correspondence }
}

module.exports = {
  APP_BEFORE_SOURCE,
  VENDOR_SOURCE,
  APP_AFTER_SOURCE,
  APP_BEFORE_BODY,
  VENDOR_BODY,
  APP_AFTER_BODY,
  REGION_SEGMENTS,
  buildMixedMap,
  buildVendorOnlyMap,
  buildAppCssMap,
  writeFixtureStaticTree,
}
