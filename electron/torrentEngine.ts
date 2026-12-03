/**
 * Simplified BitTorrent download engine (Phase 5).
 *
 * Removed: VPN guard. The engine is a wrapper over webtorrent with:
 * - Queue management with concurrency limits
 * - Magnet and .torrent file support (fetched through electron.net.fetch so
 *   system proxy setups work)
 * - Selective per-episode download (webtorrent default-selects EVERYTHING, and
 *   torrent.done/progress count every file — so completion and progress are
 *   tracked over the SELECTED files instead, or deselected files would leave a
 *   job stuck at e.g. 11% "downloading" forever while occupying a queue slot)
 * - Persistence of unfinished jobs
 * - Seeding with a per-job deadline
 * - A stuck-connecting watchdog for magnets whose metadata never arrives
 */

import fs from 'fs'
import path from 'path'
import { parseReleaseCore } from '../src/lib/releaseParser/regexEngine.ts'
import { markFileDownloadCompleted } from './torrents.ts'
import type { AppSettings, TorrentJob, TorrentJobStatus, ReleaseSearchResult } from './types.ts'

const MAX_SEGMENT_LENGTH = 100

export interface TorrentClientLike {
  add: (
    torrentId: string | Buffer,
    opts?: Record<string, unknown>,
    onTorrent?: (torrent: TorrentLike) => void
  ) => unknown
  torrents: unknown[]
  destroy: (cb?: (err?: Error | null) => void) => void
  throttleDownload?: (bytesPerSec: number) => unknown
  throttleUpload?: (bytesPerSec: number) => unknown
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown
}

export interface TorrentLike {
  infoHash: string
  name?: string
  magnetURI?: string
  torrentFile?: Buffer | Uint8Array
  files?: TorrentFileLike[]
  paused?: boolean
  done?: boolean
  progress?: number
  downloaded?: number
  length?: number
  downloadSpeed?: number
  uploadSpeed?: number
  numPeers?: number
  bitfield?: { get: (index: number) => boolean }
  wires?: Array<{ peerPieces?: { get: (index: number) => boolean } }>
  pieceLength?: number
  select?: (start: number, end: number, priority?: number) => void
  deselect?: (start: number, end: number) => void
  critical?: (start: number, end: number) => void
  timeRemaining?: number
  pause: () => void
  resume: () => void
  destroy: (opts?: { destroyStore?: boolean } | null, cb?: () => void) => void
  on: (event: string, listener: (...args: unknown[]) => void) => unknown
}

export interface TorrentFileLike {
  name: string
  /** Path relative to torrent root (provided by WebTorrent). */
  path?: string
  length?: number
  progress?: number
  /** webtorrent marks a file complete when every piece in its range is verified */
  done?: boolean
  /** WebTorrent's current file-to-piece range, used for live swarm diagnostics. */
  _startPiece?: number
  _endPiece?: number
  select?: (priority?: number) => void
  deselect?: () => void
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown
}

interface InternalJob {
  infoHash: string
  title: string
  releaseTitle?: string
  anilistId: number | null
  episode: number | null
  targetFolder: string
  downloadDir: string
  magnetUri: string
  status: TorrentJobStatus
  addedAt: number
  completedAt: number | null
  error?: string
  torrent: TorrentLike | null
  /** WebTorrent creates this object before magnet metadata is available. */
  connectingTorrent?: TorrentLike | null
  seedingDeadline: number | null
  queueSeq: number
  /** Requested episode for selective download; null = whole season pack */
  requestedEpisode: number | null
  /** Requested episode set; null means select the whole season pack. */
  requestedEpisodes: number[] | null
  requestedSeason?: number | null
  requestedFormat?: string | null
  requestedAliases?: string[]
  /** Episode count of the requested title: >1 marks a multi-episode OVA
   *  series (Hellsing Ultimate), where the OVA download selects every
   *  matching file instead of exactly one. */
  requestedEpisodeCount?: number | null
  /** AniList PREQUEL/SEQUEL season names used to isolate punctuation-only seasons (e.g. K-On! / K-On!!). */
  franchiseSeasons?: Array<{ season: number; titles: string[] }>
  /** Track if we've already attempted file selection */
  fileSelectionDone: boolean
  /** Per-file progress for UI */
  filesProgress: Array<{ name: string; progress: number; length: number }>
  /** Timestamp when job entered 'connecting' state */
  connectingSince?: number
  /** Monotonic progress sample used to distinguish a stalled swarm from metadata loading. */
  lastProgressBytes?: number
  lastProgressAt?: number
  missingPieces?: number
  availableMissingPieces?: number
  stallRecoveryCount?: number
  lastWarning?: string
  lastCriticalAt?: number
  recoveryInProgress?: boolean
  /** Seed count shown by the provider at search time (a potentially stale snapshot). */
  reportedSeeders?: number | null
  providerName?: string
  /** Files left selected by the selective-download pass; null = whole torrent kept (webtorrent default) */
  selectedFiles: TorrentFileLike[] | null
  /** How many of selectedFiles have completed */
  selectedDone: number
  /** Progress over the selected files only (0..1); null until the first progress tick */
  selectedProgress: number | null
  /** Sum of selectedFiles lengths, drives the UI byte counters for episode jobs */
  selectedTotalBytes: number
  /** Torrent stage directory is nested under the anime folder to keep files on one volume. */
  animeFolder: string
  /** Speed limit flags (legacy, kept for compatibility) */
  dlLimitedByCap?: boolean
  ulLimitedByCap?: boolean
  /** Guard against re-exposing/duplicating files when resuming or re-firing done. */
  filesExposed?: boolean
  /** Stable lowercase file keys already exposed (or skipped because episode exists) mid-batch. */
  exposedFileKeys: Set<string>
  /** Prevents attaching duplicate 'done' listeners when selection is upgraded mid-download. */
  attachedDoneFiles?: WeakSet<TorrentFileLike>
  /** Chronological event log recorded for diagnostic export */
  eventLogs?: Array<{ time: string; msg: string; level?: 'info' | 'warn' | 'error' }>
}

const DOWNLOADS_FILE = 'downloads.json'

let deps: {
  getSettings: () => AppSettings
  onState: (state: any) => void
  onFilesExposed?: (job: TorrentJob, newlyExposedFiles: string[]) => void
  onJobCompleted?: (job: TorrentJob) => void
  persistDir: string
  appVersion?: string
  createClient?: () => TorrentClientLike
} | null = null
let client: TorrentClientLike | null = null
let enabled = false
const jobs = new Map<string, InternalJob>()
const diagnosedTorrents = new WeakSet<TorrentLike>()
const recentDiagnostics = new Map<string, string>()
let seqCounter = 0

// ---- Utilities ---------------------------------------------------------------

function addJobLog(job: InternalJob, msg: string, level: 'info' | 'warn' | 'error' = 'info'): void {
  if (!job.eventLogs) job.eventLogs = []
  const time = new Date().toISOString().replace('T', ' ').slice(0, 19)
  job.eventLogs.push({ time, msg, level })
  if (job.eventLogs.length > 300) {
    job.eventLogs.shift()
  }
}

function log(...args: unknown[]): void {
  console.log('[torrentEngine]', ...args)
}

function warn(...args: unknown[]): void {
  console.warn('[torrentEngine]', ...args)
}

function errMsg(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === 'string') return err
  return String(err)
}

function normHash(infoHash: unknown): string {
  return typeof infoHash === 'string' ? infoHash.trim().toLowerCase() : ''
}

/** Destroy matching torrents through WebTorrent's own lifecycle. Calling
 * client.remove() after destroy is both redundant and async in WebTorrent 3;
 * duplicate fire-and-forget calls reject when the torrent is already gone. */
function destroyClientTorrents(clientLike: TorrentClientLike | null, infoHash: string, opts?: { destroyStore?: boolean }): void {
  const torrents = (clientLike as any)?.torrents
  if (!Array.isArray(torrents)) return
  const key = normHash(infoHash)
  for (const torrent of [...torrents]) {
    if (normHash(torrent?.infoHash) !== key || torrent?.destroyed) continue
    try { torrent.destroy?.(opts, () => {}) } catch {}
  }
}

function getCachedTorrentPath(infoHash: unknown): string | null {
  if (!deps?.persistDir) return null
  const h = normHash(infoHash)
  if (!h) return null
  const dir = path.join(deps.persistDir, 'torrents')
  try { fs.mkdirSync(dir, { recursive: true }) } catch {}
  return path.join(dir, `${h}.torrent`)
}

export function sanitizePathSegment(raw: string): string {
  const trimmed = (typeof raw === 'string' ? raw : '').replace(
    /[\u0000-\u001f<>:"/\\|?*]/g,
    ''
  )
  let cleaned = trimmed.replace(/\s+/g, ' ').trim().replace(/[. ]+$/g, '')
  if (!cleaned) return 'download'
  if (cleaned.length > MAX_SEGMENT_LENGTH) {
    cleaned = cleaned.slice(0, MAX_SEGMENT_LENGTH).replace(/[. ]+$/g, '')
  }
  return cleaned || 'download'
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

function base32ToHex(input: string): string | null {
  let value = 0
  let bits = 0
  const bytes: number[] = []
  for (const char of input.toUpperCase()) {
    const idx = BASE32_ALPHABET.indexOf(char)
    if (idx === -1) return null
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return bytes.map((b) => b.toString(16).padStart(2, '0')).join('')
}

export function extractInfoHashFromMagnet(magnetUri: string): string | null {
  const hex = /urn:btih:([0-9a-fA-F]{40})/i.exec(magnetUri || '')
  if (hex) return hex[1].toLowerCase()
  const base32 = /urn:btih:([A-Za-z2-7]{32})(?![A-Za-z0-9])/i.exec(magnetUri || '')
  if (base32) {
    const decoded = base32ToHex(base32[1])
    if (decoded && decoded.length === 40) return decoded
  }
  return null
}

function decodeBencode(buf: Buffer, pos: number): { value: BencodeValue; end: number } {
  const c = buf[pos]
  if (c === 0x69) {
    const end = buf.indexOf(0x65, pos);
    if (end === -1) throw new Error('unterminated integer')
    return { value: Number(buf.slice(pos + 1, end).toString('ascii')), end: end + 1 }
  }
  if (c === 0x6c) {
    const list: BencodeValue[] = []
    let p = pos + 1
    while (buf[p] !== 0x65) {
      const item = decodeBencode(buf, p)
      list.push(item.value)
      p = item.end
    }
    return { value: list, end: p + 1 }
  }
  if (c === 0x64) {
    const dict: { [key: string]: BencodeValue } = {}
    let p = pos + 1
    while (buf[p] !== 0x65) {
      const keyRes = decodeBencode(buf, p)
      const key = (keyRes.value as Buffer).toString('utf-8')
      const valueRes = decodeBencode(buf, keyRes.end)
      dict[key] = valueRes.value
      p = valueRes.end
    }
    return { value: dict, end: p + 1 }
  }
  const colon = buf.indexOf(0x3a, pos);
  if (colon === -1) throw new Error('unterminated string length')
  const len = Number(buf.slice(pos, colon).toString('ascii'))
  if (!Number.isFinite(len) || len < 0) throw new Error('invalid string length')
  const start = colon + 1
  return { value: buf.slice(start, start + len), end: start + len }
}

type BencodeValue = Buffer | number | BencodeValue[] | { [key: string]: BencodeValue }

interface TorrentMeta {
  infoHash: string
  name: string | null
  announceUrls: string[]
  magnetUri: string
}

function buildMagnetUri(meta: { infoHash: string; name: string | null; announceUrls: string[] }): string {
  let uri = `magnet:?xt=urn:btih:${meta.infoHash}`
  if (meta.name) uri += `&dn=${encodeURIComponent(meta.name)}`
  for (const tracker of meta.announceUrls.slice(0, 20)) {
    uri += `&tr=${encodeURIComponent(tracker)}`
  }
  return uri
}

export function extractTorrentMeta(buf: Buffer): TorrentMeta | null {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 8 || buf[0] !== 0x64) return null
    let p = 1
    let infoStart = -1
    let infoEnd = -1
    let infoDict: { [key: string]: BencodeValue } | null = null
    const announceUrls: string[] = []
    while (p < buf.length && buf[p] !== 0x65) {
      const keyRes = decodeBencode(buf, p)
      const key = (keyRes.value as Buffer).toString('utf-8')
      const vStart = keyRes.end
      if (key === 'info') {
        const valueRes = decodeBencode(buf, vStart)
        infoStart = vStart
        infoEnd = valueRes.end
        infoDict = valueRes.value as { [key: string]: BencodeValue }
        p = infoEnd
      } else if (key === 'announce') {
        const valueRes = decodeBencode(buf, vStart)
        if (Buffer.isBuffer(valueRes.value)) announceUrls.push(valueRes.value.toString('utf-8'))
        p = valueRes.end
      } else if (key === 'announce-list') {
        const valueRes = decodeBencode(buf, vStart)
        if (Array.isArray(valueRes.value)) {
          for (const tier of valueRes.value) {
            if (!Array.isArray(tier)) continue
            for (const url of tier) {
              if (Buffer.isBuffer(url)) announceUrls.push(url.toString('utf-8'))
            }
          }
        }
        p = valueRes.end
      } else {
        p = decodeBencode(buf, vStart).end
      }
    }
    if (infoStart < 0 || infoEnd <= infoStart) return null
    const infoHash = crypto
      .createHash('sha1')
      .update(buf.subarray(infoStart, infoEnd))
      .digest('hex')
    const nameBuf = infoDict && Buffer.isBuffer(infoDict['name']) ? (infoDict['name'] as Buffer) : null
    const meta: TorrentMeta = {
      infoHash,
      name: nameBuf ? nameBuf.toString('utf-8') : null,
      announceUrls: [...new Set(announceUrls)].filter((u) => /^https?:\/\//i.test(u) || /^udp:\/\//i.test(u) || /^ws(s)?:\/\//i.test(u)),
      magnetUri: '',
    }
    meta.magnetUri = buildMagnetUri(meta)
    return meta
  } catch {
    return null
  }
}

import crypto from 'crypto'

const FALLBACK_TRACKERS = [
  // High-availability public UDP trackers
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.tracker.cl:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://tracker.dler.org:6969/announce',
  'udp://p4p.arenabg.com:1337/announce',
  'udp://tracker.openbittorrent.com:6969/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://explodie.org:6969/announce',
  'udp://tracker.moeking.me:6969/announce',
  'udp://tracker.bitsearch.to:1337/announce',
  'udp://tracker.filemail.com:6969/announce',
  'udp://tracker.open-internet.nl:6969/announce',
  // HTTP/HTTPS fallbacks (vital when UDP is blocked by ISP/firewall/VPN)
  'http://tracker.opentrackr.org:1337/announce',
  'http://tracker.dler.org:6969/announce',
  'http://open.tracker.cl:1337/announce',
  'http://tracker.files.fm:6969/announce',
  'http://tracker.gbitt.info:80/announce',
  // WebTorrent WebSocket swarms
  'wss://tracker.openwebtorrent.com',
  'wss://tracker.btorrent.xyz',
]

export function ensureMagnetTrackers(magnetUri: string): string {
  if (!magnetUri || !magnetUri.startsWith('magnet:')) return magnetUri

  // Extract all existing trackers in the magnet URI to prevent duplicates
  const normTracker = (t: string) => t.toLowerCase().replace(/\/+$/, '')
  const existingTrackers = new Set<string>()
  const trMatches = magnetUri.matchAll(/[?&]tr=([^&]+)/gi)
  for (const m of trMatches) {
    try {
      existingTrackers.add(normTracker(decodeURIComponent(m[1])))
    } catch {
      existingTrackers.add(normTracker(m[1]))
    }
  }

  const toAdd: string[] = []
  for (const tracker of FALLBACK_TRACKERS) {
    if (!existingTrackers.has(normTracker(tracker))) {
      toAdd.push(`tr=${encodeURIComponent(tracker)}`)
    }
  }

  if (toAdd.length === 0) return magnetUri
  const delimiter = magnetUri.includes('?') ? '&' : '?'
  return `${magnetUri}${delimiter}${toAdd.join('&')}`
}

type FetchLike = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal }
) => Promise<{ ok: boolean; status: number; arrayBuffer: () => Promise<ArrayBuffer> }>

