'use strict'

/**
 * End-to-end regression for the linked "release + Faro troubleshooting"
 * scenario, using the repository's existing commands/binaries and adding no
 * new entry points:
 *
 *   node scripts/filter-sourcemaps.js   (== `yarn faro:filter-sourcemaps`)
 *   faro-cli upload -o .next/static -r -g -v  (the upload half of
 *                                              `yarn faro:sourcemaps`)
 *
 * A local HTTP server acts as the Grafana Faro receiver and records the
 * uploads. The test proves that:
 *   - the receiver only gets maps for scripts/styles that were actually
 *     published (the fixture tree mirrors .next/static), keyed by the same
 *     map file names the sourceMappingURL directives pointed at;
 *   - the received filtered maps still resolve the original `src/`
 *     positions to exact repository file/line/column;
 *   - the third-party column range on a shared generated line resolves to
 *     no source while the app positions on either side stay exact;
 *   - received maps contain no third-party source body;
 *   - after the linked command the delivery tree has no .map files and no
 *     sourceMappingURL addresses (faro-cli deletes uploaded maps by
 *     default; the filter strips the directives);
 *   - running the filter once by hand before `yarn faro:sourcemaps`
 *     (which filters a second time) yields byte-identical received maps and
 *     identical source locations compared with filtering the same build
 *     once and uploading directly.
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync, spawn } = require('child_process')
const http = require('http')
const tar = require('tar')
const { SourceMapConsumer } = require('source-map')

const {
  APP_BEFORE_SOURCE,
  APP_AFTER_SOURCE,
  VENDOR_SOURCE,
  VENDOR_BODY,
  writeFixtureStaticTree,
} = require('../test-helpers/sourcemap-fixture')

const SCRIPT_PATH = path.join(__dirname, '..', 'filter-sourcemaps.js')

let FARO_CLI_PATH
try {
  FARO_CLI_PATH = path.join(path.dirname(require.resolve('@grafana/faro-cli')), 'cli.js')
} catch {
  FARO_CLI_PATH = null
}

const CURL_AVAILABLE = (() => {
  const probe = spawnSync('curl', ['--version'], { encoding: 'utf8' })
  return probe.status === 0
})()

const pipelineReady = Boolean(FARO_CLI_PATH) && fs.existsSync(FARO_CLI_PATH) && CURL_AVAILABLE

jest.setTimeout(60000)

function waitFor(condition, { timeout = 15000, interval = 50 } = {}) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      let value
      try {
        value = condition()
      } catch (error) {
        reject(error)
        return
      }
      if (value) {
        resolve(value)
      } else if (Date.now() - started > timeout) {
        reject(new Error('Timed out waiting for condition'))
      } else {
        setTimeout(tick, interval)
      }
    }
    tick()
  })
}

function startReceiver() {
  /** @type {Array<{url: string, headers: object, body: Buffer}>} */
  const requests = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      requests.push({
        url: req.url || '',
        headers: req.headers,
        body: Buffer.concat(chunks),
      })
      // faro-cli treats any response body containing "error" as failure;
      // answer with a plain success payload.
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"status":"ok"}')
    })
  })

  return new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      resolve({
        requests,
        port: server.address().port,
        close: () => new Promise(resolveClose => server.close(() => resolveClose())),
      })
    })
  })
}

/** Extract { mapBasename: mapJson } from a faro-cli `-g` tar.gz request. */
async function mapsFromUploadBody(body) {
  const isGzipTar = body.length > 2 && body[0] === 0x1f && body[1] === 0x8b
  if (!isGzipTar) {
    // Non-compressed single-map POST fallback.
    return { 'uploaded-map.json': JSON.parse(body.toString('utf8')) }
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faro-received-'))
  try {
    const tarFile = path.join(workDir, 'received.tar.gz')
    const extractDir = path.join(workDir, 'extracted')
    fs.mkdirSync(extractDir, { recursive: true })
    fs.writeFileSync(tarFile, body)
    // faro-cli archives absolute map paths; tar strips the leading slash and
    // lays the tree out under cwd, so a recursive walk finds every map.
    await tar.x({ file: tarFile, cwd: extractDir })

    /** @type {Record<string, any>} */
    const maps = {}
    const walk = current => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name)
        if (entry.isDirectory()) {
          walk(full)
        } else if (entry.name.endsWith('.map')) {
          maps[entry.name] = JSON.parse(fs.readFileSync(full, 'utf8'))
        }
      }
    }
    walk(extractDir)
    return maps
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true })
  }
}

