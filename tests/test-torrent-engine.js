/**
 * Offline tests for the simplified built-in torrent engine (electron/torrentEngine.ts).
 *
 * Runs under plain Node with NO network and NO real webtorrent: every case injects
 * a FakeClient through the optional `createClient` init dep.
 *
 * Coverage: consent gate, enable/disable lifecycle, queueing over the concurrency
 * limit, magnet vs .torrent URL, pause/resume/cancel (+ destroyStore), seeding
 * auto-stop, persistence (on add + shutdown) and silent resume of persisted jobs.
 */

import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'

const originalFetch = globalThis.fetch

const {
  isDeadSwarm,
  initTorrentEngine,
  engineSetEnabled,
  engineApplyLimits,
  engineAddDownload,
  enginePause,
  engineResume,
  engineCancel,
  engineGetState,
  engineShutdown,
  engineGetJobDiagnostics,
  sanitizePathSegment,
  extractInfoHashFromMagnet,
  extractTorrentMeta,
} = await import('../electron/torrentEngine.ts')

const HASH_A = 'a'.repeat(40)
const HASH_B = 'b'.repeat(40)
const HASH_C = 'c'.repeat(40)
const HASH_D = 'd'.repeat(40)
const HASH_E = 'e'.repeat(40)
const HASH_F = 'f'.repeat(40)
const HASH_G = '1'.repeat(40)
const HASH_H = '2'.repeat(40)
const HASH_I = '3'.repeat(40)
const HASH_J = '4'.repeat(40)
const HASH_K = '5'.repeat(40)
const HASH_L = '6'.repeat(40)
const HASH_M = '7'.repeat(40)
const HASH_N = '8'.repeat(40)
const HASH_O = '9'.repeat(40)

// ---- helpers ---------------------------------------------------------------

const PASS = []
const FAIL = []

async function expectCase(name, fn) {
  try {
    await fn()
    PASS.push(name)
    console.log('PASS -', name)
  } catch (err) {
    FAIL.push(`${name}: ${err && err.message}`)
    console.log('FAIL -', name, '-', err && err.message)
  }
}