/**
 * electron.net.fetch honors the system proxy; plain node fetch does not and
 * cannot reach most indexers on proxied machines. Only the electron
 * implementation is cached — caching globalThis.fetch would freeze test mocks
 * that reassign it between cases (documented trap).
 */
let electronNetFetch: FetchLike | undefined
async function resolveFetch(): Promise<FetchLike> {
  if (electronNetFetch !== undefined) return electronNetFetch
  try {
    const electron = (await import('electron')) as unknown as {
      net?: { fetch?: FetchLike }
    }
    if (electron && electron.net && typeof electron.net.fetch === 'function') {
      electronNetFetch = electron.net.fetch.bind(electron.net)
      return electronNetFetch
    }
  } catch {}
  // Plain node (tests): read globalThis.fetch at call time.
  return ((url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) =>
    globalThis.fetch(url, init as RequestInit)) as FetchLike
}

function persistFilePath(): string {
  return path.join(deps!.persistDir, DOWNLOADS_FILE)
}

interface PersistedDownload {
  infoHash: string
  magnetUri: string
  title: string
  releaseTitle?: string
  anilistId: number | null
  targetFolder: string
  /** New jobs persist the actual anime folder; targetFolder remains legacy base path. */
  animeFolder?: string
  episode: number | null
  episodes?: number[]
  season?: number | null
  mediaFormat?: string | null
  mediaAliases?: string[]
  franchiseSeasons?: Array<{ season: number; titles: string[] }>
  /** Episode count of the requested title — distinguishes a single-episode
   *  OVA (engine picks ONE file) from a multi-episode OVA series (Hellsing
   *  Ultimate, Railgun OVAs — the whole series is the download). */
  episodeCount?: number | null
  addedAt: number
  reportedSeeders?: number | null
  providerName?: string
}

interface PersistedDownloadsFile {
  version: 1
  savedAt: number
  jobs: PersistedDownload[]
}

function mbpsToBytesLimit(mbps: number | undefined): number {
  if (typeof mbps === 'number' && Number.isFinite(mbps) && mbps > 0) {
    return Math.max(1024, Math.round(mbps * 1024 * 1024))
  }
  return -1
}

function writePersistFileNow(): void {
  if (!deps) return
  try {
    fs.mkdirSync(deps.persistDir, { recursive: true })
    const jobsList: PersistedDownload[] = []
    for (const [, job] of jobs) {
      if (job.magnetUri && job.status !== 'completed' && job.status !== 'seeding' && job.completedAt == null) {
        jobsList.push({
          infoHash: job.infoHash,
          magnetUri: job.magnetUri,
          title: job.title,
          releaseTitle: job.releaseTitle,
          anilistId: job.anilistId,
          targetFolder: path.dirname(job.animeFolder),
          animeFolder: job.animeFolder,
          episode: job.episode,
          episodes: job.requestedEpisodes ?? undefined,
          season: job.requestedSeason ?? null,
          mediaFormat: job.requestedFormat ?? null,
          mediaAliases: job.requestedAliases,
          episodeCount: job.requestedEpisodeCount ?? null,
          franchiseSeasons: job.franchiseSeasons,
          addedAt: job.addedAt,
          reportedSeeders: job.reportedSeeders ?? null,
          providerName: job.providerName,
        })
      }
    }
    const payload: PersistedDownloadsFile = {
      version: 1,
      savedAt: Date.now(),
      jobs: jobsList,
    }
    const tmp = persistFilePath() + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf-8')
    fs.renameSync(tmp, persistFilePath())
  } catch (err) {
    warn('failed to persist downloads.json:', errMsg(err))
  }
}

export async function initTorrentEngine(incoming: {
  getSettings: () => AppSettings
  onState: (state: any) => void
  onFilesExposed?: (job: TorrentJob, newlyExposedFiles: string[]) => void
  onJobCompleted?: (job: TorrentJob) => void
  persistDir: string
  appVersion?: string
  createClient?: () => TorrentClientLike
  deferAutoStartMs?: number
}): Promise<void> {
  if (!incoming || typeof incoming.getSettings !== 'function' || typeof incoming.onState !== 'function') {
    throw new Error('initTorrentEngine: getSettings and onState deps are required')
  }
  deps = incoming
  const s = incoming.getSettings()
  if (!client && s.enableP2P === true && s.p2pConsentAcceptedAt) {
    const delay = Math.max(0, Number(incoming.deferAutoStartMs) || 0)
    if (delay > 0) {
      log(`auto-start deferred by ${delay}ms`)
      autoStartTimer = setTimeout(() => {
        autoStartTimer = null
        const cur = deps?.getSettings()
        if (!client && cur?.enableP2P === true && cur.p2pConsentAcceptedAt) {
          void engineSetEnabled(true).catch((err) => warn('auto-start failed:', errMsg(err)))
        }
      }, delay)
      autoStartTimer.unref?.()
      return
    }
    log('auto-starting: P2P enabled and consent accepted')
    await engineSetEnabled(true).catch((err) => warn('auto-start failed:', errMsg(err)))
  }
}

let autoStartTimer: ReturnType<typeof setTimeout> | null = null

export async function engineSetEnabled(wantEnabled: boolean): Promise<{ success: boolean; error?: string }> {
  if (!deps) return { success: false, error: 'Torrent engine is not initialized' }
  if (autoStartTimer) { clearTimeout(autoStartTimer); autoStartTimer = null }
  const s = deps.getSettings()
  if (wantEnabled) {
    if (s.enableP2P !== true || !s.p2pConsentAcceptedAt) {
      return { success: false, error: 'P2P cannot start: enableP2P is off or the P2P consent has not been accepted in settings' }
    }
    if (!client) {
      if (deps.createClient) {
        client = deps.createClient()
      } else {
        // @ts-ignore -- untyped ESM-only dependency, loaded lazily on purpose
        const { default: Client } = await import('webtorrent')
        client = new Client({
          maxConns: 100,
          downloadLimit: mbpsToBytesLimit(s.downloadSpeedLimitMBps),
          uploadLimit: mbpsToBytesLimit(s.uploadSpeedLimitMBps),
          dht: {
            bootstrap: [
              'router.bittorrent.com:6881',
              'router.utorrent.com:6881',
              'dht.transmissionbt.com:6881',
              'dht.libtorrent.org:25401',
              'dht.aelitis.com:6881',
            ],
          },
          tracker: {
            announce: FALLBACK_TRACKERS,
          },
        }) as unknown as TorrentClientLike
      }
      attachClientHandlers(client)
      try {
        client.throttleDownload?.(mbpsToBytesLimit(s.downloadSpeedLimitMBps))
        client.throttleUpload?.(mbpsToBytesLimit(s.uploadSpeedLimitMBps))
      } catch {}
    }
    enabled = true
    resumePersistedJobs()
    runScheduler()
    emitState()
    return { success: true }
  }
  writePersistFileNow()
  if (client) {
    client.destroy(() => {})
    client = null
  }
  enabled = false
  jobs.clear()
  log('engine disabled')
  emitState()
  return { success: true }
}

export function engineApplyLimits(): void {
  if (!deps) return
  const s = deps.getSettings()
  const dlRate = mbpsToBytesLimit(s.downloadSpeedLimitMBps)
  const ulRate = mbpsToBytesLimit(s.uploadSpeedLimitMBps)
  if (client) {
    try {
      client.throttleDownload?.(dlRate)
      client.throttleUpload?.(ulRate)
    } catch (err) {
      warn('failed to update torrent bandwidth throttle:', errMsg(err))
    }
  }
  const seedMinutes = Math.max(0, typeof s.seedMinutesAfterComplete === 'number' ? s.seedMinutesAfterComplete : 0)
  for (const [, job] of [...jobs]) {
    if (job.status !== 'seeding') continue
    if (seedMinutes <= 0) {
      const torrent = job.torrent
      job.torrent = null
      jobs.delete(job.infoHash)
      if (torrent && !(torrent as any).destroyed) {
        try { torrent.destroy(undefined, () => cleanupStage(job)) } catch { cleanupStage(job) }
      } else {
        cleanupStage(job)
      }
    } else {
      job.seedingDeadline = (job.completedAt || Date.now()) + seedMinutes * 60_000
    }
  }
  writePersistFileNow()
  runScheduler()
  emitState()
}

function getSettings(): AppSettings {
  return deps!.getSettings()
}

function isEngineAllowed(s: AppSettings): boolean {
  return s.enableP2P === true && !!s.p2pConsentAcceptedAt && enabled
}

function emitState(): void {
  if (!deps) return
  try {
    deps.onState(engineGetState())
  } catch (err) {
    warn('onState callback failed:', errMsg(err))
  }
}

export function engineGetState(): { enabled: boolean; consentAccepted: boolean; jobs: TorrentJob[]; limits: { maxConcurrent: number; seedMinutes: number } } {
  const s = getSettings()
  return {
    enabled,
    consentAccepted: !!s.p2pConsentAcceptedAt,
    jobs: [...jobs.values()].map(toTorrentJob),
    limits: {
      maxConcurrent: typeof s.maxConcurrentDownloads === 'number' ? Math.max(1, Math.floor(s.maxConcurrentDownloads)) : 2,
      seedMinutes: typeof s.seedMinutesAfterComplete === 'number' ? Math.max(0, s.seedMinutesAfterComplete) : 0,
    },
  }
}