function runFilter(staticDirRoot) {
  const run = spawnSync(process.execPath, [SCRIPT_PATH], {
    cwd: staticDirRoot,
    encoding: 'utf8',
    timeout: 30000,
  })
  expect(run.status).toBe(0)
  return run
}

function runFaroUpload(staticDir, port, bundleId) {
  const args = [
    FARO_CLI_PATH,
    'upload',
    '-o',
    staticDir,
    '-r',
    '-g',
    '-v',
    '-e',
    `http://127.0.0.1:${port}/faro/api/v1`,
    '-a',
    'localapp',
    '-s',
    'localstack',
    '-k',
    'localkey',
    '-b',
    bundleId,
  ]

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', chunk => {
      stderr += chunk.toString()
    })
    child.on('error', reject)
    child.on('close', code => resolve({ code, stdout, stderr }))
  })
}

function listMapFiles(dir) {
  const results = []
  const walk = current => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.map')) results.push(full)
    }
  }
  walk(dir)
  return results
}

function assertUploadOk(upload, label) {
  if (upload.code !== 0) {
    throw new Error(
      `faro-cli upload failed (${label}, exit ${upload.code}):\n` +
        `STDERR:\n${upload.stderr}\nSTDOUT:\n${upload.stdout}`,
    )
  }
  expect(upload.code).toBe(0)
}