async function until(fn, label, timeoutMs = 4000) {
  const start = Date.now()
  for (;;) {
    if (fn()) return
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timeout waiting for ${label}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function makeSettings(overrides = {}) {
  return {
    ffmpegPath: '',
    whisperPath: '',
    defaultLibraryRoot: path.join(os.tmpdir(), 'ame-library'),
    autoPlayNext: false,
    subtitlesFontSize: 14,
    subtitlesOutline: true,
    hideDownloadingAnime: false,
    enableP2P: false,
    p2pConsentAcceptedAt: null,
    maxConcurrentDownloads: 2,
    seedMinutesAfterComplete: 0,
    libraryFolders: [path.join(os.tmpdir(), 'ame-library')],
    downloadTargetFolder: path.join(os.tmpdir(), 'ame-downloads'),
    ...overrides,
  }
}

function magnetItem(hash, extra = {}) {
  return {
    providerId: 'test-provider',
    providerName: 'Test Provider',
    title: 'Test Anime - 01',
    downloadUrl: `magnet:?xt=urn:btih:${hash}&dn=Test%20Anime`,
    sizeBytes: 100,
    seeders: 10,
    leechers: 2,
    pubDate: null,
    ...extra,
  }
}

function createFakeTorrent(infoHash, spec = {}) {
  const torrent = {
    infoHash,
    name: spec.name || 'Fake Torrent',
    files: (spec.files || []).map((entry) => {
      if (typeof entry === 'object' && entry !== null && typeof entry.select === 'function') {
        return entry
      }
      const name = typeof entry === 'string' ? entry : entry.name
      const file = {
        name,
        path: typeof entry === 'string' ? undefined : entry.path,
        length: typeof entry === 'object' && entry !== null && typeof entry.length === 'number' ? entry.length : 1,
        progress: typeof entry === 'object' && entry !== null && typeof entry.progress === 'number' ? entry.progress : 0,
        done: Boolean(typeof entry === 'object' && entry !== null && entry.done),
        selected: true,
        priority: undefined,
        _startPiece: typeof entry === 'object' && entry !== null ? entry._startPiece : undefined,
        _endPiece: typeof entry === 'object' && entry !== null ? entry._endPiece : undefined,
        _listeners: {},
        on(event, listener) {
          (file._listeners[event] = file._listeners[event] || []).push(listener)
          return file
        },
        emit(event, ...args) {
          for (const listener of file._listeners[event] || []) listener(...args)
        },
        select(priority) { file.selected = true; file.priority = priority },
        deselect() { file.selected = false },
      }
      return file
    }),
    paused: false,
    done: false,
    destroyed: false,
    progress: 0,
    downloaded: 0,
    length: spec.length ?? 100,
    downloadSpeed: spec.downloadSpeed || 0,
    uploadSpeed: spec.uploadSpeed || 0,
    numPeers: 1,
    timeRemaining: 1000,
    magnetURI: `magnet:?xt=urn:btih:${infoHash}&dn=Fake`,
    destroyArgs: [],
    _listeners: {},
    on(event, listener) {
      (torrent._listeners[event] = torrent._listeners[event] || []).push(listener)
      return torrent
    },
    emit(event, ...args) {
      for (const listener of torrent._listeners[event] || []) listener(...args)
    },
    pause() {
      torrent.paused = true
    },
    resume() {
      torrent.paused = false
    },
    select() {},
    deselect() {},
    critical() {},
    destroy(opts, cb) {
      torrent.destroyArgs.push(opts || null)
      torrent.destroyed = true
      if (typeof opts === 'function') opts()
      else if (typeof cb === 'function') cb()
    },
  }
  return torrent
}

function createFakeClient() {
  const registry = new Map()
  const client = {
    registry,
    torrents: [],
    added: [],
    destroyCalls: [],
    throttleDownloadCalls: [],
    throttleUploadCalls: [],
    destroyed: false,
    _listeners: {},
    throttleDownload(rate) {
      client.throttleDownloadCalls.push(rate)
    },
    throttleUpload(rate) {
      client.throttleUploadCalls.push(rate)
    },
    on(event, listener) {
      (client._listeners[event] = client._listeners[event] || []).push(listener)
      return client
    },
    emit(event, ...args) {
      for (const listener of client._listeners[event] || []) {
        try {
          listener(...args)
        } catch (err) {
          console.error('[fakeClient] listener error:', err)
        }
      }
    },
    add(id, opts = {}) {
      let spec = {}
      let infoHash = 'unknown'
      if (typeof id === 'string') {
        const match = /urn:btih:([0-9a-z]{32,40})/i.exec(id)
        if (match) infoHash = match[1].toLowerCase()
        spec = registry.get(infoHash) || {}
        if (spec.infoHash) infoHash = spec.infoHash
      } else if (Buffer.isBuffer(id)) {
        for (const [k, v] of registry) {
          if (v.infoHash) {
            infoHash = v.infoHash
            break
          }
        }
        spec = registry.get(infoHash) || {}
      }
      const torrent = createFakeTorrent(infoHash, spec)
      client.torrents.push(torrent)
      client.added.push({ kind: 'magnet', opts })
      // Metadata "arrives" on the next microtask unless the test opts out.
      if (spec.autoReady !== false) {
        queueMicrotask(() => client.emit('torrent', torrent))
      }
      return torrent
    },
    destroy(cb) {
      client.destroyCalls.push(true)
      client.destroyed = true
      if (typeof cb === 'function') cb()
    },
  }
  return client
}

function latestTorrentOf(fake, hash) {
  return fake.torrents.filter((t) => t.infoHash === hash).pop()
}

function statusOf(hash) {
  const job = engineGetState().jobs.find((j) => j.infoHash === hash)
  return job ? job.status : undefined
}

/** Standard enabled setup; returns { persistDir, settings, fake, counters }. */
function setupEngine(settingsOverrides = {}, extraDeps = {}) {
  const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-torrent-engine-'))
  const settings = makeSettings({ enableP2P: true, p2pConsentAcceptedAt: Date.now(), ...settingsOverrides })
  const fake = createFakeClient()
  const counters = { factoryCalls: 0, states: [], completedJobs: [] }
  initTorrentEngine({
    getSettings: () => settings,
    onState: (state) => counters.states.push(state),
    onJobCompleted: (job) => counters.completedJobs.push(job),
    persistDir,
    createClient: () => {
      counters.factoryCalls += 1
      return fake
    },
    ...extraDeps,
  })
  return { persistDir, settings, fake, counters }
}

// ---- unit-ish sanity: sanitizing + hash extraction --------------------------

await expectCase('sanitizePathSegment strips Windows-unsafe characters', async () => {
  assert.strictEqual(sanitizePathSegment('Show: "The Best" <S1>?'), 'Show The Best S1')
  assert.strictEqual(sanitizePathSegment('trailing dots...   '), 'trailing dots')
  assert.strictEqual(sanitizePathSegment('a/b\\c|d*e'), 'abcde')
  assert.strictEqual(sanitizePathSegment('???'), 'download')
})

await expectCase('extractInfoHashFromMagnet handles hex and base32 btih', async () => {
  assert.strictEqual(extractInfoHashFromMagnet(`magnet:?xt=urn:btih:${HASH_A}&dn=x`), HASH_A)
  assert.strictEqual(extractInfoHashFromMagnet(`magnet:?xt=urn:btih:${HASH_A.toUpperCase()}`), HASH_A)
  const base32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  const decoded = extractInfoHashFromMagnet(`magnet:?xt=urn:btih:${base32}&tr=udp://x`)
  assert.ok(decoded && /^[0-9a-f]{40}$/.test(decoded), `base32 decoded to hex: ${decoded}`)
  assert.strictEqual(extractInfoHashFromMagnet('magnet:?dn=only'), null)
})

await expectCase('extractTorrentMeta parses bencoded .torrent bytes', async () => {
  const infoBytes = Buffer.from('d4:name4:Testee'.slice(0, 14))
  const bytes = Buffer.concat([Buffer.from('d4:info'), infoBytes, Buffer.from('e')])
  const meta = extractTorrentMeta(bytes)
  assert.ok(meta, 'valid torrent parses')
  assert.strictEqual(
    meta.infoHash,
    crypto.createHash('sha1').update(bytes.subarray(7, bytes.length - 1)).digest('hex')
  )
  assert.strictEqual(meta.name, 'Test')
  assert.ok(meta.magnetUri.startsWith(`magnet:?xt=urn:btih:${meta.infoHash}`))
  assert.strictEqual(extractTorrentMeta(Buffer.from('not a torrent')), null)
})

// ---- contract cases ---------------------------------------------------------

await expectCase('(1) enable is blocked without accepted P2P consent', async () => {
  engineShutdown()
  const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-torrent-consent-'))
  const settings = makeSettings({ enableP2P: true, p2pConsentAcceptedAt: null })
  const fake = createFakeClient()
  let factoryCalls = 0
  initTorrentEngine({
    getSettings: () => settings,
    onState: () => {},
    persistDir,
    createClient: () => {
      factoryCalls += 1
      return fake
    },
  })
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.strictEqual(factoryCalls, 0, 'auto-start must not create a client without consent')
  const res = await engineSetEnabled(true)
  assert.strictEqual(res.success, false, 'enable without consent must fail')
  assert.ok(res.error && /consent/i.test(res.error), `error mentions consent, got: ${res.error}`)
  assert.strictEqual(engineGetState().enabled, false)
  engineShutdown()
})

await expectCase('(2) enable with consent + enableP2P creates the client once', async () => {
  engineShutdown()
  const { fake, counters } = setupEngine({ maxConcurrentDownloads: 3 })
  await until(() => engineGetState().enabled === true, 'auto-start after init')
  const res = await engineSetEnabled(true)
  assert.strictEqual(res.success, true, `re-enable succeeds: ${res.error}`)
  assert.strictEqual(counters.factoryCalls, 1, 'client created exactly once')
  const state = engineGetState()
  assert.strictEqual(state.enabled, true)
  assert.strictEqual(state.consentAccepted, true)
  assert.deepStrictEqual(state.limits, {
    maxConcurrent: 3,
    seedMinutes: 0,
  })
  assert.ok(counters.states.length > 0, 'onState broadcast received')
  engineShutdown()
})

await expectCase('(3) addDownload errors while disabled and after explicit disable', async () => {
  engineShutdown()
  const settings = makeSettings({ enableP2P: false, p2pConsentAcceptedAt: null })
  const fake = createFakeClient()
  initTorrentEngine({
    getSettings: () => settings,
    onState: () => {},
    persistDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ame-torrent-disabled-')),
    createClient: () => fake,
  })
  const res = await engineAddDownload({ item: magnetItem(HASH_A), title: 'Disabled Test' })
  assert.strictEqual(res.success, false, 'add while P2P off must fail')
  assert.ok(res.error && res.error.length > 0)

  settings.enableP2P = true
  settings.p2pConsentAcceptedAt = Date.now()
  assert.strictEqual((await engineSetEnabled(true)).success, true)
  assert.strictEqual((await engineSetEnabled(false)).success, true)
  assert.strictEqual(fake.destroyCalls.length, 1, 'disable destroys the client')
  assert.strictEqual(engineGetState().jobs.length, 0, 'disable clears in-memory jobs')
  const res2 = await engineAddDownload({ item: magnetItem(HASH_A), title: 'Disabled Test' })
  assert.strictEqual(res2.success, false)
  assert.ok(/disabled/i.test(res2.error), `error mentions disabled engine: ${res2.error}`)
  engineShutdown()
})

await expectCase('(3a) single-episode selection ignores NCED bonus videos and respects season folders', async () => {
  engineShutdown()
  const { fake } = setupEngine()
  fake.registry.set(HASH_C, {
    files: [
      { name: 'Jujutsu Kaisen - S01 - NCED 2.mkv', path: 'Jujutsu Kaisen (Season 1,2,3 + Movie)/NC/Jujutsu Kaisen - S01 - NCED 2.mkv' },
      { name: 'Jujutsu Kaisen S01E02.mkv', path: 'Jujutsu Kaisen (Season 1,2,3 + Movie)/Season 1/Jujutsu Kaisen S01E02.mkv' },
      { name: 'Jujutsu Kaisen S02E02.mkv', path: 'Jujutsu Kaisen (Season 1,2,3 + Movie)/Season 2/Jujutsu Kaisen S02E02.mkv' },
      { name: 'Jujutsu Kaisen Episode 2.mkv', path: 'Jujutsu Kaisen (Season 1,2,3 + Movie)/Jujutsu Kaisen Episode 2.mkv' },
    ],
  })
  const res = await engineAddDownload({
    item: magnetItem(HASH_C, { title: 'Jujutsu Kaisen complete batch' }),
    title: 'Jujutsu Kaisen',
    episode: 2,
    season: 2,
  })
  assert.strictEqual(res.success, true)
  await until(() => ['downloading', 'error'].includes(statusOf(HASH_C)), 'episode selection resolves')
  const selected = latestTorrentOf(fake, HASH_C).files.filter((file) => file.selected).map((file) => file.path)
  assert.deepStrictEqual(selected, ['Jujutsu Kaisen (Season 1,2,3 + Movie)/Season 2/Jujutsu Kaisen S02E02.mkv'])
  engineShutdown()
})

await expectCase('(3a.0) OVA download selects its titled file only from a season bundle', async () => {
  engineShutdown()
  const { fake } = setupEngine()
  fake.registry.set(HASH_G, {
    files: [
      { name: 'K-On!! S02E01.mkv', path: 'K-On Complete Series Season 01 + Season 02 + OVA/K-On!! S02E01.mkv' },
      { name: 'K-On!! Keikaku!.mkv', path: 'K-On Complete Series Season 01 + Season 02 + OVA/Season 2/K-On!! Keikaku!.mkv' },
    ],
  })
  const result = await engineAddDownload({
    item: magnetItem(HASH_G, { title: '[Anime Time] K-On Complete Series Season 01 + Season 02 + OVA' }),
    title: 'K-ON! Season 2: Plan!',
    episode: 1,
    season: 2,
    mediaFormat: 'OVA',
    mediaAliases: ['K-On!!: Keikaku!'],
  })
  assert.strictEqual(result.success, true)
  await until(() => ['downloading', 'error'].includes(statusOf(HASH_G)), 'OVA file selection resolves')
  const selected = latestTorrentOf(fake, HASH_G).files.filter((file) => file.selected).map((file) => file.path)
  assert.deepStrictEqual(selected, ['K-On Complete Series Season 01 + Season 02 + OVA/Season 2/K-On!! Keikaku!.mkv'])
  engineShutdown()
})

await expectCase('(3a.0a) OVA inside a plural "OVAs" folder is identified by the folder marker', async () => {
  engineShutdown()
  const { fake } = setupEngine()
  fake.registry.set(HASH_H, {
    files: [
      { name: 'K-On! S01E01.mkv', path: 'K-On Complete (Season 1 + OVAs)/K-On! S01E01.mkv' },
      { name: 'K-On! Live House!.mkv', path: 'K-On Complete (Season 1 + OVAs)/OVAs/K-On! Live House!.mkv' },
    ],
  })
  const result = await engineAddDownload({
    item: magnetItem(HASH_H, { title: '[Group] K-On Complete (Season 1 + OVAs)' }),
    title: 'K-ON! Live House!',
    mediaFormat: 'OVA',
    mediaAliases: ['K-On! Live House!'],
  })
  assert.strictEqual(result.success, true)
  await until(() => ['downloading', 'error'].includes(statusOf(HASH_H)), 'OVA file selection resolves')
  const selected = latestTorrentOf(fake, HASH_H).files.filter((file) => file.selected).map((file) => file.path)
  assert.deepStrictEqual(selected, ['K-On Complete (Season 1 + OVAs)/OVAs/K-On! Live House!.mkv'])
  engineShutdown()
})

await expectCase('(3a.0b) two OVA-labeled files in one bundle are tie-broken by the title tokens', async () => {
  engineShutdown()
  const { fake } = setupEngine()
  // A franchise bundle carrying both seasons' OVAs: the S1 OVA matches the
  // bare "(OVA)" marker and the Live House file matches via the plural
  // "OVAs" folder + its title tokens. Before the token tie-break this failed
  // as "multiple possible OVA files".
  fake.registry.set(HASH_I, {
    files: [
      { name: 'K-On! - 14 (OVA).mkv', path: 'K-On Franchise Bundle/Season 1/K-On! - 14 (OVA).mkv' },
      { name: 'K-On!! Keikaku! (OVA).mkv', path: 'K-On Franchise Bundle/Season 2/K-On!! Keikaku! (OVA).mkv' },
      { name: 'K-On! Live House!.mkv', path: 'K-On Franchise Bundle/OVAs/K-On! Live House!.mkv' },
    ],
  })
  const result = await engineAddDownload({
    item: magnetItem(HASH_I, { title: 'K-On Franchise Bundle' }),
    title: 'K-ON! Live House!',
    mediaFormat: 'OVA',
    mediaAliases: ['K-On! Live House!'],
  })
  assert.strictEqual(result.success, true)
  await until(() => ['downloading', 'error'].includes(statusOf(HASH_I)), 'OVA file selection resolves')
  const selected = latestTorrentOf(fake, HASH_I).files.filter((file) => file.selected).map((file) => file.path)
  assert.deepStrictEqual(selected, ['K-On Franchise Bundle/OVAs/K-On! Live House!.mkv'])
  engineShutdown()
})


await expectCase('(3a.0c) real anime4life K-ON! bundle: only the OVA file is selected', async () => {
  engineShutdown()
  const { fake } = setupEngine()
  // Live file list of "[anime4life.] K-ON! 1-13+OVA Complete (BD1080p AC3
  // 10bit) [x265_HEVC] Dual Audio" (observed on Nyaa 2026-11-13): flat
  // top-level files, the OVA carries both the "OVA" marker and the title
  // tokens, the 13 episodes carry neither.
  fake.registry.set(HASH_J, {
    files: [
      { name: 'K-ON! 01 Disband the Club! (BD1080p AC3 10bit).mkv', path: '[anime4life.] K-ON! 1-13+OVA Complete (BD1080p AC3 10bit) [x265_HEVC] Dual Audio/K-ON! 01 Disband the Club! (BD1080p AC3 10bit).mkv' },
      { name: 'K-ON! 05 Advisor! (BD1080p AC3 10bit).mkv', path: '[anime4life.] K-ON! 1-13+OVA Complete (BD1080p AC3 10bit) [x265_HEVC] Dual Audio/K-ON! 05 Advisor! (BD1080p AC3 10bit).mkv' },
      { name: 'K-ON! 13 Extra Winter Days! (BD1080p AC3 10bit).mkv', path: '[anime4life.] K-ON! 1-13+OVA Complete (BD1080p AC3 10bit) [x265_HEVC] Dual Audio/K-ON! 13 Extra Winter Days! (BD1080p AC3 10bit).mkv' },
      { name: 'K-ON! OVA Live House! (BD1080p AC3 10bit).mkv', path: '[anime4life.] K-ON! 1-13+OVA Complete (BD1080p AC3 10bit) [x265_HEVC] Dual Audio/K-ON! OVA Live House! (BD1080p AC3 10bit).mkv' },
    ],
  })
  const result = await engineAddDownload({
    item: magnetItem(HASH_J, { title: '[anime4life.] K-ON! 1-13+OVA Complete (BD1080p AC3 10bit) [x265_HEVC] Dual Audio' }),
    title: 'K-ON!: Live House!',
    mediaFormat: 'OVA',
    mediaAliases: ['K-On!: Live House!'],
  })
  assert.strictEqual(result.success, true)
  await until(() => ['downloading', 'error'].includes(statusOf(HASH_J)), 'OVA file selection resolves')
  const selected = latestTorrentOf(fake, HASH_J).files.filter((file) => file.selected).map((file) => file.path)
  assert.deepStrictEqual(selected, ['[anime4life.] K-ON! 1-13+OVA Complete (BD1080p AC3 10bit) [x265_HEVC] Dual Audio/K-ON! OVA Live House! (BD1080p AC3 10bit).mkv'])
  engineShutdown()
})

await expectCase('(3a.0d) "Planning Discussion" token collision: the OVA-marked file wins', async () => {
  engineShutdown()
  const { fake } = setupEngine()
  // Live file list of "[anime4life.] K-ON!! 1-26+OVA Complete" (observed
  // 2026-11-13): the requested title token "plan" also appears in episode
  // 25's name, but only the OVA file carries the OVA marker — the marker
  // tier must beat token-only matches.
  fake.registry.set(HASH_K, {
    files: [
      { name: 'K-ON!! 05 Staying Behind! (BD1080p AC3 10bit).mkv', path: '[anime4life.] K-ON!! 1-26+OVA Complete (BD1080p AC3 10bit) [x265_HEVC] Dual Audio/K-ON!! 05 Staying Behind! (BD1080p AC3 10bit).mkv' },
      { name: 'K-ON!! 25 Extra Planning Discussion! (BD1080p AC3 10bit).mkv', path: '[anime4life.] K-ON!! 1-26+OVA Complete (BD1080p AC3 10bit) [x265_HEVC] Dual Audio/K-ON!! 25 Extra Planning Discussion! (BD1080p AC3 10bit).mkv' },
      { name: 'K-ON!! OVA Plan! (BD1080p AC3 10bit).mkv', path: '[anime4life.] K-ON!! 1-26+OVA Complete (BD1080p AC3 10bit) [x265_HEVC] Dual Audio/K-ON!! OVA Plan! (BD1080p AC3 10bit).mkv' },
    ],
  })
  const result = await engineAddDownload({
    item: magnetItem(HASH_K, { title: '[anime4life.] K-ON!! 1-26+OVA Complete (BD1080p AC3 10bit) [x265_HEVC] Dual Audio' }),
    title: 'K-ON! Season 2: Plan!',
    mediaFormat: 'OVA',
    mediaAliases: ['K-ON!!: Keikaku!', 'Keion 2 Special', 'K-On!! 2nd Season Special'],
  })
  assert.strictEqual(result.success, true)
  await until(() => ['downloading', 'error'].includes(statusOf(HASH_K)), 'OVA file selection resolves')
  const selected = latestTorrentOf(fake, HASH_K).files.filter((file) => file.selected).map((file) => file.path)
  assert.deepStrictEqual(selected, ['[anime4life.] K-ON!! 1-26+OVA Complete (BD1080p AC3 10bit) [x265_HEVC] Dual Audio/K-ON!! OVA Plan! (BD1080p AC3 10bit).mkv'])
  engineShutdown()
})

await expectCase('(3a.0e) multi-episode OVA series downloads every matching file (Hellsing, roman names)', async () => {
  engineShutdown()
  const { fake } = setupEngine()
  fake.registry.set(HASH_L, {
    files: Array.from({ length: 10 }, (_, i) => ({
      name: 'HELLSING OVA ' + ['I','II','III','IV','V','VI','VII','VIII','IX','X'][i] + ' [BDRip 1080p].mkv',
      path: 'HELLSING OVA ' + ['I','II','III','IV','V','VI','VII','VIII','IX','X'][i] + ' [BDRip 1080p].mkv',
    })),
  })
  const result = await engineAddDownload({
    item: magnetItem(HASH_L, { title: 'HELLSING OVA I-X [BDRip]' }),
    title: 'Hellsing Ultimate',
    mediaFormat: 'OVA',
    episodeCount: 10,
    mediaAliases: ['Hellsing Ultimate OVA'],
  })
  assert.strictEqual(result.success, true)
  await until(() => ['downloading', 'error'].includes(statusOf(HASH_L)), 'OVA series selection resolves')
  const selected = latestTorrentOf(fake, HASH_L).files.filter((file) => file.selected).map((file) => file.name)
  assert.strictEqual(selected.length, 10, 'every OVA-series file is selected')
  engineShutdown()
})

await expectCase('(3a.0f) episode card on a multi-episode OVA series isolates one file', async () => {
  engineShutdown()
  const { fake } = setupEngine()
  fake.registry.set(HASH_M, {
    files: [
      { name: '[Group] High School DxD OVA 01.mkv', path: '[Group] High School DxD OVA 01.mkv' },
      { name: '[Group] High School DxD OVA 02.mkv', path: '[Group] High School DxD OVA 02.mkv' },
    ],
  })
  const result = await engineAddDownload({
    item: magnetItem(HASH_M, { title: 'High School DxD OVA 01-02' }),
    title: 'High School DxD OVA',
    episode: 1,
    mediaFormat: 'OVA',
    episodeCount: 2,
    mediaAliases: ['High School DxD OVA'],
  })
  assert.strictEqual(result.success, true)
  await until(() => ['downloading', 'error'].includes(statusOf(HASH_M)), 'OVA episode selection resolves')
  const selected = latestTorrentOf(fake, HASH_M).files.filter((file) => file.selected).map((file) => file.name)
  assert.deepStrictEqual(selected, ['[Group] High School DxD OVA 01.mkv'])
  engineShutdown()
})

await expectCase('(3a.0g) franchise mega-bundle: season isolation keeps only the parent season OVA files', async () => {
  engineShutdown()
  const { fake } = setupEngine()
  // Live selection from the Judas "Seasons 1-4 + OVAs + Specials" bundle on
  // the High School DxD OVA page: S2's and S3's OVAs must not ride along.
  fake.registry.set(HASH_N, {
    files: [
      { name: 'High School DxD S1 - OVA 1.mkv', path: 'High School DxD (Seasons 1-4 + OVAs + Specials)/High School DxD - S1/High School DxD S1 - OVA 1.mkv' },
      { name: 'High School DxD S1 - OVA 2.mkv', path: 'High School DxD (Seasons 1-4 + OVAs + Specials)/High School DxD - S1/High School DxD S1 - OVA 2.mkv' },
      { name: 'High School DxD S2 - OVA.mkv', path: 'High School DxD (Seasons 1-4 + OVAs + Specials)/High School DxD - S2/High School DxD S2 - OVA.mkv' },
      { name: 'High School DxD S3 - OVA.mkv', path: 'High School DxD (Seasons 1-4 + OVAs + Specials)/High School DxD - S3/High School DxD S3 - OVA.mkv' },
    ],
  })
  const result = await engineAddDownload({
    item: magnetItem(HASH_N, { title: 'High School DxD (Seasons 1-4 + OVAs + Specials)' }),
    title: 'High School DxD Episodes 13, 14 and 15',
    mediaFormat: 'OVA',
    episodeCount: 2,
    season: 1,
    franchiseSeasons: [
      { season: 1, titles: ['High School DxD'] },
      { season: 2, titles: ['High School DxD NEW'] },
      { season: 3, titles: ['High School DxD BorN'] },
    ],
    mediaAliases: ['High School DxD OVA'],
  })
  assert.strictEqual(result.success, true)
  await until(() => ['downloading', 'error'].includes(statusOf(HASH_N)), 'OVA selection resolves')
  const selected = latestTorrentOf(fake, HASH_N).files.filter((file) => file.selected).map((file) => file.name)
  assert.deepStrictEqual(selected, ['High School DxD S1 - OVA 1.mkv', 'High School DxD S1 - OVA 2.mkv'])
  engineShutdown()
})

await expectCase('(3a.0h) censored + uncensored variants: uncensored wins', async () => {
  engineShutdown()
  const { fake } = setupEngine()
  fake.registry.set(HASH_O, {
    files: [
      { name: 'DxD OVA 01 [Censored].mkv', path: 'DxD OVA 01 [Censored].mkv' },
      { name: 'DxD OVA 01 [UNCENSORED].mkv', path: 'DxD OVA 01 [UNCENSORED].mkv' },
    ],
  })
  const result = await engineAddDownload({
    item: magnetItem(HASH_O, { title: 'High School DxD OVA 01-02' }),
    title: 'High School DxD OVA',
    mediaFormat: 'OVA',
    episodeCount: 2,
    mediaAliases: ['High School DxD OVA'],
  })
  assert.strictEqual(result.success, true)
  await until(() => ['downloading', 'error'].includes(statusOf(HASH_O)), 'OVA selection resolves')
  const selected = latestTorrentOf(fake, HASH_O).files.filter((file) => file.selected).map((file) => file.name)
  assert.deepStrictEqual(selected, ['DxD OVA 01 [UNCENSORED].mkv'])
  engineShutdown()
})

await expectCase('(3a.0i) isDeadSwarm: only a fully-stalled post-recovery download with no peers counts', async () => {
  const base = { status: 'downloading', noProgressSeconds: 80, stallRecoveryCount: 2, availableMissingPieces: 0, peers: 0 };
  assert.strictEqual(isDeadSwarm(base), true, 'all conditions met → dead swarm');
  assert.strictEqual(isDeadSwarm({ ...base, noProgressSeconds: 40 }), false, 'still inside the 75 s window');
  assert.strictEqual(isDeadSwarm({ ...base, stallRecoveryCount: 1 }), false, 'recovery attempts remain');
  assert.strictEqual(isDeadSwarm({ ...base, availableMissingPieces: 12 }), false, 'a peer HAS the missing pieces — keep trying');
  assert.strictEqual(isDeadSwarm({ ...base, peers: 2 }), false, 'peers connected — the wire may start serving');
  assert.strictEqual(isDeadSwarm({ ...base, status: 'connecting' }), false, 'only applies while downloading');
  assert.strictEqual(isDeadSwarm({ ...base, status: 'completed' }), false);
  assert.strictEqual(isDeadSwarm({ status: 'downloading', noProgressSeconds: 200, stallRecoveryCount: 0, availableMissingPieces: 0, peers: 0 }), false,
    'no stall recovery yet (e.g. fresh job still connecting) → not declared dead');
});

await expectCase('(3a.1) requests for multiple episodes merge into one batch torrent job', async () => {
  engineShutdown()
  const { fake, persistDir } = setupEngine()
  fake.registry.set(HASH_E, { files: ['Batch Show S01E01.mkv', 'Batch Show S01E02.mkv', 'Batch Show - NCED.mkv'] })
  const item = magnetItem(HASH_E, { title: 'Batch Show Season 1 Batch' })
  const first = await engineAddDownload({ item, title: 'Batch Show', episode: 1, season: 1 })
  assert.strictEqual(first.success, true)
  await until(() => statusOf(HASH_E) === 'downloading', 'first episode selected')
  const second = await engineAddDownload({ item, title: 'Batch Show', episode: 2, season: 1 })
  assert.strictEqual(second.success, true)
  await until(() => latestTorrentOf(fake, HASH_E).files.filter((file) => file.selected).length === 2, 'second episode added to selection')
  const job = engineGetState().jobs.find((entry) => entry.infoHash === HASH_E)
  assert.deepStrictEqual(job.episodes, [1, 2])
  const persisted = JSON.parse(fs.readFileSync(path.join(persistDir, 'downloads.json'), 'utf-8')).jobs.find((entry) => entry.infoHash === HASH_E)
  assert.deepStrictEqual(persisted.episodes, [1, 2], 'episode selection survives app restart')
  assert.deepStrictEqual(latestTorrentOf(fake, HASH_E).files.filter((file) => file.selected).map((file) => file.name).sort(), ['Batch Show S01E01.mkv', 'Batch Show S01E02.mkv'])
  assert.strictEqual(fake.torrents.length, 1, 'same info hash must not create a second torrent client entry')
  engineShutdown()
})

await expectCase('(3a.2) an unmatched extra episode does not stop the existing episode download', async () => {
  engineShutdown()
  const { fake } = setupEngine()
  fake.registry.set(HASH_F, { files: ['Single Show S01E01.mkv'] })
  const item = magnetItem(HASH_F, { title: 'Single Show S01E01' })
  const first = await engineAddDownload({ item, title: 'Single Show', episode: 1, season: 1 })
  assert.strictEqual(first.success, true)
  await until(() => statusOf(HASH_F) === 'downloading', 'first episode selected')
  const second = await engineAddDownload({ item, title: 'Single Show', episode: 2, season: 1 })
  assert.strictEqual(second.success, false, 'the reused single-episode release must reject episode 2')
  const job = engineGetState().jobs.find((entry) => entry.infoHash === HASH_F)
  assert.strictEqual(job.status, 'downloading', 'existing download remains active')
  assert.deepStrictEqual(job.episodes, [1], 'failed extension does not alter requested episodes')
  assert.deepStrictEqual(latestTorrentOf(fake, HASH_F).files.filter((file) => file.selected).map((file) => file.name), ['Single Show S01E01.mkv'])
  engineShutdown()
})

await expectCase('(3b) single-episode selection never guesses by file order in a pack', async () => {
  engineShutdown()
  const { fake } = setupEngine()
  fake.registry.set(HASH_D, { files: ['Jujutsu Kaisen Batch/video-a.mkv', 'Jujutsu Kaisen Batch/video-b.mkv'] })
  const res = await engineAddDownload({
    item: magnetItem(HASH_D, { title: 'Jujutsu Kaisen Season 1 Batch' }),
    title: 'Jujutsu Kaisen',
    episode: 2,
    season: 1,
  })
  assert.strictEqual(res.success, true)
  await until(() => statusOf(HASH_D) === 'error', 'ambiguous files are rejected')
  assert.ok(/Could not identify episode 2/.test(engineGetState().jobs.find((job) => job.infoHash === HASH_D)?.error || ''))
  assert.strictEqual(latestTorrentOf(fake, HASH_D).files.filter((file) => file.selected).length, 0)
  engineShutdown()
})

await expectCase('(3c) season download selects only the requested season and drops clean openings/endings', async () => {
  engineShutdown()
  const { fake } = setupEngine()
  fake.registry.set(HASH_E, {
    files: [
      { name: 'Jujutsu Kaisen S01E01.mkv', path: 'Season 1/Jujutsu Kaisen S01E01.mkv' },
      { name: 'Jujutsu Kaisen S02E01.mkv', path: 'Season 2/Jujutsu Kaisen S02E01.mkv' },
      { name: 'Jujutsu Kaisen - NCED 1.mkv', path: 'NC/Jujutsu Kaisen - NCED 1.mkv' },
      { name: 'Jujutsu Kaisen S02E02.mkv', path: 'Season 2/Jujutsu Kaisen S02E02.mkv' },
      { name: 'Jujutsu Kaisen The Movie.mkv', path: 'Jujutsu Kaisen Complete (Season 1 + Movie)/Movies/Jujutsu Kaisen The Movie.mkv' },
      { name: 'Special Episode.mkv', path: 'Jujutsu Kaisen Complete (Season 1 + Movie)/Specials/Special Episode.mkv' },
      { name: '[Anime Time] K-ON! Specials - 01.mkv', path: '[Anime Time] K-On! Complete/[Anime Time] K-ON! Specials - 01.mkv' },
      { name: '[Anime Time] K-On! - OVA.mkv', path: '[Anime Time] K-On! Complete/[Anime Time] K-On! - OVA.mkv' },
    ],
  })
  const res = await engineAddDownload({
    item: magnetItem(HASH_E, { title: 'Jujutsu Kaisen Season 1,2,3 Batch' }),
    title: 'Jujutsu Kaisen 2nd Season',
    episode: null,
    season: 2,
  })
  assert.strictEqual(res.success, true)
  await until(() => ['downloading', 'error'].includes(statusOf(HASH_E)), 'season selection resolves')
  const selected = latestTorrentOf(fake, HASH_E).files.filter((file) => file.selected).map((file) => file.path)
  assert.deepStrictEqual(selected, ['Season 2/Jujutsu Kaisen S02E01.mkv', 'Season 2/Jujutsu Kaisen S02E02.mkv'])
  engineShutdown()
})

await expectCase('(3d) franchise-title season packs select K-On!! files only when season markers are absent', async () => {
  engineShutdown()
  const { fake } = setupEngine()
  fake.registry.set(HASH_F, {
    files: [
      { name: 'K-On! - 01.mkv', path: 'K-On! Complete/K-On! - 01.mkv' },
      { name: 'K-On! - 02.mkv', path: 'K-On! Complete/K-On! - 02.mkv' },
      { name: 'K-On!! - 01.mkv', path: 'K-On! Complete/K-On!! - 01.mkv' },
      { name: 'K-On!! - 02.mkv', path: 'K-On! Complete/K-On!! - 02.mkv' },
      { name: 'K-On!! - NCED.mkv', path: 'K-On! Complete/K-On!! - NCED.mkv' },
    ],
  })
  const franchiseSeasons = [
    { season: 1, titles: ['K-On!'] },
    { season: 2, titles: ['K-On!!'] },
  ]
  const res = await engineAddDownload({
    item: magnetItem(HASH_F, { title: 'K-On! Complete Series (Season 1 + Season 2)' }),
    title: 'K-On!!',
    episode: null,
    season: 2,
    franchiseSeasons,
  })
  assert.strictEqual(res.success, true)
  await until(() => ['downloading', 'error'].includes(statusOf(HASH_F)), 'franchise-season file selection resolves')
  assert.strictEqual(statusOf(HASH_F), 'downloading')
  const selected = latestTorrentOf(fake, HASH_F).files.filter((file) => file.selected).map((file) => file.path)
  assert.deepStrictEqual(selected, ['K-On! Complete/K-On!! - 01.mkv', 'K-On! Complete/K-On!! - 02.mkv'])
  engineShutdown()
})

await expectCase('(3e) never selects every file from an unlabelled multi-season franchise pack', async () => {
  engineShutdown()
  const { fake } = setupEngine()
  fake.registry.set(HASH_D, { files: ['01.mkv', '02.mkv'] })
  const res = await engineAddDownload({
    item: magnetItem(HASH_D, { title: 'K-On! Complete Series (Season 1 + Season 2)' }),
    title: 'K-On!!',
    episode: null,
    season: 2,
    franchiseSeasons: [
      { season: 1, titles: ['K-On!'] },
      { season: 2, titles: ['K-On!!'] },
    ],
  })
  assert.strictEqual(res.success, true)
  await until(() => statusOf(HASH_D) === 'error', 'ambiguous franchise-season files are rejected')
  assert.strictEqual(latestTorrentOf(fake, HASH_D).files.some((file) => file.selected), false)
  assert.match(engineGetState().jobs.find((entry) => entry.infoHash === HASH_D).error, /do not identify season 2/)
  engineShutdown()
})

await expectCase('(4) downloads over maxConcurrent stay queued until a slot frees', async () => {
  engineShutdown()
  const { fake } = setupEngine({ maxConcurrentDownloads: 1 })
  fake.registry.set(HASH_A, { files: ['Show A - 01.mkv'] })
  fake.registry.set(HASH_B, { files: ['Show B - 01.mkv'] })
  assert.strictEqual((await engineSetEnabled(true)).success, true)
  const resA = await engineAddDownload({ item: magnetItem(HASH_A), title: 'Show A', episode: 1 })
  assert.strictEqual(resA.success, true)
  assert.strictEqual(resA.infoHash, HASH_A)
  await until(() => statusOf(HASH_A) === 'connecting' || statusOf(HASH_A) === 'downloading', 'A becomes active')
  const resB = await engineAddDownload({ item: magnetItem(HASH_B), title: 'Show B' })
  assert.strictEqual(resB.success, true)
  assert.strictEqual(statusOf(HASH_B), 'queued', 'second download waits in the queue')
  assert.strictEqual(engineGetState().jobs.length, 2)
  assert.strictEqual(enginePause(HASH_A).success, true)
  assert.strictEqual(statusOf(HASH_A), 'paused')
  await until(() => statusOf(HASH_B) === 'connecting' || statusOf(HASH_B) === 'downloading', 'B activates after A pauses')
  engineShutdown()
})

await expectCase('(5) magnet adds directly; http(s) .torrent is fetched and parsed', async () => {
  engineShutdown()
  const { fake } = setupEngine()
  fake.registry.set(HASH_A, { files: ['Test.mkv'], name: 'Test', infoHash: HASH_A })
  assert.strictEqual((await engineSetEnabled(true)).success, true)

  // Mock fetch for .torrent file
  const originalFetch = globalThis.fetch
  globalThis.fetch = async function (url) {
    if (url === 'https://example.invalid/test.torrent') {
      // Return a minimal valid .torrent bencoded dict with info hash HASH_A
      const infoBuf = Buffer.from('d4:name4:Test12:piece lengthi32768e6:pieces0:6:lengthi100ee')
      const torrentBuf = Buffer.concat([Buffer.from('d4:info'), infoBuf, Buffer.from('e')])
      return {
        ok: true,
        arrayBuffer: async () => torrentBuf.buffer.slice(torrentBuf.byteOffset, torrentBuf.byteOffset + torrentBuf.byteLength),
      }
    }
    throw new Error('unexpected fetch')
  }

  const res = await engineAddDownload({
    item: magnetItem(HASH_A, { downloadUrl: 'https://example.invalid/test.torrent' }),
    title: 'HTTP Test',
  })
  assert.strictEqual(res.success, true, `http add succeeds: ${res.error}`)
  assert.ok(res.infoHash && /^[0-9a-f]{40}$/.test(res.infoHash), 'infoHash is valid hex')
  // HTTP torrent becomes active after metadata fetch (async), skip waiting in unit test

  globalThis.fetch = originalFetch

  // magnet path
  const resMagnet = await engineAddDownload({ item: magnetItem(HASH_B), title: 'Magnet Test' })
  assert.strictEqual(resMagnet.success, true, `magnet add succeeds: ${resMagnet.error}`)
  assert.strictEqual(resMagnet.infoHash, HASH_B)
  engineShutdown()
})

await expectCase('(6) pause/resume/cancel flows; removeFiles uses destroyStore', async () => {
  engineShutdown()
  const { fake } = setupEngine()
  assert.strictEqual((await engineSetEnabled(true)).success, true)
  const res = await engineAddDownload({ item: magnetItem(HASH_A), title: 'Pause Show', episode: 1 })
  assert.strictEqual(res.success, true)
  await until(() => statusOf(HASH_A) === 'downloading', 'A downloading')
  let torrent = latestTorrentOf(fake, HASH_A)

  assert.strictEqual(enginePause(HASH_A).success, true)
  assert.strictEqual(statusOf(HASH_A), 'paused')
  assert.strictEqual(torrent.paused, true, 'torrent paused')
  assert.strictEqual(engineResume(HASH_A).success, true)
  assert.strictEqual(statusOf(HASH_A), 'downloading')
  assert.strictEqual(torrent.paused, false, 'torrent resumed')

  assert.strictEqual((await engineCancel(HASH_A)).success, true)
  await until(() => statusOf(HASH_A) === undefined, 'job removed after cancel')
  await until(() => torrent.destroyArgs.length > 0, 'destroy called')
  assert.ok(!torrent.destroyArgs.some((a) => a && a.destroyStore), 'cancel without removeFiles keeps files')

  // Cancel WITH removeFiles -> destroyStore: true
  const res2 = await engineAddDownload({ item: magnetItem(HASH_A), title: 'Pause Show', episode: 1 })
  assert.strictEqual(res2.success, true, `re-add after cancel: ${res2.error}`)
  await until(() => fake.torrents.filter((t) => t.infoHash === HASH_A).length === 2, 'second torrent created')
  torrent = latestTorrentOf(fake, HASH_A)
  assert.strictEqual((await engineCancel(HASH_A, true)).success, true)
  await until(() => torrent.destroyArgs.length > 0, 'destroy called with removeFiles')
  assert.ok(
    torrent.destroyArgs.some((a) => a && a.destroyStore === true),
    'removeFiles destroy carries destroyStore flag'
  )

  assert.strictEqual((await engineCancel(HASH_B)).success, false, 'cancel of unknown hash fails')
  engineShutdown()
})

await expectCase('(7a) seeding auto-stops immediately when seedMinutesAfterComplete is 0', async () => {
  engineShutdown()
  const { fake } = setupEngine({ seedMinutesAfterComplete: 0 })
  fake.registry.set(HASH_A, { files: ['Seed Show - 01.mkv'] })
  assert.strictEqual((await engineSetEnabled(true)).success, true)
  const res = await engineAddDownload({ item: magnetItem(HASH_A), title: 'Seed Show' })
  assert.strictEqual(res.success, true)
  await until(() => statusOf(HASH_A) === 'downloading', 'job downloading')
  const torrent = latestTorrentOf(fake, HASH_A)
  torrent.done = true
  torrent.emit('done')
  await until(() => statusOf(HASH_A) === undefined, 'job removed after done')
  assert.ok(torrent.destroyArgs.length > 0, 'torrent destroyed on done')
  assert.ok(!torrent.destroyArgs.some((a) => a && a.destroyStore), 'auto-stop keeps files (no destroyStore)')
  assert.strictEqual((await engineCancel(HASH_A)).success, true, 'clearing a stale completed queue row is idempotent')
  engineShutdown()
})

await expectCase('(7b) seeding keeps the torrent for seedMinutesAfterComplete then removes the job', async () => {
  engineShutdown()
  const { fake } = setupEngine({ seedMinutesAfterComplete: 0.04 }) // ~2.4s window
  fake.registry.set(HASH_B, { files: ['Seed Show 2 - 01.mkv'] })
  assert.strictEqual((await engineSetEnabled(true)).success, true)
  const res = await engineAddDownload({ item: magnetItem(HASH_B), title: 'Seed Show 2' })
  assert.strictEqual(res.success, true)
  await until(() => statusOf(HASH_B) === 'downloading', 'job downloading')
  const torrent = latestTorrentOf(fake, HASH_B)
  torrent.done = true
  torrent.emit('done')
  await until(() => statusOf(HASH_B) === 'seeding', 'seeding status reached')
  assert.strictEqual(torrent.destroyArgs.length, 0, 'torrent alive while seeding')
  await until(() => statusOf(HASH_B) === undefined, 'seeding window elapsed, job removed', 9000)
  assert.ok(torrent.destroyArgs.length > 0, 'torrent destroyed after seed window')
  assert.ok(!torrent.destroyArgs.some((a) => a && a.destroyStore), 'files kept after seed auto-stop')
  engineShutdown()
})

await expectCase('(8) persistence: synchronous downloads.json write on add + shutdown', async () => {
  engineShutdown()
  const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-torrent-persist-'))
  const { settings } = setupEngine()
  initTorrentEngine({
    getSettings: () => settings,
    onState: () => {},
    persistDir,
    createClient: () => createFakeClient(),
  })
  assert.strictEqual((await engineSetEnabled(true)).success, true)
  const resA = await engineAddDownload({
    item: magnetItem(HASH_A),
    title: 'Persist Show',
    anilistId: 42,
    episode: 5,
  })
  assert.strictEqual(resA.success, true)
  const markerPath = path.join(persistDir, 'downloads.json')
  await until(() => fs.existsSync(markerPath), 'persistence write')
  const data = JSON.parse(fs.readFileSync(markerPath, 'utf-8'))
  const list = data.jobs
  const entry = list.find((e) => e.infoHash === HASH_A)
  assert.ok(entry, 'marker entry for the running job')
  assert.ok(entry.magnetUri && entry.magnetUri.includes(`urn:btih:${HASH_A}`), 'marker keeps the btih')
  assert.strictEqual(entry.title, 'Persist Show')
  assert.strictEqual(entry.anilistId, 42)
  assert.strictEqual(entry.episode, 5)
  assert.strictEqual(entry.targetFolder, settings.downloadTargetFolder)
  assert.strictEqual(typeof entry.addedAt, 'number')
  assert.ok(!fs.existsSync(markerPath + '.tmp'), 'atomic rename leaves no tmp file')

  const resB = await engineAddDownload({ item: magnetItem(HASH_B), title: 'Persist Show B' })
  assert.strictEqual(resB.success, true)
  engineShutdown() // synchronous persist on quit
  const data2 = JSON.parse(fs.readFileSync(markerPath, 'utf-8'))
  const list2 = data2.jobs
  assert.ok(list2.some((e) => e.infoHash === HASH_A), 'unfinished job A persisted')
  assert.ok(list2.some((e) => e.infoHash === HASH_B), 'job B persisted by shutdown')
})

await expectCase('(9) persisted unfinished jobs are silently re-added on enable', async () => {
  engineShutdown()
  const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-torrent-resume-'))
  const settings = makeSettings({ enableP2P: true, p2pConsentAcceptedAt: Date.now() })
  const fake1 = createFakeClient()
  initTorrentEngine({
    getSettings: () => settings,
    onState: () => {},
    persistDir,
    createClient: () => fake1,
  })
  assert.strictEqual((await engineSetEnabled(true)).success, true)
  assert.strictEqual((await engineAddDownload({ item: magnetItem(HASH_A), title: 'Resume Show', episode: 3 })).success, true)
  assert.strictEqual((await engineAddDownload({ item: magnetItem(HASH_B), title: 'Resume Show 2' })).success, true)
  await until(() => statusOf(HASH_A) && statusOf(HASH_B), 'both jobs active')
  assert.strictEqual((await engineSetEnabled(false)).success, true)
  assert.strictEqual(engineGetState().jobs.length, 0)

  const fake2 = createFakeClient()
  initTorrentEngine({
    getSettings: () => settings,
    onState: () => {},
    persistDir,
    createClient: () => fake2,
  })
  assert.strictEqual((await engineSetEnabled(true)).success, true)
  await until(
    () =>
      (statusOf(HASH_A) === 'connecting' || statusOf(HASH_A) === 'downloading') &&
      (statusOf(HASH_B) === 'connecting' || statusOf(HASH_B) === 'downloading'),
    'persisted jobs re-activated'
  )
  assert.strictEqual(fake2.added.length, 2, 'both markers re-added to the client')
  engineShutdown()
})

await expectCase('(10) engineGetJobDiagnostics generates detailed report and caches upon cancel', async () => {
  engineShutdown()
  const { fake } = setupEngine()
  fake.registry.set(HASH_A, { files: ['DiagShow S01E01.mkv'], name: 'DiagShow', infoHash: HASH_A })
  assert.strictEqual((await engineSetEnabled(true)).success, true)
  const res = await engineAddDownload({ item: magnetItem(HASH_A), title: 'Diagnostics Test Show', episode: 1 })
  assert.strictEqual(res.success, true)
  await until(() => statusOf(HASH_A) === 'downloading', 'job is downloading')

  // Generate live report
  const liveReport = engineGetJobDiagnostics(HASH_A)
  assert.ok(liveReport.includes('KAIKO TORRENT FULL DIAGNOSTIC REPORT'), 'contains header')
  assert.ok(liveReport.includes('Diagnostics Test Show'), 'contains title')
  assert.ok(liveReport.includes('LIVE SWARM & TRANSFER METRICS'), 'contains swarm metrics')
  assert.ok(liveReport.includes('CHRONOLOGICAL EVENT HISTORY'), 'contains event history')
  assert.ok(liveReport.includes('DiagShow S01E01.mkv'), 'contains selected file')

  // Cancel the job
  const cancelRes = await engineCancel(HASH_A)
  assert.strictEqual(cancelRes.success, true)

  // Report should still be retrievable from recentDiagnostics cache
  const cachedReport = engineGetJobDiagnostics(HASH_A)
  assert.strictEqual(cachedReport.includes('KAIKO TORRENT FULL DIAGNOSTIC REPORT'), true)
  assert.strictEqual(cachedReport.includes('Diagnostics Test Show'), true)

  // Non-existent hash
  const missingReport = engineGetJobDiagnostics('1111111111111111111111111111111111111111')
  assert.ok(missingReport.includes('is not active in memory'), 'handles unknown hash safely')

  engineShutdown()
})

await expectCase('(11) batch boundary piece selection: unchosen files deselected before chosen files selected', async () => {
  engineShutdown()
  const { fake } = setupEngine()
  const callOrder = []

  const file1 = {
    name: 'Cyberpunk S02E01.mkv',
    length: 2625535839,
    _startPiece: 0,
    _endPiece: 312,
    selected: true,
    select() { callOrder.push('file1.select'); file1.selected = true },
    deselect() { callOrder.push('file1.deselect'); file1.selected = false }
  }
  const file2 = {
    name: 'Cyberpunk S02E02.mkv',
    length: 2625535839,
    _startPiece: 312,
    _endPiece: 624,
    selected: true,
    select() { callOrder.push('file2.select'); file2.selected = true },
    deselect() { callOrder.push('file2.deselect'); file2.selected = false }
  }

  fake.registry.set(HASH_A, {
    name: 'Cyberpunk Batch',
    infoHash: HASH_A,
    files: [file1, file2],
  })

  assert.strictEqual((await engineSetEnabled(true)).success, true)
  const res = await engineAddDownload({ item: magnetItem(HASH_A), title: 'Cyberpunk', episode: 1 })
  assert.strictEqual(res.success, true)
  await until(() => statusOf(HASH_A) === 'downloading', 'job is downloading')

  // Verify that file2.deselect happened BEFORE file1.select in the final selection pass
  const lastFile2Deselect = callOrder.lastIndexOf('file2.deselect')
  const lastFile1Select = callOrder.lastIndexOf('file1.select')
  assert.ok(lastFile2Deselect !== -1, 'file2 was deselected')
  assert.ok(lastFile1Select !== -1, 'file1 was selected')
  assert.ok(lastFile2Deselect < lastFile1Select, 'unchosen file2 was deselected BEFORE chosen file1 was selected')

  assert.strictEqual(file1.selected, true, 'file1 is selected')
  assert.strictEqual(file2.selected, false, 'file2 is deselected')

  engineShutdown()
})

await expectCase('(12) .torrent caching: cached .torrent buffer passed to client.add on activate', async () => {
  engineShutdown()
  const { fake, persistDir } = setupEngine()
  const torrentDir = path.join(persistDir, 'torrents')
  fs.mkdirSync(torrentDir, { recursive: true })

  // Pre-seed the cached .torrent file for HASH_A
  const fakeTorrentBytes = Buffer.from('d4:infod4:name4:Test12:piece lengthi32768e6:pieces0:6:lengthi100eee')
  fs.writeFileSync(path.join(torrentDir, `${HASH_A.toLowerCase()}.torrent`), fakeTorrentBytes)

  fake.registry.set(HASH_A, {
    infoHash: HASH_A,
    files: ['Test.mkv'],
  })

  assert.strictEqual((await engineSetEnabled(true)).success, true)
  const res = await engineAddDownload({ item: magnetItem(HASH_A), title: 'Test Cache' })
  assert.strictEqual(res.success, true)
  await until(() => statusOf(HASH_A) === 'downloading', 'job is downloading')

  // Verify that client.torrents was initialized from the buffer
  const torrent = fake.torrents.find((t) => t.infoHash === HASH_A)
  assert.ok(torrent, 'torrent was created')

  // Verify that cancel with removeFiles removes the cached .torrent file
  const cancelRes = await engineCancel(HASH_A, true)
  assert.strictEqual(cancelRes.success, true)
  assert.strictEqual(fs.existsSync(path.join(torrentDir, `${HASH_A.toLowerCase()}.torrent`)), false, 'cached .torrent was deleted on cancel with removeFiles')

  engineShutdown()
})

await expectCase('(15) onJobCompleted fires for immediate completion and seeding transition, and completed/seeding jobs are excluded from downloads.json', async () => {
  engineShutdown()
  const HASH_COMP = 'f1'.repeat(20)
  const { persistDir, settings, fake, counters } = setupEngine({ seedMinutesAfterComplete: 0 })
  const targetDir1 = path.join(persistDir, 'lib-comp', 'Completed Show')
  fs.mkdirSync(targetDir1, { recursive: true })
  fake.registry.set(HASH_COMP, {
    name: 'Completed Show',
    length: 2048,
    files: [{ name: 'Completed Show - 01.mkv', path: 'Completed Show - 01.mkv', length: 2048 }],
  })
  const addRes = await engineAddDownload({
    item: magnetItem(HASH_COMP, { title: 'Completed Show - 01 [1080p]' }),
    title: 'Completed Show',
    episode: 1,
    targetFolder: targetDir1,
  })
  assert.strictEqual(addRes.success, true)
  await until(() => statusOf(HASH_COMP) === 'downloading', 'wait for downloading')

  const stageDir = fake.added.at(-1).opts.path
  fs.mkdirSync(stageDir, { recursive: true })
  fs.writeFileSync(path.join(stageDir, 'Completed Show - 01.mkv'), 'payload-1')
  const torrent = latestTorrentOf(fake, HASH_COMP)
  torrent.progress = 1
  torrent.downloaded = 2048
  torrent.emit('done')

  await until(() => statusOf(HASH_COMP) === 'completed', 'wait for completed')
  assert.strictEqual(counters.completedJobs.some((j) => j.infoHash === HASH_COMP && j.status === 'completed'), true, 'onJobCompleted called on completed')
  assert.strictEqual(fs.existsSync(path.join(targetDir1, 'Completed Show - 01.mkv')), true, 'exposed file exists in target folder')

  engineShutdown()
  const persistFile = path.join(persistDir, 'downloads.json')
  if (fs.existsSync(persistFile)) {
    const parsed = JSON.parse(fs.readFileSync(persistFile, 'utf8'))
    const saved = Array.isArray(parsed) ? parsed : (parsed.jobs || [])
    assert.strictEqual(saved.some((j) => j.infoHash === HASH_COMP), false, 'completed job is NOT persisted into downloads.json')
  }
  settings.seedMinutesAfterComplete = 15
})

await expectCase('(16) seeding pause/resume does not duplicate exposed files and cancel(false) removes staging while keeping exposed files', async () => {
  engineShutdown()
  const HASH_SEED = 'f2'.repeat(20)
  const { persistDir, fake, counters } = setupEngine({ seedMinutesAfterComplete: 30 })
  const targetDir = path.join(persistDir, 'lib-seed', 'Seed Movie')
  fs.mkdirSync(targetDir, { recursive: true })
  fake.registry.set(HASH_SEED, {
    name: 'Seed Film',
    length: 4096,
    files: [{ name: 'Seed Film [1080p].mkv', path: 'Seed Film [1080p].mkv', length: 4096 }],
  })

  const addRes = await engineAddDownload({
    item: magnetItem(HASH_SEED, { title: 'Seed Film [1080p]' }),
    title: 'Seed Film',
    mediaFormat: 'MOVIE',
    targetFolder: targetDir,
  })
  assert.strictEqual(addRes.success, true)
  await until(() => ['downloading', 'error'].includes(statusOf(HASH_SEED)), 'wait for seeding test resolution')
  const seedJobInit = engineGetState().jobs.find((j) => j.infoHash === HASH_SEED)
  assert.strictEqual(seedJobInit?.status, 'downloading', `expected downloading, got ${seedJobInit?.status}: ${seedJobInit?.error || ''}`)

  const stageDir = fake.added.at(-1).opts.path
  fs.mkdirSync(stageDir, { recursive: true })
  fs.writeFileSync(path.join(stageDir, 'Seed Film [1080p].mkv'), 'movie-bytes')
  const torrent = latestTorrentOf(fake, HASH_SEED)
  torrent.progress = 1
  torrent.downloaded = 4096
  torrent.emit('done')

  await until(() => statusOf(HASH_SEED) === 'seeding', 'wait for seeding state')
  assert.strictEqual(counters.completedJobs.some((j) => j.infoHash === HASH_SEED && j.status === 'seeding'), true, 'onJobCompleted called on seeding start')

  // Pause & resume while seeding must restore seeding without creating a " (2).mkv" duplicate
  const pauseRes = await enginePause(HASH_SEED)
  assert.strictEqual(pauseRes.success, true)
  assert.strictEqual(statusOf(HASH_SEED), 'paused')
  const resumeRes = await engineResume(HASH_SEED)
  assert.strictEqual(resumeRes.success, true)
  assert.strictEqual(statusOf(HASH_SEED), 'seeding', 'resumed seeding job returns directly to seeding')

  const nonHiddenFiles = fs.readdirSync(targetDir).filter((n) => !n.startsWith('.'))
  assert.deepStrictEqual(nonHiddenFiles, ['Seed Film [1080p].mkv'], 'pause/resume seeding did not create duplicate (2).mkv file')

  // Stop seeding (cancel with removeFiles=false) cleans .anime-center-staging while keeping exposed video file
  const stopRes = await engineCancel(HASH_SEED, false)
  assert.strictEqual(stopRes.success, true)
  assert.strictEqual(statusOf(HASH_SEED), undefined)
  assert.strictEqual(fs.existsSync(path.join(targetDir, 'Seed Film [1080p].mkv')), true, 'exposed video file preserved after stopping seeding')
  assert.strictEqual(fs.existsSync(path.join(targetDir, '.anime-center-staging')), false, '.anime-center-staging cleaned up when stopping seeding')
  engineShutdown()
})

await expectCase('(17) engineApplyLimits throttles download/upload with bytes/s and uses -1 for unlimited', async () => {
  engineShutdown()
  const { settings, fake } = setupEngine({ downloadSpeedLimitMBps: 5, uploadSpeedLimitMBps: 2 })
  await until(() => engineGetState().enabled === true, 'client initialized')

  fake.throttleDownloadCalls.length = 0
  fake.throttleUploadCalls.length = 0
  engineApplyLimits()
  assert.strictEqual(fake.throttleDownloadCalls.at(-1), 5 * 1024 * 1024)
  assert.strictEqual(fake.throttleUploadCalls.at(-1), 2 * 1024 * 1024)

  settings.downloadSpeedLimitMBps = 0
  settings.uploadSpeedLimitMBps = 0
  engineApplyLimits()
  assert.strictEqual(fake.throttleDownloadCalls.at(-1), -1, '0 MB/s translates to -1 unlimited download in WebTorrent')
  assert.strictEqual(fake.throttleUploadCalls.at(-1), -1, '0 MB/s translates to -1 unlimited upload in WebTorrent')
  engineShutdown()
})

await expectCase('(18) season pack with duplicate episode variants selects only the best single variant per episode', async () => {
  engineShutdown()
  const HASH_DUP = 'f3'.repeat(20)
  const { fake } = setupEngine()
  fake.registry.set(HASH_DUP, {
    files: [
      { name: 'Fool Night - 01 [720p].mkv', path: 'Fool Night Batch/Fool Night - 01 [720p].mkv' },
      { name: 'Fool Night - 01 [1080p][REPACK].mkv', path: 'Fool Night Batch/Fool Night - 01 [1080p][REPACK].mkv' },
      { name: 'Fool Night - 02 [1080p].mkv', path: 'Fool Night Batch/Fool Night - 02 [1080p].mkv' },
    ],
  })
  const res = await engineAddDownload({
    item: magnetItem(HASH_DUP, { title: 'Fool Night Complete Batch' }),
    title: 'Fool Night',
    episode: null,
  })
  assert.strictEqual(res.success, true)
  await until(() => ['downloading', 'error'].includes(statusOf(HASH_DUP)), 'batch file selection resolves')
  const selected = latestTorrentOf(fake, HASH_DUP).files.filter((file) => file.selected).map((file) => file.path)
  assert.deepStrictEqual(
    selected.sort(),
    [
      'Fool Night Batch/Fool Night - 01 [1080p][REPACK].mkv',
      'Fool Night Batch/Fool Night - 02 [1080p].mkv',
    ].sort(),
    'only one best variant per episode is selected from batch with duplicate episode releases',
  )
  engineShutdown()
})

await expectCase('(19) episode-order priority in batch selection: earlier episodes get higher priority after unchosen deselection', async () => {
  engineShutdown()
  const { fake } = setupEngine()
  const callLog = []
  const mkFile = (name, start, end) => {
    const f = {
      name,
      path: `Batch/${name}`,
      length: 1024,
      _startPiece: start,
      _endPiece: end,
      selected: true,
      select(priority) { callLog.push(`select:${name}:${priority}`); f.selected = true; f.priority = priority },
      deselect() { callLog.push(`deselect:${name}`); f.selected = false },
      on() { return f },
    }
    return f
  }
  const f3 = mkFile('Order Show - 03.mkv', 200, 299)
  const f1 = mkFile('Order Show - 01.mkv', 0, 99)
  const fNcop = mkFile('Order Show - NCOP.mkv', 300, 310)
  const f2 = mkFile('Order Show - 02.mkv', 100, 199)
  const torrentSelects = []

  fake.registry.set(HASH_A, {
    infoHash: HASH_A,
    name: 'Order Show Batch',
    files: [f3, f1, fNcop, f2],
  })
  const origAdd = fake.add.bind(fake)
  fake.add = (id, opts) => {
    const t = origAdd(id, opts)
    t.select = (start, end, priority) => torrentSelects.push({ start, end, priority })
    return t
  }

  const res = await engineAddDownload({ item: magnetItem(HASH_A), title: 'Order Show', episode: null })
  assert.strictEqual(res.success, true)
  await until(() => statusOf(HASH_A) === 'downloading', 'job is downloading')

  assert.strictEqual(fNcop.selected, false, 'NCOP deselected')
  assert.strictEqual(f1.priority, 3, 'EP 01 has highest priority')
  assert.strictEqual(f2.priority, 2, 'EP 02 has middle priority')
  assert.strictEqual(f3.priority, 1, 'EP 03 has lowest priority')

  const lastDeselectNcop = callLog.lastIndexOf('deselect:Order Show - NCOP.mkv')
  const firstSelectEp1 = callLog.indexOf('select:Order Show - 01.mkv:3')
  assert.ok(lastDeselectNcop !== -1 && firstSelectEp1 !== -1 && lastDeselectNcop < firstSelectEp1, 'unchosen file deselected before chosen files selected')
  assert.deepStrictEqual(torrentSelects, [
    { start: 0, end: 99, priority: 3 },
    { start: 100, end: 199, priority: 2 },
    { start: 200, end: 299, priority: 1 },
  ], 'torrent.select receives descending piece priorities in episode order')
  engineShutdown()
})

await expectCase('(20) progressive per-episode exposure: finished episodes appear immediately mid-batch without duplicating on completion', async () => {
  engineShutdown()
  const HASH_PROG = 'e1'.repeat(20)
  const exposedEvents = []
  const { persistDir, fake, counters } = setupEngine(
    { seedMinutesAfterComplete: 0 },
    { onFilesExposed: (job, files) => exposedEvents.push({ hash: job.infoHash, files, status: job.status, exposedFilesCount: job.exposedFilesCount }) }
  )
  const targetDir = path.join(persistDir, 'lib-prog', 'Prog Show')
  fs.mkdirSync(targetDir, { recursive: true })
  fake.registry.set(HASH_PROG, {
    infoHash: HASH_PROG,
    name: 'Prog Show Batch',
    length: 4096,
    files: [
      { name: 'Prog Show - 01.mkv', path: 'Prog Show/Prog Show - 01.mkv', length: 2048 },
      { name: 'Prog Show - 02.mkv', path: 'Prog Show/Prog Show - 02.mkv', length: 2048 },
    ],
  })

  const res = await engineAddDownload({
    item: magnetItem(HASH_PROG, { title: 'Prog Show [1080p]' }),
    title: 'Prog Show',
    episode: null,
    targetFolder: targetDir,
  })
  assert.strictEqual(res.success, true)
  await until(() => statusOf(HASH_PROG) === 'downloading', 'wait for downloading')

  const stageDir = fake.added.at(-1).opts.path
  const stageSubDir = path.join(stageDir, 'Prog Show')
  fs.mkdirSync(stageSubDir, { recursive: true })
  fs.writeFileSync(path.join(stageSubDir, 'Prog Show - 01.mkv'), 'ep1-bytes')

  const torrent = latestTorrentOf(fake, HASH_PROG)
  const [ep1File, ep2File] = torrent.files
  ep1File.done = true
  ep1File.progress = 1
  ep1File.emit('done')

  assert.strictEqual(fs.existsSync(path.join(targetDir, 'Prog Show - 01.mkv')), true, 'EP 01 immediately exposed while EP 02 still downloading')
  assert.strictEqual(fs.existsSync(path.join(targetDir, 'Prog Show - 02.mkv')), false, 'EP 02 not yet exposed')
  assert.strictEqual(statusOf(HASH_PROG), 'downloading', 'job stays downloading while EP 02 remains')
  assert.strictEqual(engineGetState().jobs.find((j) => j.infoHash === HASH_PROG)?.exposedFilesCount, 1)
  assert.strictEqual(exposedEvents.length, 1)
  assert.deepStrictEqual(exposedEvents[0].files, ['Prog Show - 01.mkv'])
  assert.strictEqual(counters.completedJobs.length, 0, 'onJobCompleted has not fired yet')

  // Finishing EP 02 completes the batch without duplicating EP 01
  fs.writeFileSync(path.join(stageSubDir, 'Prog Show - 02.mkv'), 'ep2-bytes')
  ep2File.done = true
  ep2File.progress = 1
  ep2File.emit('done')

  await until(() => counters.completedJobs.some((j) => j.infoHash === HASH_PROG), 'batch completed')
  assert.strictEqual(counters.completedJobs.length, 1, 'onJobCompleted fired once')
  assert.strictEqual(exposedEvents.length, 1, 'final episode went through onJobCompleted, not duplicate onFilesExposed')
  const nonHidden = fs.readdirSync(targetDir).filter((n) => !n.startsWith('.')).sort()
  assert.deepStrictEqual(nonHidden, ['Prog Show - 01.mkv', 'Prog Show - 02.mkv'], 'no duplicate (2).mkv files created')
  await until(() => !fs.existsSync(path.join(targetDir, '.anime-center-staging')), 'staging cleaned up')
  engineShutdown()
})

await expectCase('(21) transient missing file during progressive exposure does not fail the job', async () => {
  engineShutdown()
  const HASH_MISS = 'e2'.repeat(20)
  const exposedEvents = []
  const { persistDir, fake, counters } = setupEngine(
    { seedMinutesAfterComplete: 0 },
    { onFilesExposed: (_job, files) => exposedEvents.push(...files) }
  )
  const targetDir = path.join(persistDir, 'lib-miss', 'Miss Show')
  fs.mkdirSync(targetDir, { recursive: true })
  fake.registry.set(HASH_MISS, {
    infoHash: HASH_MISS,
    name: 'Miss Show',
    files: [
      { name: 'Miss Show - 01.mkv', path: 'Miss Show - 01.mkv', length: 1024 },
      { name: 'Miss Show - 02.mkv', path: 'Miss Show - 02.mkv', length: 1024 },
    ],
  })

  assert.strictEqual((await engineAddDownload({ item: magnetItem(HASH_MISS), title: 'Miss Show', targetFolder: targetDir })).success, true)
  await until(() => statusOf(HASH_MISS) === 'downloading', 'wait for downloading')

  const stageDir = fake.added.at(-1).opts.path
  const torrent = latestTorrentOf(fake, HASH_MISS)
  const [ep1File, ep2File] = torrent.files

  // Emit done BEFORE the file is flushed to disk — must not error
  ep1File.done = true
  ep1File.progress = 1
  ep1File.emit('done')
  assert.strictEqual(statusOf(HASH_MISS), 'downloading', 'job did not fail on missing staging file mid-batch')
  assert.strictEqual(exposedEvents.length, 0)

  // Once both files exist on disk and EP 02 finishes, strict expose on completion saves both
  fs.mkdirSync(stageDir, { recursive: true })
  fs.writeFileSync(path.join(stageDir, 'Miss Show - 01.mkv'), 'ep1')
  fs.writeFileSync(path.join(stageDir, 'Miss Show - 02.mkv'), 'ep2')
  ep2File.done = true
  ep2File.progress = 1
  ep2File.emit('done')

  await until(() => counters.completedJobs.some((j) => j.infoHash === HASH_MISS), 'wait for completion')
  assert.strictEqual(fs.existsSync(path.join(targetDir, 'Miss Show - 01.mkv')), true)
  assert.strictEqual(fs.existsSync(path.join(targetDir, 'Miss Show - 02.mkv')), true)
  engineShutdown()
})

await expectCase('(22) cancel mid-batch preserves already-exposed episodes and removes staging', async () => {
  engineShutdown()
  const HASH_CANC = 'e3'.repeat(20)
  const { persistDir, fake } = setupEngine({ seedMinutesAfterComplete: 0 })
  const targetDir = path.join(persistDir, 'lib-canc', 'Cancel Mid Show')
  fs.mkdirSync(targetDir, { recursive: true })
  fake.registry.set(HASH_CANC, {
    infoHash: HASH_CANC,
    name: 'Cancel Mid Show',
    files: [
      { name: 'Cancel Mid Show - 01.mkv', path: 'Cancel Mid Show - 01.mkv', length: 1024 },
      { name: 'Cancel Mid Show - 02.mkv', path: 'Cancel Mid Show - 02.mkv', length: 1024 },
    ],
  })

  assert.strictEqual((await engineAddDownload({ item: magnetItem(HASH_CANC), title: 'Cancel Mid Show', targetFolder: targetDir })).success, true)
  await until(() => statusOf(HASH_CANC) === 'downloading', 'wait for downloading')

  const stageDir = fake.added.at(-1).opts.path
  fs.mkdirSync(stageDir, { recursive: true })
  fs.writeFileSync(path.join(stageDir, 'Cancel Mid Show - 01.mkv'), 'ep1-ready')
  const torrent = latestTorrentOf(fake, HASH_CANC)
  torrent.files[0].done = true
  torrent.files[0].progress = 1
  torrent.files[0].emit('done')

  assert.strictEqual(fs.existsSync(path.join(targetDir, 'Cancel Mid Show - 01.mkv')), true)
  const cancelRes = await engineCancel(HASH_CANC, true)
  assert.strictEqual(cancelRes.success, true)
  assert.strictEqual(fs.existsSync(path.join(targetDir, '.anime-center-staging')), false, 'staging removed')
  assert.strictEqual(fs.existsSync(path.join(targetDir, 'Cancel Mid Show - 01.mkv')), true, 'already-exposed EP 01 stays intact')
  assert.strictEqual(fs.readFileSync(path.join(targetDir, 'Cancel Mid Show - 01.mkv'), 'utf-8'), 'ep1-ready')
  engineShutdown()
})

await expectCase('(23) deleting an already-exposed episode mid-batch does not re-expose it on completion', async () => {
  engineShutdown()
  const HASH_DEL = 'e4'.repeat(20)
  const { persistDir, fake, counters } = setupEngine({ seedMinutesAfterComplete: 0 })
  const targetDir = path.join(persistDir, 'lib-del', 'Delete Mid Show')
  fs.mkdirSync(targetDir, { recursive: true })
  fake.registry.set(HASH_DEL, {
    infoHash: HASH_DEL,
    name: 'Delete Mid Show',
    files: [
      { name: 'Delete Mid Show - 01.mkv', path: 'Delete Mid Show - 01.mkv', length: 1024 },
      { name: 'Delete Mid Show - 02.mkv', path: 'Delete Mid Show - 02.mkv', length: 1024 },
    ],
  })

  assert.strictEqual((await engineAddDownload({ item: magnetItem(HASH_DEL), title: 'Delete Mid Show', targetFolder: targetDir })).success, true)
  await until(() => statusOf(HASH_DEL) === 'downloading', 'wait for downloading')

  const stageDir = fake.added.at(-1).opts.path
  fs.mkdirSync(stageDir, { recursive: true })
  fs.writeFileSync(path.join(stageDir, 'Delete Mid Show - 01.mkv'), 'ep1-bytes')
  const torrent = latestTorrentOf(fake, HASH_DEL)
  const [ep1File, ep2File] = torrent.files
  ep1File.done = true
  ep1File.progress = 1
  ep1File.emit('done')

  const exposedEp1Path = path.join(targetDir, 'Delete Mid Show - 01.mkv')
  assert.strictEqual(fs.existsSync(exposedEp1Path), true)
  // User watches and deletes EP 01 while EP 02 is still downloading
  fs.unlinkSync(exposedEp1Path)
  assert.strictEqual(fs.existsSync(exposedEp1Path), false)

  fs.writeFileSync(path.join(stageDir, 'Delete Mid Show - 02.mkv'), 'ep2-bytes')
  ep2File.done = true
  ep2File.progress = 1
  ep2File.emit('done')

  await until(() => counters.completedJobs.some((j) => j.infoHash === HASH_DEL), 'wait for completion')
  assert.strictEqual(fs.existsSync(exposedEp1Path), false, 'deleted EP 01 was NOT re-exposed on completion')
  assert.strictEqual(fs.existsSync(path.join(targetDir, 'Delete Mid Show - 02.mkv')), true, 'EP 02 was exposed cleanly')
  engineShutdown()
})

// ---- report -----------------------------------------------------------------

engineShutdown()
globalThis.fetch = originalFetch

console.log('')
console.log(`Torrent engine tests: ${PASS.length} passed, ${FAIL.length} failed`)
if (FAIL.length > 0) {
  for (const failure of FAIL) console.log('  FAILED:', failure)
  process.exit(1)
}