export function engineGetJobDiagnostics(infoHash: string): string {
  const key = normHash(infoHash)
  const job = jobs.get(key)
  const cached = recentDiagnostics.get(key)
  const now = new Date().toISOString()
  if (!job) {
    if (cached) return cached
    return `================================================================================\nKAIKO TORRENT DIAGNOSTICS\n================================================================================\nTime: ${now}\nNotice: Torrent "${infoHash}" is not active in memory (cancelled or already cleared).\n`
  }

  const t = job.torrent || job.connectingTorrent || null
  const lines: string[] = []
  lines.push('================================================================================')
  lines.push('KAIKO TORRENT FULL DIAGNOSTIC REPORT')
  lines.push('================================================================================')
  lines.push(`Generated: ${now}`)
  lines.push(`App Version: ${deps?.appVersion || 'unknown'} (Platform: ${process.platform}, Arch: ${process.arch}, Node: ${process.version})`)
  lines.push('')
  lines.push('--- [1] JOB OVERVIEW ---')
  lines.push(`Title: ${job.title}`)
  lines.push(`Release: ${job.releaseTitle || 'N/A'}`)
  lines.push(`InfoHash: ${job.infoHash}`)
  lines.push(`Status: ${job.status}`)
  lines.push(`Added At: ${new Date(job.addedAt).toISOString()}`)
  lines.push(`Anime Folder: ${job.animeFolder}`)
  lines.push(`Staging Directory: ${job.downloadDir}`)
  lines.push(`Magnet URI: ${job.magnetUri}`)
  lines.push(`Reported Seeders at Search: ${job.reportedSeeders ?? 'N/A'} (Provider: ${job.providerName || 'N/A'})`)
  lines.push(`Requested Episode: ${job.requestedEpisode ?? 'All / Season'}`)
  if (job.requestedEpisodes) lines.push(`Requested Episodes: [${job.requestedEpisodes.join(', ')}]`)
  if (job.requestedSeason != null) lines.push(`Requested Season: ${job.requestedSeason}`)
  lines.push(`Error: ${job.error || 'None'}`)
  lines.push(`Last Warning: ${job.lastWarning || 'None'}`)
  lines.push('')
  lines.push('--- [2] LIVE SWARM & TRANSFER METRICS ---')
  const progressPct = job.selectedProgress != null ? (job.selectedProgress * 100).toFixed(1) + '%' : (t?.progress ? (t.progress * 100).toFixed(1) + '%' : '0%')
  lines.push(`Progress: ${progressPct}`)
  lines.push(`Downloaded Bytes: ${t?.downloaded || 0} / ${job.selectedTotalBytes || t?.length || 0}`)
  lines.push(`Download Speed: ${((t?.downloadSpeed || 0) / (1024 * 1024)).toFixed(2)} MB/s`)
  lines.push(`Upload Speed: ${((t?.uploadSpeed || 0) / (1024 * 1024)).toFixed(2)} MB/s`)
  lines.push(`Connected Live Peers (numPeers): ${t?.numPeers ?? 0}`)
  lines.push(`Missing Pieces: ${job.missingPieces ?? 'N/A'}`)
  lines.push(`Available Missing Pieces: ${job.availableMissingPieces ?? 'N/A'}`)
  lines.push(`Stall Recovery Count: ${job.stallRecoveryCount || 0}`)
  lines.push('')
  lines.push('--- [3] SELECTED FILES ---')
  if (job.selectedFiles && job.selectedFiles.length > 0) {
    for (const f of job.selectedFiles) {
      lines.push(`* ${f.name} (length: ${f.length || 0} B, done: ${Boolean(f.done)}, progress: ${f.progress || 0})`)
    }
  } else {
    lines.push('(None selected yet / metadata loading)')
  }
  lines.push('')
  lines.push('--- [4] ACTIVE WIRES (CONNECTED PEERS) ---')
  const wires = (t as any)?.wires
  if (Array.isArray(wires) && wires.length > 0) {
    wires.forEach((w: any, idx: number) => {
      const addr = w.remoteAddress ? `${w.remoteAddress}:${w.remotePort || ''}` : 'unknown'
      const clientStr = w.peerExtendedHandshake?.v || w.type || 'unknown'
      const hasMeta = Boolean(w.peerExtendedHandshake?.m?.ut_metadata)
      const metaSize = w.peerExtendedHandshake?.metadata_size || 'N/A'
      const downRate = ((w.downloadSpeed?.() || 0) / 1024).toFixed(1)
      const upRate = ((w.uploadSpeed?.() || 0) / 1024).toFixed(1)
      const connectedSec = w._connectedAt ? Math.floor((Date.now() - w._connectedAt) / 1000) : 0
      lines.push(`[Wire #${idx + 1}] ${addr} | Client: ${clientStr} | Age: ${connectedSec}s | ↓${downRate}KB/s ↑${upRate}KB/s | ut_metadata: ${hasMeta} (size: ${metaSize}) | Pieces: ${w._lastMetadataPieces || 0}`)
    })
  } else {
    lines.push('(No active peer wires connected currently)')
  }
  lines.push('')
  lines.push('--- [5] TRACKERS & DHT ---')
  const discovery = (t as any)?.discovery
  const trackers = discovery?.tracker?.trackers
  if (Array.isArray(trackers) && trackers.length > 0) {
    for (const tr of trackers) {
      lines.push(`- ${tr.announceUrl || tr.url || tr} (state: ${tr.state || 'N/A'}, peers: ${tr.peers || 0})`)
    }
  } else {
    lines.push(`Configured fallback trackers: ${FALLBACK_TRACKERS.length}`)
  }
  const dht = (t as any)?.discovery?.dht || (client as any)?.dht
  const dhtNodes = typeof dht?.nodes?.count === 'function'
    ? dht.nodes.count()
    : (Array.isArray(dht?.nodes) ? dht.nodes.length : (typeof dht?.nodes?.toArray === 'function' ? dht.nodes.toArray().length : 0))
  lines.push(`DHT Listening: ${Boolean(dht?.listening)}, DHT Nodes: ${dhtNodes}`)
  lines.push('')
  lines.push('--- [6] CHRONOLOGICAL EVENT HISTORY ---')
  if (job.eventLogs && job.eventLogs.length > 0) {
    for (const logItem of job.eventLogs) {
      lines.push(`[${logItem.time}] [${(logItem.level || 'info').toUpperCase()}] ${logItem.msg}`)
    }
  } else {
    lines.push('(No event logs recorded for this job)')
  }
  lines.push('================================================================================')
  const report = lines.join('\n')
  recentDiagnostics.set(key, report)
  return report
}

function toTorrentJob(job: InternalJob): TorrentJob {
  const t = job.torrent || job.connectingTorrent || null
  // For selective jobs report progress over the selected files; torrent-level
  // numbers would pin the UI at e.g. 11% once the one episode is complete.
  const selective = job.selectedProgress != null
  const isFinished = job.status === 'completed' || job.status === 'seeding'
  const rawProgress = isFinished
    ? 1
    : selective
      ? (job.selectedProgress as number)
      : t && typeof t.progress === 'number'
        ? t.progress
        : 0
  const progress = isFinished ? 100 : Math.max(0, Math.min(100, rawProgress * 100))
  const totalBytes = selective
    ? job.selectedTotalBytes
    : t && typeof t.length === 'number'
      ? t.length
      : 0
  const rawDownloadedBytes = selective
    ? Math.round(rawProgress * job.selectedTotalBytes)
    : t && typeof t.downloaded === 'number'
      ? t.downloaded
      : 0
  const downloadedBytes = isFinished
    ? Math.max(rawDownloadedBytes, totalBytes)
    : rawDownloadedBytes
  return {
    infoHash: job.infoHash,
    name: (t && typeof t.name === 'string' && t.name) || sanitizePathSegment(job.title),
    title: job.title,
    releaseTitle: job.releaseTitle,
    selectedFiles: job.selectedFiles?.map((file) => file.path || file.name),
    anilistId: job.anilistId ?? null,
    targetFolder: job.targetFolder,
    magnetUri: job.magnetUri,
    status: job.status,
    progress: Math.round(progress * 100) / 100,
    downloadedBytes,
    totalBytes,
    downloadSpeed: t && typeof t.downloadSpeed === 'number' ? t.downloadSpeed : 0,
    uploadSpeed: t && typeof t.uploadSpeed === 'number' ? t.uploadSpeed : 0,
    peers: t && typeof t.numPeers === 'number' ? t.numPeers : 0,
    reportedSeeders: job.reportedSeeders ?? null,
    providerName: job.providerName,
    connectingSeconds: job.status === 'connecting' && job.connectingSince
      ? Math.max(0, Math.floor((Date.now() - job.connectingSince) / 1000))
      : undefined,
    noProgressSeconds: job.status === 'downloading' && job.lastProgressAt
      ? Math.max(0, Math.floor((Date.now() - job.lastProgressAt) / 1000))
      : undefined,
    missingPieces: job.missingPieces,
    availableMissingPieces: job.availableMissingPieces,
    stallRecoveryCount: job.stallRecoveryCount || 0,
    torrentWarning: job.lastWarning,
    episode: job.episode ?? null,
    episodes: job.requestedEpisodes ?? undefined,
    season: job.requestedSeason ?? null,
    error: job.error,
    addedAt: job.addedAt,
    completedAt: job.completedAt ?? null,
    exposedFilesCount: job.exposedFileKeys.size,
    filesProgress: job.filesProgress || [],
  }
}

function attachClientHandlers(c: TorrentClientLike): void {
  startTicker()
  if (typeof c.on !== 'function') return
  c.on('error', (...args: unknown[]) => {
    const err = args[0] as (Error & { infoHash?: string }) | undefined
    warn('client error:', errMsg(err))
    const hash = normHash(err && err.infoHash)
    if (!hash) return
    const job = jobs.get(hash)
    if (!job || job.status === 'error') return
    job.status = 'error'
    job.error = errMsg(err)
    addJobLog(job, `Client-level error: ${errMsg(err)}`, 'error')
    emitState()
    writePersistFileNow()
  })
  c.on('torrent', (...args: unknown[]) => {
    const torrent = args[0] as TorrentLike | undefined
    if (torrent) handleTorrentReady(torrent)
  })
}

/** How long a 'connecting' job may wait for metadata before it is failed with an actionable error. */
const CONNECTING_WATCHDOG_MS = 300_000

/**
 * One module-wide 1s ticker drives per-file progress, the connecting watchdog
 * and the scheduler. attachClientHandlers runs on every client creation, so a
 * naive setInterval there would stack one more loop per enable/disable cycle.
 */
let tickerStarted = false
function startTicker(): void {
  if (tickerStarted) return
  tickerStarted = true
  const timer = setInterval(() => {
    const now = Date.now()
    for (const [, job] of jobs) {
      if (job.status === 'connecting' && job.connectingSince && now - job.connectingSince > CONNECTING_WATCHDOG_MS) {
        const livePeers = job.connectingTorrent?.numPeers ?? 0
        // If there are live peers connected, give extra time up to 10 mins (don't fail prematurely)
        if (livePeers > 0 && now - job.connectingSince < CONNECTING_WATCHDOG_MS * 2) {
          continue
        }
        job.status = 'error'
        const trackerDetail = job.lastWarning ? ` Last network warning: ${job.lastWarning}.` : ''
        const reported = job.reportedSeeders == null ? '' : ` The indexer reported ${job.reportedSeeders} seeders at search time; that count is not live.`
        job.error = `No torrent metadata after ${Math.round((now - job.connectingSince) / 1000)}s. App connected to ${livePeers} peers.${reported}${trackerDetail} Check tracker/DHT access or try another release.`
        warn(`job ${job.infoHash}: `, job.error)
        addJobLog(job, `Watchdog timeout after ${Math.round((now - job.connectingSince) / 1000)}s: ${job.error}`, 'error')
        try { job.connectingTorrent?.destroy(undefined, () => {}) } catch {}
        job.connectingTorrent = null
        emitState()
        continue
      }
      if (job.status === 'connecting') {
        const elapsed = job.connectingSince ? now - job.connectingSince : 0
        const connTorrent = job.connectingTorrent as any

        // Gentle peer discovery: query DHT lookup if 0 peers found after 20s
        const numPeers = connTorrent?.numPeers ?? 0
        if (numPeers === 0 && elapsed > 20_000 && Math.floor(elapsed / 1000) % 30 === 0) {
          try { (client as any)?.dht?.lookup?.(job.infoHash) } catch {}
          addJobLog(job, 'Discovery: queried DHT lookup for peers.')
        }

        // Wire maintenance: gentle idle check after 90s of no activity
        const wires = connTorrent?.wires
        if (Array.isArray(wires)) {
          for (const wire of wires) {
            if (!wire._connectedAt) wire._connectedAt = now
            const wireElapsed = now - wire._connectedAt
            if (wireElapsed >= 90_000 && !wire.ut_metadata?._metadataComplete && (wire.downloaded || 0) === 0) {
              addJobLog(job, `Dropping idle peer ${wire.remoteAddress || 'wire'} after 90s of no activity`, 'warn')
              try { wire.destroy() } catch {}
            }
          }
        }
        emitState()
        continue
      }
      if (job.torrent && job.torrent.files && job.status === 'downloading') {
        updateFilesProgress(job)
        reconcileSelectedDone(job)
        const noProgressSeconds = job.lastProgressAt ? Math.floor((now - job.lastProgressAt) / 1000) : 0
        if ((job.availableMissingPieces || 0) > 0 && now - (job.lastCriticalAt || 0) >= 10_000) {
          const files = job.selectedFiles?.length ? job.selectedFiles : job.torrent.files
          const stats = getSelectedPieceAvailability(job.torrent, files)
          for (const piece of stats?.missingIndices || []) {
            if (job.torrent.wires?.some((wire) => wire.peerPieces?.get(piece))) {
              try { job.torrent.select?.(piece, piece) } catch {}
              try { job.torrent.critical?.(piece, piece) } catch {}
            }
          }
          job.lastCriticalAt = now
        }
        if (noProgressSeconds >= 75 && (job.availableMissingPieces || 0) > 0 && (job.stallRecoveryCount || 0) < 2) {
          restartStalledJob(job)
          continue
        }
        if (isDeadSwarm({
          status: job.status,
          noProgressSeconds,
          stallRecoveryCount: job.stallRecoveryCount,
          availableMissingPieces: job.availableMissingPieces,
          peers: job.torrent?.numPeers ?? 0,
        })) {
          failJob(job, 'The swarm for this release appears dead: no connected peers and no progress even after peer-discovery restarts. Pick a different release (check its seeders in the manual picker).')
          continue
        }
        emitState()
      } else if (job.status === 'seeding') {
        emitState()
      }
    }
    runScheduler()
  }, 1000)
  // Never hold the process open by this timer alone (Electron's lifetime is
  // governed by its windows; plain-node tests would otherwise hang at exit).
  timer.unref?.()
}