function assertDeliveryTreeClean(staticDir, chunksDir) {
  // No standalone maps remain in the delivery tree.
  expect(listMapFiles(staticDir)).toHaveLength(0)

  // No real sourceMappingURL directive remains in shipped scripts/styles.
  const { stripSourceMappingDirectives } = require('../filter-sourcemaps')
  const assets = ['app-chunk.js', 'vendor-chunk.js', 'styles.css']
  for (const name of assets) {
    const content = fs.readFileSync(path.join(chunksDir, name), 'utf8')
    expect(stripSourceMappingDirectives(content).removed).toBe(0)
    expect(content).not.toMatch(/(^|\n)[ \t]*\/\/[#@][ \t]*sourceMappingURL=/)
    expect(content).not.toMatch(/(^|\n)[ \t]*\/\*[#@]?[ \t]*sourceMappingURL=/)
  }
}

const describePipeline = pipelineReady ? describe : describe.skip

describePipeline('faro:sourcemaps linked release+debug pipeline', () => {
  /** @type {Awaited<ReturnType<typeof startReceiver>>} */
  let receiver
  /** @type {string[]} */
  let roots = []

  beforeAll(async () => {
    receiver = await startReceiver()
  })

  afterAll(async () => {
    await receiver.close()
  })

  afterEach(() => {
    for (const root of roots) {
      fs.rmSync(root, { recursive: true, force: true })
    }
    roots = []
  })

  it('uploads published-script maps that resolve src positions and never vendor bodies', async () => {
    const tree = writeFixtureStaticTree()
    roots.push(tree.root)

    // `yarn faro:filter-sourcemaps` half of `yarn faro:sourcemaps`.
    runFilter(tree.root)

    // `faro-cli upload -o .next/static -r -g -v` half, pointed at the
    // local receiver instead of Grafana Cloud.
    const upload = await runFaroUpload(tree.staticDir, receiver.port, 'bundle-direct')
    assertUploadOk(upload, 'bundle-direct')

    const request = await waitFor(() =>
      receiver.requests.find(requestItem => requestItem.url.includes('/sourcemaps/bundle-direct')),
    )

    // The receiver authenticated the Faro API call with the configured stack.
    expect(request.headers.authorization).toBe('Bearer localstack:localkey')

    const maps = await mapsFromUploadBody(request.body)

    // Script<->map correspondence: the maps the receiver got are exactly the
    // ones referenced by the published assets' directives before stripping.
    expect(Object.keys(maps).sort()).toEqual(['app-chunk.js.map', 'styles.css.map'])
    const appMap = maps['app-chunk.js.map']

    // Only application sources and their bodies are uploaded.
    expect(appMap.sources).toEqual([APP_BEFORE_SOURCE, APP_AFTER_SOURCE])
    expect(appMap.sources).not.toContain(VENDOR_SOURCE)
    expect(JSON.stringify(appMap)).not.toContain(VENDOR_BODY)
    expect(JSON.stringify(appMap)).not.toContain('VENDOR-THIRD-PARTY-SECRET-BODY-MARKER')

    // Accurate repository file/line/column resolution on both sides of the
    // third-party column range.
    const consumer = new SourceMapConsumer(appMap)
    expect(consumer.originalPositionFor({ line: 1, column: 0 })).toMatchObject({
      source: APP_BEFORE_SOURCE,
      line: 10,
      column: 2,
    })
    expect(consumer.originalPositionFor({ line: 1, column: 80 })).toMatchObject({
      source: APP_AFTER_SOURCE,
      line: 20,
      column: 5,
    })

    // The third-party occupied column interval has no resolvable source.
    for (const column of [40, 50, 60, 79]) {
      expect(consumer.originalPositionFor({ line: 1, column }).source).toBeNull()
    }

    // The linked command leaves the delivery directory clean: faro-cli has
    // deleted the uploaded maps and the filter removed mapping addresses.
    assertDeliveryTreeClean(tree.staticDir, tree.chunksDir)
  })

  it('manual filter once + upload (filter runs again) matches direct single-filter upload', async () => {
    // Path A: fresh build -> filter once (inside faro:sourcemaps) -> upload.
    const direct = writeFixtureStaticTree()
    roots.push(direct.root)
    runFilter(direct.root)
    const directUpload = await runFaroUpload(direct.staticDir, receiver.port, 'bundle-direct-once')
    assertUploadOk(directUpload, 'bundle-direct-once')
    const directRequest = await waitFor(() =>
      receiver.requests.find(requestItem =>
        requestItem.url.includes('/sourcemaps/bundle-direct-once'),
      ),
    )
    const directMaps = await mapsFromUploadBody(directRequest.body)

    // Path B: someone already ran `yarn faro:filter-sourcemaps` by hand
    // (first pass), then `yarn faro:sourcemaps` runs the filter a second time
    // before uploading the same build.
    const double = writeFixtureStaticTree()
    roots.push(double.root)
    runFilter(double.root) // manual first run
    runFilter(double.root) // the filter step chained by yarn faro:sourcemaps
    const doubleUpload = await runFaroUpload(double.staticDir, receiver.port, 'bundle-double')
    assertUploadOk(doubleUpload, 'bundle-double')
    const doubleRequest = await waitFor(() =>
      receiver.requests.find(requestItem =>
        requestItem.url.includes('/sourcemaps/bundle-double'),
      ),
    )
    const doubleMaps = await mapsFromUploadBody(doubleRequest.body)

    // Same script<->map set and byte-identical filtered maps.
    expect(Object.keys(doubleMaps).sort()).toEqual(Object.keys(directMaps).sort())
    for (const mapName of Object.keys(directMaps)) {
      expect(JSON.stringify(doubleMaps[mapName])).toBe(JSON.stringify(directMaps[mapName]))
    }

    // And the resolved source locations are identical.
    const directConsumer = new SourceMapConsumer(directMaps['app-chunk.js.map'])
    const doubleConsumer = new SourceMapConsumer(doubleMaps['app-chunk.js.map'])
    for (const column of [0, 40, 50, 60, 80]) {
      expect(doubleConsumer.originalPositionFor({ line: 1, column })).toEqual(
        directConsumer.originalPositionFor({ line: 1, column }),
      )
    }

    // Both delivery trees end clean.
    assertDeliveryTreeClean(direct.staticDir, direct.chunksDir)
    assertDeliveryTreeClean(double.staticDir, double.chunksDir)
  })
})