/**
 * Heal races around selective completion: a file's 'done' event can fire in
 * the window between attachSelectedCompletion reading file.done and attaching
 * its listener. Recount from the authoritative flags; cheap (files ≤ hundreds).
 */
function reconcileSelectedDone(job: InternalJob): void {
  if (!job.selectedFiles || job.selectedFiles.length === 0) return
  if (!job.torrent) return
  let done = 0
  for (const f of job.selectedFiles) {
    if (f.done) done += 1
  }
  job.selectedDone = done
  if (done >= job.selectedFiles.length) {
    checkSelectedComplete(job, job.torrent)
  } else if (done > 0) {
    exposeReadyFiles(job)
  }
}

function handleTorrentReady(torrent: TorrentLike): void {
  const infoHash = normHash(torrent.infoHash)
  const job = jobs.get(infoHash)
  if (!job) {
    // Already cancelled
    torrent.destroy(undefined, () => {})
    return
  }
  if (job.torrent) return
  // A job the watchdog already gave up on must not silently restart downloading.
  if (job.status === 'error') {
    torrent.destroy(undefined, () => {})
    return
  }
  job.torrent = torrent
  job.connectingTorrent = null
  if (torrent.torrentFile) {
    const cachePath = getCachedTorrentPath(job.infoHash)
    if (cachePath && !fs.existsSync(cachePath)) {
      try {
        const rawBuf = Buffer.isBuffer(torrent.torrentFile)
          ? torrent.torrentFile
          : Buffer.from(torrent.torrentFile as any)
        if (rawBuf.length > 0) {
          fs.writeFileSync(cachePath, rawBuf)
          addJobLog(job, `Cached full .torrent file to disk (${rawBuf.length} bytes)`)
        }
      } catch (err) {
        warn('failed to cache .torrent file:', errMsg(err))
      }
    }
  }
  if (typeof torrent.magnetURI === 'string' && torrent.magnetURI) job.magnetUri = torrent.magnetURI
  addJobLog(job, `Torrent metadata resolved successfully. Files in release: ${torrent.files?.length || 0}`)
  attachTorrentDiagnostics(job, torrent)
  if (job.status === 'paused') {
    // Pause was clicked while the metadata was still loading — honor it now.
    try {
      torrent.pause()
    } catch {}
  } else if (job.status === 'queued' || job.status === 'connecting') {
    job.status = 'downloading'
  }
  // Selective file download: choose episode file or all video files
  if (!job.fileSelectionDone && torrent.files && torrent.files.length > 0) {
    const selected = selectFilesForJob(job, torrent)
    job.fileSelectionDone = true
    if (selected.length === 0) return
    attachSelectedCompletion(job, torrent, selected)
  }
  // Listen for completion (fires only when EVERY file is done — the selected-files
  // path above is the authoritative completion for selective downloads).
  torrent.on('done', () => {
    onTorrentDone(job, torrent)
  })
  if (job.status === 'downloading') {
    emitState()
  }
}

/** Attach listeners as soon as WebTorrent returns its Torrent, before metadata arrives. */
function attachTorrentDiagnostics(job: InternalJob, torrent: TorrentLike): void {
  if (diagnosedTorrents.has(torrent)) return
  diagnosedTorrents.add(torrent)
  torrent.on('error', (err: unknown) => {
    if (jobs.get(job.infoHash) !== job || (job.torrent !== torrent && job.connectingTorrent !== torrent)) return
    const message = errMsg(err)
    warn(`torrent ${job.infoHash} failed:`, message)
    addJobLog(job, `Torrent client error: ${message}`, 'error')
    failJob(job, `Torrent client error: ${message}`)
  })
  torrent.on('warning', (err: unknown) => {
    if (jobs.get(job.infoHash) !== job || (job.torrent !== torrent && job.connectingTorrent !== torrent)) return
    job.lastWarning = errMsg(err)
    warn(`torrent ${job.infoHash} warning:`, job.lastWarning)
    addJobLog(job, `Torrent warning: ${job.lastWarning}`, 'warn')
    emitState()
  })
  if (typeof torrent.on === 'function') {
    torrent.on('wire', (wire: any) => {
      if (wire) {
        wire._connectedAt = Date.now()
        addJobLog(job, `Peer wire connected: ${wire.remoteAddress || 'unknown'}:${wire.remotePort || ''} (${wire.clientName || 'unknown client'})`)
        wire.ut_metadata?.on?.('warning', (wErr: any) => {
          wire._noMetadata = true
          addJobLog(job, `Peer ${wire.remoteAddress || 'wire'} ut_metadata warning: ${errMsg(wErr)}`, 'warn')
        })
        wire.on?.('close', () => {
          addJobLog(job, `Peer wire closed: ${wire.remoteAddress || 'unknown'}`)
        })
      }
    })
  }
}

/**
 * Track completion over the files the user actually wants: webtorrent only
 * emits torrent 'done' when all files are downloaded, so a job with the rest of
 * a batch deselected would otherwise never complete. Files that are already
 * done (resumed data on disk) count immediately.
 */
function attachSelectedCompletion(job: InternalJob, torrent: TorrentLike, selected: TorrentFileLike[]): void {
  if (selected.length === 0) return
  job.selectedFiles = selected
  job.selectedDone = 0
  job.selectedTotalBytes = selected.reduce((sum, f) => sum + (f.length || 0), 0)
  job.lastProgressBytes = selected.reduce((sum, file) => sum + (file.progress || 0) * (file.length || 0), 0)
  job.lastProgressAt = Date.now()
  if (!job.attachedDoneFiles) job.attachedDoneFiles = new WeakSet()
  for (const file of selected) {
    if (file.done) {
      job.selectedDone += 1
    } else if (!job.attachedDoneFiles.has(file)) {
      job.attachedDoneFiles.add(file)
      file.on?.('done', () => {
        if (jobs.get(job.infoHash) !== job || job.torrent !== torrent) return
        reconcileSelectedDone(job)
      })
    }
  }
  if (job.selectedDone > 0 && job.selectedDone < selected.length) {
    exposeReadyFiles(job)
  }
  checkSelectedComplete(job, torrent)
}

function checkSelectedComplete(job: InternalJob, torrent: TorrentLike): void {
  if (!job.selectedFiles || job.selectedFiles.length === 0) return
  if (job.selectedDone < job.selectedFiles.length) return
  if (job.status === 'completed' || job.status === 'seeding') return
  job.selectedProgress = 1
  onTorrentDone(job, torrent)
}

function resumePersistedJobs(): number {
  let entries: PersistedDownload[] = []
  try {
    const raw = fs.readFileSync(persistFilePath(), 'utf-8')
    const parsed = JSON.parse(raw) as PersistedDownloadsFile
    entries = parsed.jobs.filter(
      (e) => e && typeof e.infoHash === 'string' && typeof e.magnetUri === 'string' && e.magnetUri.length > 0
    )
  } catch {
    return 0
  }
  const s = getSettings()
  let added = 0
  for (const entry of entries) {
    const infoHash = normHash(entry.infoHash)
    if (!infoHash || jobs.has(infoHash)) continue
    const base = entry.targetFolder || s.downloadTargetFolder || (Array.isArray(s.libraryFolders) && s.libraryFolders.length > 0 ? s.libraryFolders[0] : undefined)
    if (!base) continue
    const animeFolder = typeof entry.animeFolder === 'string' && entry.animeFolder
      ? entry.animeFolder
      : path.join(base, sanitizePathSegment(entry.title || infoHash))
    const jobObj: InternalJob = {
      infoHash,
      title: typeof entry.title === 'string' ? entry.title : infoHash,
      releaseTitle: typeof entry.releaseTitle === 'string' ? entry.releaseTitle : undefined,
      anilistId: typeof entry.anilistId === 'number' ? entry.anilistId : null,
      episode: typeof entry.episode === 'number' ? entry.episode : null,
      requestedSeason: typeof entry.season === 'number' ? entry.season : null,
      requestedFormat: typeof entry.mediaFormat === 'string' ? entry.mediaFormat : null,
      requestedEpisodeCount: typeof entry.episodeCount === 'number' && entry.episodeCount > 0 ? Math.trunc(entry.episodeCount) : null,
      requestedAliases: Array.isArray(entry.mediaAliases) ? entry.mediaAliases : undefined,
      franchiseSeasons: Array.isArray(entry.franchiseSeasons) ? entry.franchiseSeasons : undefined,
      targetFolder: animeFolder,
      animeFolder,
      downloadDir: path.join(animeFolder, '.anime-center-staging', infoHash),
      magnetUri: entry.magnetUri,
      status: 'queued',
      addedAt: typeof entry.addedAt === 'number' ? entry.addedAt : Date.now(),
      completedAt: null,
      torrent: null,
      seedingDeadline: null,
      queueSeq: seqCounter++,
      requestedEpisode: typeof entry.episode === 'number' ? entry.episode : null,
      requestedEpisodes: Array.isArray(entry.episodes)
        ? [...new Set(entry.episodes.filter((n) => Number.isInteger(n) && n > 0))]
        : typeof entry.episode === 'number' ? [entry.episode] : null,
      fileSelectionDone: false,
      filesProgress: [],
      selectedFiles: null,
      selectedDone: 0,
      selectedProgress: null,
      selectedTotalBytes: 0,
      exposedFileKeys: new Set(),
      reportedSeeders: typeof entry.reportedSeeders === 'number' ? entry.reportedSeeders : null,
      providerName: typeof entry.providerName === 'string' ? entry.providerName : undefined,
    }
    addJobLog(jobObj, 'Restored job from persistent cache')
    jobs.set(infoHash, jobObj)
    added += 1
  }
  if (added > 0) {
    log(`resumed ${added} persisted download(s)`)
    runScheduler()
  }
  return added
}

// ---- Queue scheduling ---------------------------------------------------------

function runScheduler(): void {
  if (!client) return
  const s = getSettings()
  const max = Math.max(1, typeof s.maxConcurrentDownloads === 'number' ? Math.floor(s.maxConcurrentDownloads) : 2)
  let freeSlots = max - [...jobs.values()].filter((j) => j.status === 'connecting' || j.status === 'downloading').length
  if (freeSlots <= 0) return
  const queued = [...jobs.values()]
    .filter((j) => j.status === 'queued')
    .sort((a, b) => a.queueSeq - b.queueSeq)
  for (const job of queued) {
    if (freeSlots <= 0) break
    freeSlots -= 1
    void activateJob(job)
  }
  // Check seeding deadlines
  const now = Date.now()
  for (const [, job] of jobs) {
    if (job.status === 'seeding' && job.seedingDeadline && now >= job.seedingDeadline) {
      if (job.torrent) {
        job.torrent.destroy(undefined, () => cleanupStage(job))
      } else {
        cleanupStage(job)
      }
      jobs.delete(job.infoHash)
      writePersistFileNow()
      emitState()
    }
  }
}

async function activateJob(job: InternalJob): Promise<void> {
  const s = getSettings()
  if (!isEngineAllowed(s)) return
  setJobStatus(job, 'connecting')
  addJobLog(job, `Activating download job. Target stage: ${job.downloadDir}`)
  const c = await getClient()
  if (jobs.get(job.infoHash) !== job) return
  if (!c) {
    job.status = 'queued'
    addJobLog(job, 'Client unavailable, job re-queued', 'warn')
    return
  }
  try {
    fs.mkdirSync(job.downloadDir, { recursive: true })
    fs.mkdirSync(job.animeFolder, { recursive: true })
  } catch (err) {
    warn('could not create download dir:', errMsg(err))
  }
  const payload = ensureMagnetTrackers(job.magnetUri)
  let torrentInput: string | Buffer = payload
  const cachedPath = getCachedTorrentPath(job.infoHash)
  if (cachedPath && fs.existsSync(cachedPath)) {
    try {
      const buf = fs.readFileSync(cachedPath)
      if (buf && buf.length > 0) {
        torrentInput = buf
        addJobLog(job, `Loaded full .torrent metadata from disk cache (${buf.length} bytes)`)
      }
    } catch (err) {
      warn(`Failed to read cached .torrent for ${job.infoHash}:`, errMsg(err))
    }
  }
  job.connectingSince = Date.now()
  try {
    const opts: Record<string, unknown> = {
      path: job.downloadDir,
      announce: FALLBACK_TRACKERS,
    }
    // Destroy any stale matching torrent before adding. destroy() removes it
    // from the WebTorrent client itself; do not also call async client.remove().
    destroyClientTorrents(c, job.infoHash)

    const connectingTorrent = c.add(torrentInput, opts, undefined) as TorrentLike | undefined
    if (connectingTorrent && typeof connectingTorrent.on === 'function') {
      job.connectingTorrent = connectingTorrent
      attachTorrentDiagnostics(job, connectingTorrent)
    }
  } catch (err) {
    job.status = 'error'
    job.error = errMsg(err) || 'failed to add torrent to client'
    emitState()
    writePersistFileNow()
  }
}

function getClient(): TorrentClientLike | null {
  return client
}

function updateFilesProgress(job: InternalJob): void {
  const t = job.torrent
  if (!t || !t.files) return
  // Once selection is complete, the UI only needs progress for files that
  // belong to this job. Whole-series torrents can contain hundreds of other
  // episodes and extras; serializing all of them every second needlessly
  // blocks the main process and causes renderer updates.
  const progressFiles = job.fileSelectionDone ? (job.selectedFiles || []) : t.files
  job.filesProgress = progressFiles
    .filter((f) => f.length && f.length > 0)
    .map((f) => ({
      // Keep the torrent-relative path so UI consumers can disambiguate
      // same-numbered episodes in nested season folders.
      name: f.path || f.name,
      progress: typeof f.progress === 'number' ? Math.round(f.progress * 10000) / 100 : 0,
      length: f.length || 0,
    }))
  // Torrent-level progress counts every piece of the whole batch; for a
  // selective job the honest number is the weighted progress of the selected files.
  if (job.selectedFiles && job.selectedFiles.length > 0) {
    let done = 0
    let total = 0
    for (const f of job.selectedFiles) {
      const len = f.length || 0
      total += len
      done += (typeof f.progress === 'number' ? f.progress : 0) * len
    }
    job.selectedProgress = total > 0 ? done / total : 0
  }
  const pieceStats = getSelectedPieceAvailability(t, job.selectedFiles?.length ? job.selectedFiles : t.files)
  job.missingPieces = pieceStats?.missing ?? undefined
  job.availableMissingPieces = pieceStats?.available ?? undefined
  const observedBytes = job.selectedFiles?.length
    ? (job.selectedProgress || 0) * job.selectedTotalBytes
    : (typeof t.downloaded === 'number' ? t.downloaded : 0)
  if (job.lastProgressBytes == null || observedBytes > job.lastProgressBytes + 16 * 1024) {
    job.lastProgressBytes = observedBytes
    job.lastProgressAt = Date.now()
    job.lastWarning = undefined
    job.stallRecoveryCount = 0
  } else if (!job.lastProgressAt) {
    job.lastProgressAt = Date.now()
  }
}

/** Count missing selected pieces and how many are advertised by connected peers. */
function getSelectedPieceAvailability(
  torrent: TorrentLike,
  files: TorrentFileLike[]
): { missing: number; available: number; missingIndices: number[] } | null {
  if (!torrent.bitfield || !Array.isArray(torrent.wires)) return null
  const missingPieces = new Set<number>()
  for (const file of files) {
    if (!Number.isInteger(file._startPiece) || !Number.isInteger(file._endPiece)) return null
    for (let piece = file._startPiece!; piece <= file._endPiece!; piece += 1) {
      if (!torrent.bitfield.get(piece)) missingPieces.add(piece)
    }
  }
  let available = 0
  for (const piece of missingPieces) {
    if (torrent.wires.some((wire) => wire.peerPieces?.get(piece))) available += 1
  }
  return { missing: missingPieces.size, available, missingIndices: [...missingPieces] }
}

/** Dead-swarm detector: the job is still 'downloading' well after BOTH stall
 *  recovery attempts, with zero connected peers and zero available pieces —
 *  the seeders the indexer reported never materialized. Pure so tests can
 *  exercise it without waiting on the monitor timer. */
export function isDeadSwarm(
  state: { status: string; noProgressSeconds: number; stallRecoveryCount?: number; availableMissingPieces?: number; peers: number },
  thresholdSeconds = 75
): boolean {
  return state.status === 'downloading'
    && state.noProgressSeconds >= thresholdSeconds
    && (state.stallRecoveryCount ?? 0) >= 2
    && (state.availableMissingPieces ?? 0) === 0
    && state.peers === 0
}

/** Restart peer discovery after a long stall without deleting the partial chunk store. */
function restartStalledJob(job: InternalJob): void {
  const torrent = job.torrent
  if (!torrent || job.status !== 'downloading') return
  job.stallRecoveryCount = (job.stallRecoveryCount || 0) + 1
  job.status = 'connecting'
  job.connectingSince = Date.now()
  job.torrent = null
  job.recoveryInProgress = true
  job.lastWarning = undefined
  addJobLog(job, `Stall detected: no progress for 75s. Restarting peer discovery (attempt ${job.stallRecoveryCount}/2).`, 'warn')
  emitState()

  let finished = false
  const finish = () => {
    if (finished) return
    finished = true
    if (jobs.get(job.infoHash) !== job) return
    const paused = job.status === 'paused'
    job.recoveryInProgress = false
    job.fileSelectionDone = false
    job.selectedFiles = null
    job.selectedDone = 0
    job.selectedProgress = null
    job.selectedTotalBytes = 0
    job.lastProgressBytes = undefined
    job.lastProgressAt = undefined
    job.missingPieces = undefined
    job.availableMissingPieces = undefined
    job.lastCriticalAt = undefined
    job.connectingSince = undefined
    job.status = paused ? 'paused' : 'queued'
    emitState()
    if (!paused) runScheduler()
  }

  try {
    torrent.destroy(undefined, () => {
      finish()
    })
  } catch {
    if (jobs.get(job.infoHash) === job) failJob(job, 'Could not safely reopen this torrent store after a stall. Cancel and re-add the release to retry.')
  }
}

const VIDEO_FILE_EXTENSIONS = ['.mkv', '.mp4', '.avi', '.mov', '.m4v', '.ts', '.webm']

function isVideoFile(name: string): boolean {
  const lower = name.toLowerCase()
  return VIDEO_FILE_EXTENSIONS.some((ext) => lower.endsWith(ext))
}

function getFileEpisodeNumbers(filePath: string): number[] {
  const normalized = filePath.replace(/\\/g, '/')
  const baseName = path.posix.basename(normalized)
  for (const candidate of [baseName, normalized]) {
    try {
      const parsed = parseReleaseCore(candidate)
      if (parsed.releaseType === 'NCOP' || parsed.releaseType === 'NCED') continue
      const numbers = new Set(parsed.episodeNumbers || [])
      if (typeof parsed.episodeNumber === 'number' && typeof parsed.episodeEnd === 'number' && parsed.episodeEnd >= parsed.episodeNumber && parsed.episodeEnd - parsed.episodeNumber <= 200) {
        for (let number = parsed.episodeNumber; number <= parsed.episodeEnd; number += 1) numbers.add(number)
      }
      if (numbers.size > 0) return [...numbers]
    } catch {}
  }
  const stem = path.posix.parse(baseName).name.trim()
  const numericName = /^(?:ep(?:isode)?[ ._-]*)?0*(\d{1,3})(?:[ ._-].*)?$/i.exec(stem)
  if (!numericName) return []
  const episode = Number(numericName[1])
  return episode > 0 && episode < 200 ? [episode] : []
}

function isNonEpisodeVideo(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/')
  const parsed = parseReleaseCore(path.posix.basename(normalized))
  if (parsed.releaseType === 'NCOP' || parsed.releaseType === 'NCED') return true
  return /(?:^|[\\/ ._()[\]-])(?:creditless|ncop|nced|opening|ending|trailer|preview|teaser|promo|pv|cm)(?:$|[\\/ ._()[\]-])/i.test(normalized)
}

/** Movie/OVA/special/creditless files inside a legitimate season pack — their
 *  embedded numbers ("M13", "NCOP 01", "Movie 01") must never satisfy a
 *  regular episode request. */
function isSpecialOrExtraVideo(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/')
  const segments = normalized.split('/')
  const name = segments[segments.length - 1] || ''
  // The torrent's top-level directory is often its release title, which may
  // mention movies/OVAs even when the contained file is a regular episode.
  const childDirs = segments.slice(1, -1)
  const specialsDirRe = /^(?:movies?|extras?|specials?|ovas?|oads?|menus?|creditless)$/i
  const specialsNameRe = /(?:^|[\\/ ._()[\]-])(?:m\d{1,3}|movies?|ovas?|oads?|ncop|nced|creditless|sp\d{1,3}|specials?|pv|menu|preview|trailer)(?:$|[\\/ ._()[\]-])/i;
  return childDirs.some((part) => specialsDirRe.test(part.trim())) || specialsNameRe.test(name);
}

/** Distinctive title tokens (≥4 chars, release-kind words removed) shared by
 *  the OVA file matcher and its multi-candidate tie-break. */
function ovaTitleTokens(title: string, aliases: string[] = []): string[] {
  const tokens = [title, ...aliases].flatMap((value) => value.toLowerCase().match(/[a-z0-9]{4,}/g) || [])
  const ignored = new Set(['season', 'episode', 'special', 'movie', 'complete', 'series'])
  return tokens.filter((token) => !ignored.has(token))
}

/** True when a file (or one of its parent folders) explicitly labels itself
 *  OVA/OAD — singular or plural ("OVAs" folders are common).
 *  NOTE: the boundary class escapes the closing bracket (`\]-`) — an unescaped
 *  `]` would close the class early and turn the trailing `-]` into literals,
 *  which silently killed every " ova " basename match. */
export function hasOvaMarker(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').toLowerCase()
  const segments = normalized.split('/')
  const basename = segments[segments.length - 1] || ''
  const ovaMarker = /(?:^|[\s._()[\]-])(?:ova|oad)s?(?:$|[\s._()[\]-])/i
  return ovaMarker.test(basename) || segments.slice(1, -1).some((part) => /^(?:ova|oad)s?$/i.test(part.trim()))
}

/** Find only the requested OVA within a mixed season/bonus torrent. If the
 * filename does not label OVA/OAD, require a distinctive title token. */
export function isRequestedOvaFile(filePath: string, title: string, aliases: string[] = []): boolean {
  if (hasOvaMarker(filePath)) return true
  const normalized = filePath.replace(/\\/g, '/').toLowerCase()
  const basename = normalized.split('/')[normalized.split('/').length - 1] || ''
  return ovaTitleTokens(title, aliases).some((token) => basename.includes(token))
}

const ROMAN_VALUES: Record<string, number> = {
  i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10,
  xi: 11, xii: 12, xiii: 13, xiv: 14, xv: 15,
}

/** Episode number carried by an OVA-series file name: decimal ("DxD OVA 01"),
 *  or a roman-numeral token ("HELLSING OVA III" → 3). Returns null when the
 *  name carries no episode marker — the file still belongs to the series, it
 *  just cannot be narrowed by number. */
function ovaFileEpisodeNumber(filePath: string): number | null {
  const stem = filePath.replace(/\\/g, '/').split('/').pop() || ''
  const base = stem.replace(/\.[a-z0-9]{2,4}$/i, '')
  const decimal = /(?:^|[ ._()[\]-])0*(\d{1,3})(?:\s*[([].*)?$/.exec(base)
  if (decimal) return Number(decimal[1])
  const roman = /(?:^|[ ._()[\]-])([ivx]{1,6})(?:\s*[([].*)?$/i.exec(base)
  if (roman) return ROMAN_VALUES[roman[1].toLowerCase()] ?? null
  return null
}

function getSeasonNumberFromLabel(label: string): number | null {
  const parsed = parseReleaseCore(path.posix.basename(label.replace(/\\/g, '/')))
  if (parsed.season != null) return parsed.season
  const seasonWord = /\bseason[ ._-]*0*(\d{1,2})\b/i.exec(label)
  if (seasonWord) return Number(seasonWord[1])
  const ordinalSeason = /\b(\d{1,2})(?:st|nd|rd|th)\s+season\b/i.exec(label)
  if (ordinalSeason) return Number(ordinalSeason[1])
  const shortSeason = /(?:^|[ ._-])s0*(\d{1,2})(?=$|[ ._\-[\]()])/i.exec(label)
  return shortSeason ? Number(shortSeason[1]) : null
}

function getFranchiseSeasonFromText(value: string, franchiseSeasons?: Array<{ season: number; titles: string[] }>): number | null {
  if (!Array.isArray(franchiseSeasons) || franchiseSeasons.length < 2) return null
  const text = value.toLowerCase().replace(/\\/g, '/')
  const matches = franchiseSeasons.flatMap((entry) => (Array.isArray(entry.titles) ? entry.titles : [])
    .filter((title) => typeof title === 'string' && title.trim().length >= 4 && text.includes(title.toLowerCase().trim()))
    .map((title) => ({ season: entry.season, length: title.trim().length })))
  if (!matches.length) return null
  const longest = Math.max(...matches.map((match) => match.length))
  const seasons = new Set(matches.filter((match) => match.length === longest).map((match) => match.season))
  return seasons.size === 1 ? [...seasons][0] : null
}

function getFileSeasonNumber(filePath: string, franchiseSeasons?: Array<{ season: number; titles: string[] }>): number | null {
  const normalized = filePath.replace(/\\/g, '/')
  const seasonFromName = getSeasonNumberFromLabel(path.posix.basename(normalized))
  if (seasonFromName != null) return seasonFromName
  const parts = normalized.split('/')
  for (const part of parts.slice(0, -1).reverse()) {
    const match = /^(?:season|s)[ ._-]*0*(\d{1,2})$/i.exec(part.trim())
    if (match) return Number(match[1])
  }
  // Ignore the torrent's top-level folder: a whole-series release may be
  // named after just one season, which says nothing about each child file.
  const basename = parts[parts.length - 1] || ''
  return getFranchiseSeasonFromText(basename, franchiseSeasons)
    ?? parts.slice(1, -1).reverse().map((part) => getFranchiseSeasonFromText(part, franchiseSeasons)).find((season) => season != null)
    ?? null
}

function collectAnimeFiles(folder: string): Array<{ name: string; episodeNumbers: number[] }> {
  const result: Array<{ name: string; episodeNumbers: number[] }> = []
  const walk = (dir: string) => {
    let entries: fs.Dirent[] = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name.toLowerCase() !== '.anime-center-staging') walk(path.join(dir, entry.name))
      } else if (entry.isFile() && isVideoFile(entry.name)) {
        result.push({ name: entry.name.toLowerCase(), episodeNumbers: getFileEpisodeNumbers(entry.name) })
      }
    }
  }
  walk(folder)
  return result
}

function scoreEpisodeFileVariant(file: TorrentFileLike): number {
  const filePath = (file.path || file.name || '').toLowerCase()
  let score = 0
  if (/\buncensored\b|uncen/i.test(filePath)) score += 10_000
  if (/\b(?:repack\d*|proper)\b/i.test(filePath)) score += 2_000
  const verMatch = /\bv(\d+)\b|\]\s*v(\d+)|\.\s*v(\d+)\./i.exec(filePath)
  const ver = verMatch ? Number(verMatch[1] || verMatch[2] || verMatch[3] || 1) : 1
  if (ver > 1) score += ver * 500
  if (/\b(?:2160p|4k)\b/i.test(filePath)) score += 400
  else if (/\b1080p\b/i.test(filePath)) score += 300
  else if (/\b720p\b/i.test(filePath)) score += 200
  else if (/\b(?:576p|480p)\b/i.test(filePath)) score += 100
  if (/\b(?:dual[\s._-]*audio|multi[\s._-]*audio)\b/i.test(filePath)) score += 50
  return score
}

/**
 * Deduplicate releases that bundle multiple variants for the same single episode
 * (e.g. v1 + v2/REPACK or 1080p + 720p copies inside one batch folder), while
 * preserving multi-episode videos and unnumbered movie files intact.
 */
function pickBestEpisodeFileVariants(
  files: TorrentFileLike[],
  seasonByFile: Map<TorrentFileLike, number | null>,
  fallbackSeason: number | null
): TorrentFileLike[] {
  const bestByEpisodeKey = new Map<string, { file: TorrentFileLike; score: number; size: number }>()
  for (const file of files) {
    const filePath = file.path || file.name
    const numbers = getFileEpisodeNumbers(filePath)
    if (numbers.length !== 1) continue
    const season = seasonByFile.get(file) ?? fallbackSeason ?? 1
    const key = `${season}:${numbers[0]}`
    const score = scoreEpisodeFileVariant(file)
    const size = file.length || 0
    const prev = bestByEpisodeKey.get(key)
    if (!prev || score > prev.score || (score === prev.score && size > prev.size)) {
      bestByEpisodeKey.set(key, { file, score, size })
    }
  }
  const winners = new Set<TorrentFileLike>([...bestByEpisodeKey.values()].map((v) => v.file))
  return files.filter((file) => {
    const numbers = getFileEpisodeNumbers(file.path || file.name)
    if (numbers.length !== 1) return true
    return winners.has(file)
  })
}

function sortChosenFilesForPlayback(files: TorrentFileLike[]): TorrentFileLike[] {
  const earliestEpisode = (file: TorrentFileLike): number => {
    const nums = getFileEpisodeNumbers(file.path || file.name)
    return nums.length > 0 ? Math.min(...nums) : Number.MAX_SAFE_INTEGER
  }
  return [...files].sort((a, b) => {
    const epDiff = earliestEpisode(a) - earliestEpisode(b)
    if (epDiff !== 0) return epDiff
    const pathA = a.path || a.name
    const pathB = b.path || b.name
    return pathA.localeCompare(pathB, undefined, { numeric: true, sensitivity: 'base' })
  })
}

function selectFilesForJob(job: InternalJob, torrent: TorrentLike): TorrentFileLike[] {
  if (!torrent.files || torrent.files.length === 0) return []
  // WebTorrent selects everything by default. Deselect before any validation
  // so a failed single-episode match can never silently download the whole pack.
  for (const file of torrent.files) file.deselect?.()

  const videoFiles = torrent.files.filter((f) => isVideoFile(f.name))

  if (videoFiles.length === 0) {
    failJob(job, 'No video files were found in this release.')
    return []
  }

  const existing = collectAnimeFiles(job.animeFolder)
  const existingEpisodes = new Set(existing.flatMap((file) => file.episodeNumbers))
  const existingNames = new Set(existing.map((file) => file.name))
  const reservedEpisodes = new Set<number>()
  for (const other of jobs.values()) {
    if (other === job || path.resolve(other.animeFolder) !== path.resolve(job.animeFolder)) continue
    for (const number of other.requestedEpisodes || []) reservedEpisodes.add(number)
    for (const selectedFile of other.selectedFiles || []) {
      try {
        for (const number of getFileEpisodeNumbers(selectedFile.path || selectedFile.name)) reservedEpisodes.add(number)
      } catch {}
    }
  }
  for (const number of reservedEpisodes) existingEpisodes.add(number)
  let chosen: TorrentFileLike[]

  // Select every explicitly queued episode from the same batch torrent.
  if (job.requestedFormat?.toUpperCase() === 'OVA') {
    let candidates = videoFiles.filter((file) => isRequestedOvaFile(file.path || file.name, job.title, job.requestedAliases))
    // A franchise bundle can carry several OVA-matching files. Files that
    // carry the OVA/OAD marker beat token-only matches FIRST: episode
    // "25 Extra Planning Discussion!" contains the token "plan" just like
    // "K-ON!! OVA Plan!.mkv" does, but only the latter is the OVA.
    if (candidates.length > 1) {
      const markerMatched = candidates.filter((file) => hasOvaMarker(file.path || file.name))
      if (markerMatched.length >= 1) candidates = markerMatched
    }
    // Still ambiguous (several OVA-labeled files — S1's and S2's OVA in one
    // bundle)? Narrow with the title's distinctive tokens ("Live House").
    if (candidates.length > 1) {
      const tokens = ovaTitleTokens(job.title, job.requestedAliases)
      const tokenMatches = tokens.length
        ? candidates.filter((file) => tokens.some((token) => (file.path || file.name).toLowerCase().includes(token)))
        : []
      if (tokenMatches.length >= 1) candidates = tokenMatches
    }
    // Season isolation: a franchise mega-bundle carries EVERY season's OVAs
    // ("High School DxD S1/S2/S3 - OVA.mkv") — a season-1 OVA entry must not
    // download seasons 2 and 3 (observed live 2026-11-13). Explicit
    // other-season files are dropped; seasonless files survive when no
    // explicit match exists.
    if (job.requestedSeason != null && candidates.length > 1) {
      const seasonOf = (file: TorrentFileLike) => getFileSeasonNumber(file.path || file.name, job.franchiseSeasons)
      const matched = candidates.filter((file) => seasonOf(file) === job.requestedSeason)
      const seasonless = candidates.filter((file) => seasonOf(file) == null)
      if (matched.length >= 1) candidates = matched
      else if (seasonless.length >= 1) candidates = seasonless
    }
    // Variant preference: when a bundle carries censored AND uncensored
    // copies of the same OVA, the uncensored ones win (user preference).
    if (candidates.length > 1) {
      const uncensored = candidates.filter((file) => /uncensored/i.test(file.path || file.name))
      if (uncensored.length >= 1 && uncensored.length < candidates.length) candidates = uncensored
    }
    // A multi-episode OVA SERIES (Hellsing Ultimate — 10 OVA "episodes",
    // High School DxD OVA — 2) is downloaded as a whole: every matching file
    // belongs to the requested title. For a single-episode card request on
    // such a series, isolate the requested episode (decimal or roman names:
    // "DxD OVA 01.mkv", "HELLSING OVA III.mkv").
    const ovaSeries = (job.requestedEpisodeCount ?? 1) > 1
    if (ovaSeries && job.requestedEpisodes != null && job.requestedEpisodes.length === 1 && candidates.length > 1) {
      const wanted = job.requestedEpisodes[0]
      const byEpisode = candidates.filter((file) => ovaFileEpisodeNumber(file.path || file.name) === wanted)
      if (byEpisode.length >= 1) candidates = byEpisode
    }
    if (candidates.length === 0) {
      failJob(job, 'Could not identify the requested OVA file in this release. Choose a release that labels the OVA/OAD or includes its title in the filename.')
      return []
    }
    if (candidates.length > 1 && !(ovaSeries && job.requestedEpisodes == null)) {
      failJob(job, 'This release contains multiple possible OVA files. Choose a release with an unambiguous OVA filename.')
      return []
    }
    chosen = candidates
  } else if (job.requestedEpisodes != null) {
    chosen = []
    for (const epNum of job.requestedEpisodes) {
      if (existingEpisodes.has(epNum)) {
        if (reservedEpisodes.has(epNum)) continue
        // Files already on disk satisfy the request and must not be re-downloaded.
        continue
      }
      const candidates = videoFiles.flatMap((file) => {
        try {
          const filePath = file.path || file.name
          if (isNonEpisodeVideo(filePath) || isSpecialOrExtraVideo(filePath)) return []
          const episodeNumbers = getFileEpisodeNumbers(filePath)
          return episodeNumbers.includes(epNum)
            ? [{ file, count: episodeNumbers.length, season: getFileSeasonNumber(filePath, job.franchiseSeasons) }]
            : []
        } catch { return [] }
      }).sort((a, b) => a.count - b.count)
      const explicitSeasonCandidates = job.requestedSeason == null ? [] : candidates.filter((candidate) => candidate.season === job.requestedSeason)
      const seasonlessCandidates = candidates.filter((candidate) => candidate.season == null)
      const seasonMatchedCandidates = job.requestedSeason == null ? candidates : explicitSeasonCandidates.length > 0 ? explicitSeasonCandidates : seasonlessCandidates
      if (job.requestedSeason != null && candidates.length > 0 && seasonMatchedCandidates.length === 0) {
        failJob(job, `Episode ${epNum} was found, but not in season ${job.requestedSeason}. Choose a release for the correct season.`)
        return []
      }
      const distinctSeasons = new Set(seasonMatchedCandidates.map((candidate) => candidate.season).filter((season): season is number => season != null))
      if (job.requestedSeason == null && distinctSeasons.size > 1) {
        const examples = seasonMatchedCandidates.slice(0, 5).map((candidate) => candidate.file.path || candidate.file.name).join(', ')
        failJob(job, `Episode ${epNum} exists in multiple seasons in this release (${examples}). Choose the correct season release.`)
        return []
      }
      const match = seasonMatchedCandidates[0]
      if (match && match.count > 1) {
        failJob(job, `Episode ${epNum} is inside a combined video file (${match.file.name}). Torrent file selection cannot extract one episode from a video.`)
        return []
      }
      let matchedFile = match?.file || null
      if (!matchedFile) {
        const releaseTitle = job.releaseTitle || torrent.name || ''
        const releaseNumbers = getFileEpisodeNumbers(releaseTitle)
        const hasEpisodeMarker = /\bS\d{1,2}E\d{1,3}\b|\b(?:EP|Episode|E)[ ._-]*0*\d{1,3}\b|\s-\s0*\d{1,3}\b/i.test(releaseTitle)
        const releaseSeason = getFileSeasonNumber(releaseTitle)
        const onlyVideo = videoFiles.length === 1 && !isNonEpisodeVideo(videoFiles[0].path || videoFiles[0].name)
          && !isSpecialOrExtraVideo(videoFiles[0].path || videoFiles[0].name)
        if (onlyVideo && hasEpisodeMarker && releaseNumbers.length === 1 && releaseNumbers[0] === epNum &&
            (job.requestedSeason == null || releaseSeason == null || job.requestedSeason === releaseSeason)) matchedFile = videoFiles[0]
      }
      if (!matchedFile) {
        const examples = videoFiles.slice(0, 6).map((file) => file.path || file.name).join(', ')
        failJob(job, `Could not identify episode ${epNum} from the video filenames. Bonus videos are excluded; no file was selected. Files found: ${examples || 'none'}. Choose a release with clearly numbered episode files.`)
        return []
      }
      log(`Selecting episode file: ${matchedFile.name} for EP ${epNum}`)
      if (!chosen.some((file) => (file.path || file.name) === (matchedFile!.path || matchedFile!.name))) chosen.push(matchedFile)
    }
    if (chosen.length === 0) {
      failJob(job, 'All requested episodes are already downloaded or queued elsewhere.')
      return []
    }
  } else {
    const eligibleVideos = videoFiles.filter((file) => {
      const filePath = file.path || file.name
      return !isNonEpisodeVideo(filePath) && !isSpecialOrExtraVideo(filePath)
    })
    // Season parsing examines release titles and franchise aliases. Do it once
    // per file; the previous filtering path parsed every file repeatedly.
    const seasonByFile = new Map<TorrentFileLike, number | null>(eligibleVideos.map((file) => [
      file,
      getFileSeasonNumber(file.path || file.name, job.franchiseSeasons),
    ]))
    const fileSeasons = new Set([...seasonByFile.values()]
      .filter((season): season is number => season != null))
    const releaseSeason = getSeasonNumberFromLabel(job.releaseTitle || torrent.name || '')
    if (job.requestedSeason != null && fileSeasons.size > 0 && !fileSeasons.has(job.requestedSeason)) {
      failJob(job, `This release contains season ${[...fileSeasons].sort((a, b) => a - b).join(', ')}, not season ${job.requestedSeason}. Choose a pack for the requested season.`)
      return []
    }
    if (job.requestedSeason != null && fileSeasons.size > 0) {
      const matchingSeasonFiles = eligibleVideos.filter((file) => seasonByFile.get(file) === job.requestedSeason)
      chosen = matchingSeasonFiles
    } else if (job.requestedSeason != null && releaseSeason === job.requestedSeason) {
      // File names in season-specific packs often contain only E01/E02; the
      // release title itself identifies their season.
      chosen = eligibleVideos
    } else if (job.requestedSeason != null && (job.franchiseSeasons?.length || 0) > 1) {
      failJob(job, `This release has multiple franchise seasons, but its files do not identify season ${job.requestedSeason}. Choose a season-labeled release.`)
      return []
    } else if (job.requestedSeason != null && fileSeasons.size > 1) {
      failJob(job, `This release contains multiple seasons (${[...fileSeasons].sort((a, b) => a - b).join(', ')}), but the selected season could not be isolated.`)
      return []
    } else if (job.requestedSeason == null && fileSeasons.size > 1) {
      failJob(job, `This release contains multiple seasons (${[...fileSeasons].sort((a, b) => a - b).join(', ')}). Choose a single-season pack.`)
      return []
    } else {
      chosen = eligibleVideos
    }
    // A season pack should only add files that aren't already in this anime folder.
    chosen = chosen.filter((file) => {
      const name = file.name.toLowerCase()
      if (existingNames.has(name)) return false
      let numbers: number[] = []
      numbers = getFileEpisodeNumbers(file.path || file.name)
      return numbers.length === 0 || !numbers.some((number) => existingEpisodes.has(number))
    })
    chosen = pickBestEpisodeFileVariants(chosen, seasonByFile, job.requestedSeason ?? releaseSeason)
    if (chosen.length === 0) {
      const overlaps = videoFiles.some((file) => {
        try {
          const numbers = getFileEpisodeNumbers(file.path || file.name)
          return numbers.length > 1 && numbers.some((number) => existingEpisodes.has(number)) && numbers.some((number) => !existingEpisodes.has(number))
        } catch { return false }
      })
      failJob(job, overlaps
        ? 'A multi-episode file overlaps with an episode already downloaded. Choose a release with separate files to avoid duplicates.'
        : 'All identifiable episodes in this release are already in the anime folder.')
      return []
    }
  }

  // 1. Deselect every unchosen file FIRST
  const chosenSet = new Set(chosen)
  for (const file of torrent.files) {
    if (!chosenSet.has(file)) {
      file.deselect?.()
    }
  }

  // 2. Sort chosen files in playback episode order and select them with
  // descending priority (EP 01 highest, EP 02 next, ...) so early episodes
  // complete first and can be exposed immediately while later ones download.
  // Done ONLY AFTER all unchosen files are deselected so boundary pieces shared
  // with unchosen files are never pruned by a subsequent deselect().
  const orderedChosen = sortChosenFilesForPlayback(chosen)
  for (let i = 0; i < orderedChosen.length; i += 1) {
    const file = orderedChosen[i]
    const priority = Math.max(1, orderedChosen.length - i)
    file.select?.(priority)
    const start = (file as any)._startPiece
    const end = (file as any)._endPiece
    if (typeof start === 'number' && typeof end === 'number') {
      try {
        torrent.select?.(start, end, priority)
      } catch {}
    }
  }
  addJobLog(job, `Selected ${orderedChosen.length} of ${torrent.files.length} file(s) for download: ${orderedChosen.map((f) => f.name).slice(0, 5).join(', ')}${orderedChosen.length > 5 ? '...' : ''}`)
  return orderedChosen
}

function failJob(job: InternalJob, message: string): void {
  job.status = 'error'
  job.error = message
  job.selectedFiles = []
  job.selectedProgress = null
  addJobLog(job, `Job failed: ${message}`, 'error')
  emitState()
  writePersistFileNow()
}

function setJobStatus(job: InternalJob, status: TorrentJobStatus): void {
  if (job.status === status) return
  job.status = status
  emitState()
}

// ---- Torrent completed / seeding --------------------------------------------

function onTorrentDone(job: InternalJob, torrent: TorrentLike): void {
  if (jobs.get(job.infoHash) !== job || job.torrent !== torrent) return
  // Completion can arrive twice — once per selected file set, once from the
  // torrent-level 'done' event. The first one wins.
  if (job.completedAt != null || job.status === 'seeding' || job.status === 'completed' || job.status === 'error') return
  try {
    exposeSelectedFiles(job)
  } catch (err) {
    failJob(job, `Could not move the downloaded episodes into the anime folder: ${errMsg(err)}`)
    return
  }
  const s = getSettings()
  const seedMinutes = Math.max(0, typeof s.seedMinutesAfterComplete === 'number' ? s.seedMinutesAfterComplete : 0)
  console.log('[torrentEngine] torrent done, seedMinutes:', seedMinutes)
  job.completedAt = Date.now()
  if (job.selectedProgress != null) {
    job.selectedProgress = 1
  }
  addJobLog(job, `Download completed. Seeding for ${seedMinutes}m.`)
  if (seedMinutes <= 0) {
    setJobStatus(job, 'completed')
    try { deps?.onJobCompleted?.(toTorrentJob(job)) } catch {}
    // A selected file emits `done` from inside WebTorrent's `_checkDone()`.
    // Destroying the torrent synchronously from that event re-enters its
    // completion loop; WebTorrent may null `torrent.client` before the loop's
    // next `_debug()` call, which becomes an uncaught main-process exception
    // even though all bytes were downloaded. Let the completion stack unwind.
    setImmediate(() => {
      if (job.torrent !== torrent) return // it was cancelled or replaced meanwhile
      engineGetJobDiagnostics(job.infoHash) // snapshot for recentDiagnostics cache
      torrent.destroy(undefined, () => {
        cleanupStage(job)
        if (jobs.get(job.infoHash) === job) {
          jobs.delete(job.infoHash)
          emitState()
        }
        writePersistFileNow()
        runScheduler()
      })
    })
    return
  }
  job.seedingDeadline = Date.now() + seedMinutes * 60_000
  setJobStatus(job, 'seeding')
  writePersistFileNow()
  try { deps?.onJobCompleted?.(toTorrentJob(job)) } catch {}
}

export async function engineAddDownload(params: { item: ReleaseSearchResult; title: string; anilistId?: number | null; episode?: number | null; season?: number | null; mediaFormat?: string | null; episodeCount?: number | null; mediaAliases?: string[]; franchiseSeasons?: Array<{ season: number; titles: string[] }>; targetFolder?: string; downloadRoot?: string }): Promise<{ success: boolean; error?: string; infoHash?: string }> {
  if (!deps) return { success: false, error: 'Torrent engine is not initialized' }
  if (autoStartTimer) {
    clearTimeout(autoStartTimer)
    autoStartTimer = null
    await engineSetEnabled(true).catch((err) => warn('auto-start failed:', errMsg(err)))
  }
  const s = getSettings()
  if (!isEngineAllowed(s)) {
    return { success: false, error: 'P2P is disabled — enable P2P and accept the consent prompt in settings before downloading' }
  }

  const downloadUrl = params?.item?.downloadUrl?.trim() || ''
  if (!downloadUrl) return { success: false, error: 'Release has no downloadUrl' }

  let magnetUri = ''
  let infoHash: string | null = null

  if (downloadUrl.startsWith('magnet:')) {
    magnetUri = downloadUrl
    infoHash = extractInfoHashFromMagnet(magnetUri)
    if (!infoHash) return { success: false, error: 'Magnet URI carries no usable btih hash' }
  } else if (/^https?:\/\//i.test(downloadUrl)) {
    // Remote .torrent file - fetch it first to get the info hash.
    // electron.net.fetch goes through the system proxy (WARP/Clash setups);
    // bare node fetch ignores it and cannot reach most trackers/indexers here.
    let buf: Buffer | null = null
    try {
      const doFetch = await resolveFetch()
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 60_000)
      let res: Awaited<ReturnType<FetchLike>>
      try {
        res = await doFetch(downloadUrl, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36' },
          signal: controller.signal,
        })
      } finally {
        clearTimeout(timer)
      }
      if (!res.ok) return { success: false, error: `Failed to fetch .torrent: HTTP ${res.status}` }
      const ab = await res.arrayBuffer()
      buf = Buffer.from(ab)
    } catch (err) {
      const timedOut = (err as { name?: string } | null)?.name === 'AbortError'
      return { success: false, error: `Failed to fetch .torrent: ${timedOut ? 'timed out after 60s' : errMsg(err)}` }
    }
    const meta = buf ? extractTorrentMeta(buf) : null
    if (!meta || !meta.infoHash) {
      return { success: false, error: 'Could not parse .torrent file' }
    }
    infoHash = meta.infoHash
    magnetUri = meta.magnetUri || downloadUrl
    const cachePath = getCachedTorrentPath(infoHash)
    if (cachePath && buf) {
      try {
        fs.writeFileSync(cachePath, buf)
      } catch (e) {
        warn('failed to cache .torrent file:', errMsg(e))
      }
    }
  } else {
    return { success: false, error: 'downloadUrl must be a magnet: URI or an http(s) .torrent link' }
  }

  if (!infoHash) return { success: false, error: 'Could not determine info hash for download' }

  const title = typeof params?.title === 'string' && params.title ? params.title : infoHash
  const existingJob = jobs.get(infoHash)
  if (existingJob) {
    const requestedFolder = params.targetFolder ? path.resolve(params.targetFolder) : null
    if (requestedFolder && path.resolve(existingJob.animeFolder) !== requestedFolder) {
      return { success: false, error: 'This release is already downloading to a different anime folder.' }
    }
    if (existingJob.status === 'error') {
      if (params.episode == null) {
        existingJob.requestedEpisode = null
        existingJob.requestedEpisodes = null
        existingJob.episode = null
      } else if (Number.isInteger(params.episode) && params.episode > 0) {
        existingJob.requestedEpisodes = [...new Set([...(existingJob.requestedEpisodes || []), params.episode])].sort((a, b) => a - b)
        existingJob.requestedEpisode = existingJob.requestedEpisodes[0] ?? null
        existingJob.episode = existingJob.requestedEpisode
      }
      const oldTorrent = existingJob.torrent || existingJob.connectingTorrent
      existingJob.torrent = null
      existingJob.connectingTorrent = null
      if (oldTorrent && !((oldTorrent as any).destroyed)) {
        try { oldTorrent.destroy(null, () => {}) } catch {}
      }
      destroyClientTorrents(client, infoHash)
      existingJob.status = 'queued'
      existingJob.error = undefined
      existingJob.connectingSince = undefined
      existingJob.fileSelectionDone = false
      existingJob.selectedFiles = null
      existingJob.selectedDone = 0
      existingJob.selectedProgress = null
      existingJob.selectedTotalBytes = 0
      existingJob.filesProgress = []
      existingJob.lastProgressAt = undefined
      existingJob.lastProgressBytes = undefined
      addJobLog(existingJob, 'Re-queued job from error state for retry')
      emitState()
      writePersistFileNow()
      runScheduler()
      return { success: true, infoHash }
    }
    if (existingJob.requestedEpisodes === null) return { success: true, infoHash }
    if (params.episode == null) {
      // Upgrade an in-progress single-episode selection to the full pack. The
      // current episode remains selected alongside every still-missing file.
      existingJob.requestedEpisode = null
      existingJob.requestedEpisodes = null
      existingJob.episode = null
      existingJob.error = undefined
      if (existingJob.torrent?.files?.length) {
        const selected = selectFilesForJob(existingJob, existingJob.torrent)
        existingJob.fileSelectionDone = true
        if (selected.length > 0 && (existingJob.status as TorrentJobStatus) !== 'error') {
          existingJob.status = 'downloading'
          attachSelectedCompletion(existingJob, existingJob.torrent, selected)
          emitState()
        }
      }
      writePersistFileNow()
      return (existingJob.status as TorrentJobStatus) === 'error'
        ? { success: false, error: existingJob.error || 'Could not update the episode selection.' }
        : { success: true, infoHash }
    }
    if (typeof params.episode !== 'number' || !Number.isInteger(params.episode) || params.episode <= 0) {
      return { success: false, error: 'Choose a valid episode number.' }
    }
    const currentEpisodes = existingJob.requestedEpisodes || []
    if (currentEpisodes.includes(params.episode)) return { success: true, infoHash }
    // Keep an already working episode alive if the user happens to reuse a
    // single-episode torrent for a different episode. The new selection may
    // fail validation; that must not deselect the files that were downloading.
    const previousSelection = {
      requestedEpisodes: existingJob.requestedEpisodes,
      requestedEpisode: existingJob.requestedEpisode,
      episode: existingJob.episode,
      error: existingJob.error,
      status: existingJob.status,
      selectedFiles: existingJob.selectedFiles,
      selectedProgress: existingJob.selectedProgress,
      selectedTotalBytes: existingJob.selectedTotalBytes,
      selectedDone: existingJob.selectedDone,
      fileSelectionDone: existingJob.fileSelectionDone,
    }
    existingJob.requestedEpisodes = [...currentEpisodes, params.episode].sort((a, b) => a - b)
    existingJob.requestedEpisode = existingJob.requestedEpisodes[0] ?? null
    existingJob.episode = existingJob.requestedEpisode
    existingJob.error = undefined
    if (existingJob.torrent?.files?.length) {
      const selected = selectFilesForJob(existingJob, existingJob.torrent)
      existingJob.fileSelectionDone = true
      if ((existingJob.status as TorrentJobStatus) === 'error') {
        for (const file of existingJob.torrent.files) file.deselect?.()
        const prevFiles = previousSelection.selectedFiles || []
        for (let i = 0; i < prevFiles.length; i += 1) {
          prevFiles[i].select?.(Math.max(1, prevFiles.length - i))
        }
        Object.assign(existingJob, previousSelection)
        emitState()
        writePersistFileNow()
        return { success: false, error: `This torrent does not contain episode ${params.episode}; the existing download is still running.` }
      }
      if (selected.length > 0 && (existingJob.status as TorrentJobStatus) !== 'error') {
        existingJob.status = 'downloading'
        attachSelectedCompletion(existingJob, existingJob.torrent, selected)
        emitState()
      }
    }
    writePersistFileNow()
    return (existingJob.status as TorrentJobStatus) === 'error'
      ? { success: false, error: existingJob.error || 'Could not add the episode to this torrent.' }
      : { success: true, infoHash }
  }

  const base = s.downloadTargetFolder || (Array.isArray(s.libraryFolders) && s.libraryFolders.length > 0 ? s.libraryFolders[0] : undefined)
  const animeFolder = params.targetFolder || (params.downloadRoot || base
    ? path.join(params.downloadRoot || base!, sanitizePathSegment(title))
    : undefined)
  if (!animeFolder) return { success: false, error: 'No download folder configured — set downloadTargetFolder or a library folder in settings' }

  const job: InternalJob = {
    infoHash,
    title,
    releaseTitle: typeof params.item.title === 'string' ? params.item.title : undefined,
    anilistId: typeof params?.anilistId === 'number' ? params.anilistId : null,
    episode: typeof params?.episode === 'number' ? params.episode : null,
    targetFolder: animeFolder,
    animeFolder,
    downloadDir: path.join(animeFolder, '.anime-center-staging', infoHash),
    magnetUri,
    status: 'queued',
    addedAt: Date.now(),
    completedAt: null,
    torrent: null,
    seedingDeadline: null,
    queueSeq: seqCounter++,
    requestedEpisode: typeof params?.episode === 'number' ? params.episode : null,
    requestedEpisodes: typeof params?.episode === 'number' && Number.isInteger(params.episode) && params.episode > 0 ? [params.episode] : null,
    requestedSeason: typeof params?.season === 'number' ? params.season : null,
    requestedFormat: typeof params?.mediaFormat === 'string' ? params.mediaFormat : null,
    requestedEpisodeCount: typeof params?.episodeCount === 'number' && params.episodeCount > 0 ? Math.trunc(params.episodeCount) : null,
    requestedAliases: Array.isArray(params?.mediaAliases) ? params.mediaAliases : undefined,
    franchiseSeasons: Array.isArray(params?.franchiseSeasons) ? params.franchiseSeasons : undefined,
    fileSelectionDone: false,
    filesProgress: [],
    selectedFiles: null,
    selectedDone: 0,
    selectedProgress: null,
    selectedTotalBytes: 0,
    exposedFileKeys: new Set(),
    reportedSeeders: typeof params.item.seeders === 'number' ? params.item.seeders : null,
    providerName: params.item.providerName,
  }
  addJobLog(job, `Job created and queued. Title: "${title}", Seeders: ${job.reportedSeeders ?? 'N/A'}, Provider: ${job.providerName || 'N/A'}`)
  jobs.set(infoHash, job)
  writePersistFileNow()
  emitState()
  runScheduler()
  return { success: true, infoHash }
}

function exposeSingleFile(
  job: InternalJob,
  file: TorrentFileLike,
  opts: {
    strict: boolean
    existing: Array<{ name: string; episodeNumbers: number[] }>
    existingEpisodes: Set<number>
  }
): string | null {
  const key = (file.path || file.name).toLowerCase()
  if (job.exposedFileKeys.has(key)) return null

  // WebTorrent's `path` is relative to the torrent root and retains nested release folders.
  const relative = typeof file.path === 'string' && file.path ? file.path : file.name
  const source = path.resolve(job.downloadDir, relative)
  const stageRoot = path.resolve(job.downloadDir) + path.sep
  if (!source.startsWith(stageRoot) || !fs.existsSync(source)) {
    if (!opts.strict) return null
    // Test doubles and incomplete metadata can lack file paths; real WebTorrent files always have one.
    if (typeof file.path !== 'string') return null
    throw new Error(`File not found: ${file.name}`)
  }

  const numbers = getFileEpisodeNumbers(file.path || file.name)
  if (numbers.length > 0 && numbers.every((number) => opts.existingEpisodes.has(number))) {
    job.exposedFileKeys.add(key)
    return null
  }

  const baseName = path.basename(file.name)
  let destination = path.join(job.animeFolder, baseName)
  if (fs.existsSync(destination)) {
    // Don't overwrite a different file with an identical release filename.
    const stem = path.parse(baseName).name
    const ext = path.extname(baseName)
    let index = 2
    do { destination = path.join(job.animeFolder, `${stem} (${index++})${ext}`) } while (fs.existsSync(destination))
  }

  const linkOrCopy = () => {
    try {
      fs.linkSync(source, destination)
    } catch {
      fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL)
    }
  }

  if (opts.strict) {
    linkOrCopy()
  } else {
    try {
      linkOrCopy()
    } catch (err) {
      warn(`transient failure exposing ${file.name} mid-batch:`, errMsg(err))
      return null
    }
  }

  markFileDownloadCompleted(destination)
  job.exposedFileKeys.add(key)
  for (const number of numbers) opts.existingEpisodes.add(number)
  opts.existing.push({ name: baseName.toLowerCase(), episodeNumbers: numbers })
  return path.basename(destination)
}

function exposeReadyFiles(job: InternalJob): string[] {
  if (!job.selectedFiles || job.selectedFiles.length === 0) return []
  if (job.status === 'completed' || job.status === 'seeding' || job.status === 'error') return []
  const ready = job.selectedFiles.filter(
    (f) => f.done && !job.exposedFileKeys.has((f.path || f.name).toLowerCase())
  )
  if (ready.length === 0) return []

  fs.mkdirSync(job.animeFolder, { recursive: true })
  const existing = collectAnimeFiles(job.animeFolder)
  const existingEpisodes = new Set(existing.flatMap((file) => file.episodeNumbers))
  const newlyExposed: string[] = []
  for (const file of ready) {
    const exposedName = exposeSingleFile(job, file, { strict: false, existing, existingEpisodes })
    if (exposedName) newlyExposed.push(exposedName)
  }
  if (newlyExposed.length > 0) {
    addJobLog(
      job,
      `Exposed ${newlyExposed.length} completed file(s) while download continues: ${newlyExposed.slice(0, 5).join(', ')}${newlyExposed.length > 5 ? '...' : ''}`
    )
    try { deps?.onFilesExposed?.(toTorrentJob(job), newlyExposed) } catch {}
    emitState()
  }
  return newlyExposed
}

function exposeSelectedFiles(job: InternalJob): void {
  if (job.filesExposed) return
  const selected = job.selectedFiles || []
  if (selected.length === 0) throw new Error('No files were selected for saving.')
  fs.mkdirSync(job.animeFolder, { recursive: true })
  const existing = collectAnimeFiles(job.animeFolder)
  const existingEpisodes = new Set(existing.flatMap((file) => file.episodeNumbers))
  for (const file of selected) {
    exposeSingleFile(job, file, { strict: true, existing, existingEpisodes })
  }
  job.filesExposed = true
}

function dirContainsAnyFiles(dir: string): boolean {
  try {
    if (!fs.existsSync(dir)) return false
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (dirContainsAnyFiles(path.join(dir, entry.name))) return true
      } else {
        return true
      }
    }
  } catch {}
  return false
}

function pruneEmptyAnimeFolder(folderPath: string): void {
  try {
    if (!folderPath || !fs.existsSync(folderPath)) return
    const resolved = path.resolve(folderPath)
    const s = deps?.getSettings()
    const roots = [s?.downloadTargetFolder, s?.defaultLibraryRoot, ...(Array.isArray(s?.libraryFolders) ? s.libraryFolders : [])]
      .filter((r): r is string => typeof r === 'string' && r.length > 0)
      .map((r) => path.resolve(r))
    if (roots.includes(resolved)) return
    if (fs.readdirSync(folderPath).length === 0) {
      fs.rmdirSync(folderPath)
    }
  } catch {}
}

function cleanupStage(job: InternalJob): void {
  try {
    fs.rmSync(job.downloadDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 })
  } catch (err) {
    warn('could not clean torrent stage:', errMsg(err))
  }
  const parent = path.dirname(job.downloadDir)
  try {
    if (path.basename(parent).toLowerCase() === '.anime-center-staging' && fs.existsSync(parent) && fs.readdirSync(parent).length === 0) {
      fs.rmdirSync(parent)
    }
  } catch {}
}

export function enginePause(infoHash: string): { success: boolean; error?: string } {
  const job = jobs.get(normHash(infoHash))
  if (!job) return { success: false, error: 'Unknown download' }
  if (job.status === 'paused' || job.status === 'completed') return { success: true }
  if (job.torrent) {
    try {
      job.torrent.pause()
    } catch (err) {
      return { success: false, error: errMsg(err) }
    }
  }
  setJobStatus(job, 'paused')
  addJobLog(job, 'Job paused by user')
  runScheduler()
  return { success: true }
}

export function engineResume(infoHash: string): { success: boolean; error?: string } {
  const job = jobs.get(normHash(infoHash))
  if (!job) return { success: false, error: 'Unknown download' }
  if (job.status !== 'paused') return { success: true }
  if (job.completedAt != null) {
    const s = getSettings()
    const seedMinutes = Math.max(0, typeof s.seedMinutesAfterComplete === 'number' ? s.seedMinutesAfterComplete : 0)
    const expired = seedMinutes <= 0 || (job.seedingDeadline != null && Date.now() >= job.seedingDeadline)
    if (expired) {
      const torrent = job.torrent
      job.torrent = null
      jobs.delete(job.infoHash)
      if (torrent && !(torrent as any).destroyed) {
        try { torrent.destroy(undefined, () => cleanupStage(job)) } catch { cleanupStage(job) }
      } else {
        cleanupStage(job)
      }
      writePersistFileNow()
      emitState()
      runScheduler()
      return { success: true }
    }
    if (job.torrent) {
      try {
        job.torrent.resume()
      } catch (err) {
        return { success: false, error: errMsg(err) }
      }
      if (!job.seedingDeadline) {
        job.seedingDeadline = Date.now() + seedMinutes * 60_000
      }
      setJobStatus(job, 'seeding')
      addJobLog(job, 'Seeding resumed by user')
      emitState()
      return { success: true }
    }
  }
  if (job.torrent) {
    try {
      job.torrent.resume()
    } catch (err) {
      return { success: false, error: errMsg(err) }
    }
    setJobStatus(job, 'downloading')
  } else if (job.recoveryInProgress) {
    job.status = 'connecting'
    job.connectingSince = Date.now()
  } else {
    job.status = 'queued'
    runScheduler()
  }
  addJobLog(job, 'Job resumed by user')
  emitState()
  return { success: true }
}

export async function engineCancel(infoHash: string, removeFiles = false): Promise<{ success: boolean; error?: string }> {
  const key = normHash(infoHash)
  const job = jobs.get(key)
  if (!job) {
    const hadTorrent = Array.isArray((client as any)?.torrents)
      && (client as any).torrents.some((torrent: any) => normHash(torrent?.infoHash) === key)
    destroyClientTorrents(client, key, removeFiles ? { destroyStore: true } : undefined)
    // Completion clears the in-memory job asynchronously. The renderer may
    // still have its last completed row when the user clicks X; treat that
    // already-removed row as a successful idempotent removal.
    if (!hadTorrent && !recentDiagnostics.has(key)) return { success: false, error: 'Unknown download' }
    writePersistFileNow()
    emitState()
    return { success: true }
  }
  addJobLog(job, `Job cancelled by user (removeFiles=${removeFiles})`)
  engineGetJobDiagnostics(key)
  jobs.delete(key)
  const torrent = job.torrent || job.connectingTorrent
  job.torrent = null
  job.connectingTorrent = null
  const wasCompleted = job.completedAt != null
  // Never destroyStore if already completed (exposed files may stay, staging will be cleaned).
  const shouldDestroyStore = removeFiles && !wasCompleted
  if (torrent && !(torrent as any).destroyed) {
    await new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        resolve()
      }
      setTimeout(finish, 3000)
      try {
        torrent.destroy(shouldDestroyStore ? { destroyStore: true } : undefined, () => finish())
      } catch {
        finish()
      }
    })
  }
  // destroy() removes a WebTorrent torrent from its client synchronously;
  // clean up any duplicate stale entries without calling async client.remove.
  destroyClientTorrents(client, key, shouldDestroyStore ? { destroyStore: true } : undefined)
  if (removeFiles) {
    cleanupStage(job)
    pruneEmptyAnimeFolder(job.animeFolder)
    const cachedTorrent = getCachedTorrentPath(key)
    if (cachedTorrent && fs.existsSync(cachedTorrent)) {
      try { fs.unlinkSync(cachedTorrent) } catch {}
    }
  } else if (wasCompleted) {
    // Stopping seeding leaves exposed episode files intact in animeFolder, but MUST remove the staging copy.
    cleanupStage(job)
  } else if (!dirContainsAnyFiles(job.downloadDir)) {
    // Clean empty leftover staging & empty anime directory when nothing was downloaded yet.
    cleanupStage(job)
    pruneEmptyAnimeFolder(job.animeFolder)
  }
  writePersistFileNow()
  emitState()
  runScheduler()
  return { success: true }
}

export function engineShutdown(): void {
  if (autoStartTimer) { clearTimeout(autoStartTimer); autoStartTimer = null }
  writePersistFileNow()
  if (client) {
    try {
      client.destroy(() => {})
    } catch {
      /* already destroyed */
    }
    client = null
  }
  enabled = false
  jobs.clear()
  console.log('[torrentEngine] shutdown complete')
}
