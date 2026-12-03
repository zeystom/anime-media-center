import { useEffect, useMemo, useRef, useState } from 'react'

export type BannerSourceScope = 'season' | 'series'

export interface HeroBannerCandidate {
  url: string
  scope: BannerSourceScope
  /** Relative priority within the same resolution/scope bucket (lower = earlier). */
  order: number
}

export interface BannerDimensions {
  w: number
  h: number
}

/** Vertical resolution & widescreen aspect floors separating true 16:9+ HD
 *  backdrops from boxy 4:3 illustrations and 1900x400 horizontal strips. */
export const MIN_HD_BANNER_HEIGHT = 680
export const MIN_HD_BANNER_WIDTH = 1200
export const MIN_WIDESCREEN_ASPECT = 1.6

const MIN_USABLE_WIDTH = 400
const MIN_USABLE_HEIGHT = 200
const PROBE_TIMEOUT_MS = 8000

interface ProbeResult {
  dim: BannerDimensions | null
  timedOut: boolean
}

interface SharedProbeEntry {
  promise: Promise<ProbeResult>
  refCount: number
  abortIfUnused: () => void
}

const dimensionCache = new Map<string, BannerDimensions | null>()
const dimensionInFlight = new Map<string, SharedProbeEntry>()
const resolvedBannerByAnimeId = new Map<number, string>()
const liveBannerByAnimeId = new Map<number, string | null>()

let diskBootstrapStarted = false
let diskBootstrapDone = false
let diskBootstrapPromise: Promise<void> | null = null
let cacheRevision = 0
const cacheListeners = new Set<() => void>()
const activeBannerSubscribers = new Set<() => void>()
const prefetchInFlight = new Map<string, Promise<string | null>>()

function notifyActiveBannerSubscribers(): void {
  for (const listener of activeBannerSubscribers) listener()
}

function notifyBannerListeners(): void {
  cacheRevision++
  for (const listener of cacheListeners) listener()
  notifyActiveBannerSubscribers()
}

function ensureDiskBootstrap(): Promise<void> {
  if (diskBootstrapDone || typeof window === 'undefined') {
    return Promise.resolve()
  }
  if (diskBootstrapPromise) return diskBootstrapPromise
  const getter = window.electronAPI?.getCachedHeroBanners
  if (typeof getter !== 'function') {
    diskBootstrapStarted = true
    diskBootstrapDone = true
    return Promise.resolve()
  }
  diskBootstrapStarted = true
  diskBootstrapPromise = getter()
    .then((map) => {
      if (map && typeof map === 'object') {
        for (const [key, url] of Object.entries(map)) {
          const id = Number(key)
          if (Number.isInteger(id) && id > 0 && typeof url === 'string' && url.startsWith('http')) {
            if (!resolvedBannerByAnimeId.has(id)) {
              resolvedBannerByAnimeId.set(id, url)
            }
          }
        }
      }
    })
    .catch(() => {})
    .finally(() => {
      diskBootstrapDone = true
      notifyBannerListeners()
    })
  return diskBootstrapPromise
}

/** Reset module caches (used by automated test suites). */
export function resetHeroBannerCaches(): void {
  dimensionCache.clear()
  dimensionInFlight.clear()
  resolvedBannerByAnimeId.clear()
  liveBannerByAnimeId.clear()
  prefetchInFlight.clear()
  diskBootstrapStarted = false
  diskBootstrapDone = false
  diskBootstrapPromise = null
  cacheRevision = 0
  cacheListeners.clear()
  activeBannerSubscribers.clear()
}

/**
 * Clears in-memory hero banner caches at runtime while preserving active
 * component subscriptions so mounted hero widgets immediately re-probe artwork.
 */
export function clearHeroBannerMemoryCache(): void {
  dimensionCache.clear()
  dimensionInFlight.clear()
  resolvedBannerByAnimeId.clear()
  liveBannerByAnimeId.clear()
  prefetchInFlight.clear()
  diskBootstrapStarted = true
  diskBootstrapDone = true
  diskBootstrapPromise = null
  notifyBannerListeners()
}

/** Invalidate a broken persisted banner URL (e.g. host 404 after disk cache)
 *  so the active hook immediately re-probes and persists a fallback winner. */
export function invalidateResolvedHeroBanner(anilistId: number | null | undefined, failedUrl?: string | null): void {
  let changed = false
  if (failedUrl && dimensionCache.get(failedUrl) !== null) {
    dimensionCache.set(failedUrl, null)
    changed = true
  }
  if (anilistId != null && (!failedUrl || resolvedBannerByAnimeId.get(anilistId) === failedUrl)) {
    if (resolvedBannerByAnimeId.delete(anilistId)) {
      changed = true
    }
  }
  if (anilistId != null && (!failedUrl || liveBannerByAnimeId.get(anilistId) === failedUrl)) {
    if (liveBannerByAnimeId.delete(anilistId)) {
      changed = true
    }
  }
  if (changed) notifyBannerListeners()
}

/** Read synchronously cached resolved banner for an anime ID if known. */
export function getCachedResolvedHeroBanner(anilistId?: number | null): string | undefined {
  if (anilistId == null) return undefined
  return resolvedBannerByAnimeId.get(anilistId)
}

/**
 * Reactive reader for consumers outside the hero card (such as the translucent
 * Navbar glass strip) so their backdrop always matches the resolved hero banner
 * cleanly instead of flashing a mismatched unprobed strip.
 */
export function useActiveHeroBannerUrl(anilistId?: number | null, fallbackUrl?: string | null): string | null {
  const [, setTick] = useState(0)
  useEffect(() => {
    const notify = () => setTick((t) => t + 1)
    activeBannerSubscribers.add(notify)
    if (!diskBootstrapDone) ensureDiskBootstrap()
    return () => {
      activeBannerSubscribers.delete(notify)
    }
  }, [])
  if (anilistId == null) return fallbackUrl ?? null
  if (liveBannerByAnimeId.has(anilistId)) {
    return liveBannerByAnimeId.get(anilistId) ?? fallbackUrl ?? null
  }
  return resolvedBannerByAnimeId.get(anilistId) ?? null
}

/**
 * Deduplicate raw candidate lists while preserving their semantic scope and
 * relative order. Notice if the same URL appears as both season and series,
 * the earlier entry keeps precedence.
 */
export function buildHeroBannerCandidates(
  seasonUrls: (string | null | undefined)[],
  seriesUrls: (string | null | undefined)[],
): HeroBannerCandidate[] {
  const seen = new Set<string>()
  const result: HeroBannerCandidate[] = []
  let order = 0

  for (const raw of seasonUrls) {
    const url = typeof raw === 'string' ? raw.trim() : ''
    if (!url || seen.has(url)) continue
    seen.add(url)
    result.push({ url, scope: 'season', order: order++ })
  }
  for (const raw of seriesUrls) {
    const url = typeof raw === 'string' ? raw.trim() : ''
    if (!url || seen.has(url)) continue
    seen.add(url)
    result.push({ url, scope: 'series', order: order++ })
  }
  return result
}

function isWidescreenHd(dim: BannerDimensions): boolean {
  return (
    dim.h >= MIN_HD_BANNER_HEIGHT &&
    dim.w >= MIN_HD_BANNER_WIDTH &&
    dim.w / dim.h >= MIN_WIDESCREEN_ASPECT
  )
}

/**
 * Unified banner selector used by both Home and AnimeDetailView:
 *   1. True widescreen HD (>=680px tall, >=1200px wide, aspect >= 1.6)
 *      per-season artwork (e.g. Kitsu 1080p/3K/4K seasonal coverImage or HD
 *      AniList movie/season banner). Excludes boxy 4:3 illustrations.
 *   2. True widescreen HD franchise backdrop (Metahub 1080p/4K or TVDB Fanart)
 *      so tall heroes never upscale 400px thin strips or crop 4:3 posters.
 *   3. Widescreen fallback (>=1.5 ratio), then any valid landscape candidate.
 */
export function selectBestHeroBanner(
  candidates: HeroBannerCandidate[],
  dimensionsByUrl: Map<string, BannerDimensions | null>,
): string | null {
  const valid = candidates
    .map((candidate) => ({ candidate, dim: dimensionsByUrl.get(candidate.url) ?? null }))
    .filter((entry): entry is { candidate: HeroBannerCandidate; dim: BannerDimensions } => {
      if (!entry.dim) return false
      return (
        entry.dim.w >= MIN_USABLE_WIDTH &&
        entry.dim.h >= MIN_USABLE_HEIGHT &&
        entry.dim.w >= entry.dim.h
      )
    })

  if (valid.length === 0) return null

  const seasonHd = valid
    .filter(({ candidate, dim }) => candidate.scope === 'season' && isWidescreenHd(dim))
    .sort((a, b) => a.candidate.order - b.candidate.order)
  if (seasonHd.length > 0) return seasonHd[0].candidate.url

  const seriesHd = valid
    .filter(({ candidate, dim }) => candidate.scope === 'series' && isWidescreenHd(dim))
    .sort((a, b) => a.candidate.order - b.candidate.order)
  if (seriesHd.length > 0) return seriesHd[0].candidate.url

  // Fallback: prefer true wide crops (ratio >= 1.5) over boxy 4:3 covers, then taller height.
  valid.sort((a, b) => {
    const aWide = a.dim.w / a.dim.h >= 1.5 ? 1 : 0
    const bWide = b.dim.w / b.dim.h >= 1.5 ? 1 : 0
    if (aWide !== bWide) return bWide - aWide
    const heightDiff = b.dim.h - a.dim.h
    if (Math.abs(heightDiff) >= 80) return heightDiff
    if (a.candidate.scope !== b.candidate.scope) {
      return a.candidate.scope === 'season' ? -1 : 1
    }
    return a.candidate.order - b.candidate.order
  })
  return valid[0].candidate.url
}

function acquireProbeHandle(url: string): { promise: Promise<ProbeResult>; release: () => void } {
  if (dimensionCache.has(url)) {
    return {
      promise: Promise.resolve({ dim: dimensionCache.get(url) ?? null, timedOut: false }),
      release: () => {},
    }
  }
  const existing = dimensionInFlight.get(url)
  if (existing) {
    existing.refCount++
    let released = false
    return {
      promise: existing.promise,
      release: () => {
        if (released) return
        released = true
        existing.refCount = Math.max(0, existing.refCount - 1)
        if (existing.refCount === 0) existing.abortIfUnused()
      },
    }
  }

  let abortFn = () => {}
  const promise = new Promise<ProbeResult>((resolve) => {
    if (typeof Image === 'undefined') {
      resolve({ dim: null, timedOut: false })
      return
    }
    let done = false
    const img = new Image()
    const finish = (dim: BannerDimensions | null, timedOut: boolean, cacheResult: boolean) => {
      if (done) return
      done = true
      window.clearTimeout(timer)
      if (dimensionInFlight.get(url)?.promise === promise) {
        dimensionInFlight.delete(url)
      }
      // Only cache definitive results (loaded or explicit 404); transient
      // startup timeouts or canceled probes must never blacklist an HD host.
      if (cacheResult && !timedOut) {
        dimensionCache.set(url, dim)
      }
      resolve({ dim, timedOut })
    }
    abortFn = () => {
      if (done) return
      img.onload = null
      img.onerror = null
      img.src = ''
      finish(null, true, false)
    }
    const timer = window.setTimeout(() => finish(null, true, false), PROBE_TIMEOUT_MS)
    img.onload = () => {
      const w = img.naturalWidth
      const h = img.naturalHeight
      if (w > 0 && h > 0) {
        finish({ w, h }, false, true)
      } else {
        finish(null, false, true)
      }
    }
    img.onerror = () => finish(null, false, true)
    img.src = url
  })

  const entry: SharedProbeEntry = {
    promise,
    refCount: 1,
    abortIfUnused: abortFn,
  }
  dimensionInFlight.set(url, entry)

  let released = false
  return {
    promise,
    release: () => {
      if (released) return
      released = true
      entry.refCount = Math.max(0, entry.refCount - 1)
      if (entry.refCount === 0) entry.abortIfUnused()
    },
  }
}

function isUsableHdBanner(dim: BannerDimensions | null | undefined): dim is BannerDimensions {
  return Boolean(
    dim &&
      dim.w >= MIN_USABLE_WIDTH &&
      dim.h >= MIN_USABLE_HEIGHT &&
      dim.w >= dim.h &&
      isWidescreenHd(dim),
  )
}

export interface SmartBannerResolution {
  winner: string | null
  winnerIsClean: boolean
}

export type CandidateProbeFn = (url: string) => { promise: Promise<ProbeResult>; release: () => void }

/**
 * Staged early-exit candidate resolver: probes at most 2 candidates at a time
 * in priority order (staggered to avoid saturating slow connections), and
 * resolves immediately once the highest-priority valid HD widescreen banner lands.
 */
export async function probeCandidatesSmart(
  candidates: HeroBannerCandidate[],
  options?: {
    probeFn?: CandidateProbeFn
    staggerMs?: number
    maxConcurrent?: number
    isCancelled?: () => boolean
  },
): Promise<SmartBannerResolution> {
  if (candidates.length === 0) return { winner: null, winnerIsClean: false }

  const ordered = [...candidates].sort((a, b) => {
    if (a.scope !== b.scope) return a.scope === 'season' ? -1 : 1
    return a.order - b.order
  })
  const probeFn = options?.probeFn ?? acquireProbeHandle
  const staggerMs = options?.staggerMs ?? 300
  const maxConcurrent = Math.max(1, options?.maxConcurrent ?? 2)

  const settled: Array<ProbeResult | null> = new Array(ordered.length).fill(null)
  const releases: Array<(() => void) | null> = new Array(ordered.length).fill(null)

  for (let i = 0; i < ordered.length; i++) {
    if (dimensionCache.has(ordered[i].url)) {
      settled[i] = { dim: dimensionCache.get(ordered[i].url) ?? null, timedOut: false }
    }
  }

  const findEarlyWinnerIndex = (): number => {
    for (let i = 0; i < ordered.length; i++) {
      const entry = settled[i]
      if (!entry || entry.timedOut) return -1
      if (isUsableHdBanner(entry.dim)) return i
    }
    return -1
  }

  const initialWinnerIdx = findEarlyWinnerIndex()
  if (initialWinnerIdx >= 0) {
    return { winner: ordered[initialWinnerIdx].url, winnerIsClean: true }
  }
  if (settled.every((entry) => entry !== null)) {
    const dimMap = new Map<string, BannerDimensions | null>(
      ordered.map((c, idx) => [c.url, settled[idx]?.dim ?? null]),
    )
    const winner = selectBestHeroBanner(ordered, dimMap)
    const winnerDim = winner ? dimMap.get(winner) ?? null : null
    return { winner, winnerIsClean: Boolean(winner && isUsableHdBanner(winnerDim)) }
  }

  return new Promise<SmartBannerResolution>((resolve) => {
    let finished = false
    let inFlightCount = 0
    let nextToStart = 0
    let lastStartedAt = 0
    let staggerTimer: ReturnType<typeof setTimeout> | null = null

    const clearStagger = () => {
      if (staggerTimer != null) {
        clearTimeout(staggerTimer)
        staggerTimer = null
      }
    }

    const releaseRemainingAfter = (cutoffIndex: number) => {
      for (let j = cutoffIndex + 1; j < releases.length; j++) {
        releases[j]?.()
        releases[j] = null
      }
    }

    const finishWith = (result: SmartBannerResolution, cutoffIndex: number) => {
      if (finished) return
      finished = true
      clearStagger()
      releaseRemainingAfter(cutoffIndex)
      resolve(result)
    }

    const firstSettledHdIndex = (): number => {
      for (let i = 0; i < ordered.length; i++) {
        if (isUsableHdBanner(settled[i]?.dim)) return i
      }
      return ordered.length
    }

    const evaluate = () => {
      if (finished) return
      if (options?.isCancelled?.()) {
        finishWith({ winner: null, winnerIsClean: false }, -1)
        return
      }

      const earlyIdx = findEarlyWinnerIndex()
      if (earlyIdx >= 0) {
        finishWith({ winner: ordered[earlyIdx].url, winnerIsClean: true }, earlyIdx)
        return
      }

      const hdCutoff = firstSettledHdIndex()
      const allRelevantSettled = settled.slice(0, hdCutoff).every((entry) => entry !== null)
      if (allRelevantSettled) {
        const timedOutUrls = new Set<string>()
        const dimMap = new Map<string, BannerDimensions | null>()
        for (let i = 0; i < hdCutoff; i++) {
          const entry = settled[i]
          if (entry?.timedOut) timedOutUrls.add(ordered[i].url)
          dimMap.set(ordered[i].url, entry?.dim ?? null)
        }
        if (hdCutoff < ordered.length && settled[hdCutoff]) {
          dimMap.set(ordered[hdCutoff].url, settled[hdCutoff]!.dim)
        }
        const winner = selectBestHeroBanner(ordered.slice(0, Math.min(ordered.length, hdCutoff + 1)), dimMap)
        const winnerDim = winner ? dimMap.get(winner) ?? null : null
        const winnerCandidate = winner ? ordered.find((c) => c.url === winner) ?? null : null
        const higherSeasonTimedOut = Boolean(
          winnerCandidate &&
            ordered.some(
              (c) => timedOutUrls.has(c.url) && c.scope === 'season' && c.order < winnerCandidate.order,
            ),
        )
        const winnerIsClean = Boolean(
          winner &&
            isUsableHdBanner(winnerDim) &&
            !higherSeasonTimedOut,
        )
        finishWith({ winner, winnerIsClean }, hdCutoff)
        return
      }

      pump()
    }

    const launchIndex = (idx: number) => {
      inFlightCount++
      lastStartedAt = Date.now()
      const handle = probeFn(ordered[idx].url)
      releases[idx] = handle.release
      void handle.promise.then((res) => {
        releases[idx] = null
        inFlightCount = Math.max(0, inFlightCount - 1)
        if (finished) return
        settled[idx] = res
        if (inFlightCount === 0) clearStagger()
        evaluate()
      })
    }

    const pump = () => {
      if (finished) return
      if (options?.isCancelled?.()) {
        finishWith({ winner: null, winnerIsClean: false }, -1)
        return
      }
      const hdCutoff = firstSettledHdIndex()
      if (hdCutoff < ordered.length) {
        releaseRemainingAfter(hdCutoff)
      }
      while (!finished && inFlightCount < maxConcurrent && nextToStart < hdCutoff) {
        const idx = nextToStart
        if (settled[idx] !== null) {
          nextToStart++
          continue
        }
        const elapsed = Date.now() - lastStartedAt
        if (inFlightCount > 0 && staggerMs > 0 && elapsed < staggerMs) {
          if (staggerTimer == null) {
            staggerTimer = setTimeout(() => {
              staggerTimer = null
              pump()
            }, staggerMs - elapsed)
          }
          break
        }
        nextToStart++
        launchIndex(idx)
      }
    }

    pump()
  })
}

interface UseResolvedHeroBannerParams {
  anilistId?: number | null
  settled: boolean
  candidates: HeroBannerCandidate[]
}

interface ResolvedHeroBannerResult {
  bannerUrl: string | null
  ready: boolean
}

/**
 * Shared hero banner hook used by Home (`UpNextWidget`) and Card (`AnimeDetailView`).
 * Reads from the disk-persisted `hero_banners_v1.json` cache at startup (~1 ms)
 * so cached banners appear immediately on every restart without probing or
 * flipping between sources. Cold visits probe once cleanly and persist the winner.
 */
export function useResolvedHeroBanner({
  anilistId,
  settled,
  candidates,
}: UseResolvedHeroBannerParams): ResolvedHeroBannerResult {
  const candidatesKey = useMemo(
    () => candidates.map((c) => `${c.scope}:${c.url}`).join('|'),
    [candidates],
  )
  const [cacheTick, setCacheTick] = useState(cacheRevision)

  useEffect(() => {
    const notify = () => setCacheTick(cacheRevision)
    cacheListeners.add(notify)
    if (!diskBootstrapDone) ensureDiskBootstrap()
    if (cacheRevision !== cacheTick) notify()
    return () => {
      cacheListeners.delete(notify)
    }
  }, [cacheTick])

  const cachedUrl = anilistId != null ? resolvedBannerByAnimeId.get(anilistId) : undefined

  const [resolvedState, setResolvedState] = useState<{
    anilistId: number | null | undefined
    key: string
    cacheTick: number
    url: string | null
  } | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    // Wait until disk cache is read (~1-2 ms) before running cold probes.
    if (!diskBootstrapDone && typeof window !== 'undefined' && typeof window.electronAPI?.getCachedHeroBanners === 'function') return
    // Already persisted on disk / resolved in RAM: reuse immediately without re-probing.
    if (anilistId != null && resolvedBannerByAnimeId.has(anilistId)) return
    if (!settled) return
    if (candidates.length === 0) {
      if (anilistId != null && (!liveBannerByAnimeId.has(anilistId) || liveBannerByAnimeId.get(anilistId) !== null)) {
        liveBannerByAnimeId.set(anilistId, null)
        notifyActiveBannerSubscribers()
      }
      setResolvedState({ anilistId, key: candidatesKey, cacheTick, url: null })
      return
    }

    let cancelled = false
    const snapshotCandidates = candidates
    const snapshotKey = candidatesKey
    const snapshotId = anilistId
    const snapshotTick = cacheTick

    void probeCandidatesSmart(snapshotCandidates, {
      isCancelled: () => cancelled || !mountedRef.current,
    }).then(({ winner, winnerIsClean }) => {
      if (cancelled || !mountedRef.current) return
      if (snapshotId != null && winner && winnerIsClean) {
        resolvedBannerByAnimeId.set(snapshotId, winner)
        void window.electronAPI?.saveCachedHeroBanner?.(snapshotId, winner).catch(() => {})
      }
      if (snapshotId != null && (!liveBannerByAnimeId.has(snapshotId) || liveBannerByAnimeId.get(snapshotId) !== winner)) {
        liveBannerByAnimeId.set(snapshotId, winner)
        notifyActiveBannerSubscribers()
      }
      setResolvedState({ anilistId: snapshotId, key: snapshotKey, cacheTick: snapshotTick, url: winner })
    })

    return () => {
      cancelled = true
    }
  }, [anilistId, settled, candidatesKey, candidates, cachedUrl, cacheTick])

  if (typeof window === 'undefined') {
    return { bannerUrl: candidates[0]?.url ?? null, ready: Boolean(candidates[0]?.url) }
  }

  if (cachedUrl !== undefined) {
    return { bannerUrl: cachedUrl, ready: true }
  }

  if (
    resolvedState &&
    resolvedState.anilistId === anilistId &&
    resolvedState.key === candidatesKey &&
    resolvedState.cacheTick === cacheTick
  ) {
    return { bannerUrl: resolvedState.url, ready: true }
  }

  if (resolvedState && resolvedState.anilistId === anilistId && resolvedState.url) {
    return { bannerUrl: resolvedState.url, ready: false }
  }

  if (anilistId != null) {
    const liveUrl = liveBannerByAnimeId.get(anilistId)
    if (liveUrl) {
      return { bannerUrl: liveUrl, ready: false }
    }
  }

  return { bannerUrl: null, ready: false }
}

/**
 * Resolves and caches the best widescreen HD banner for `anilistId` ahead of
 * time (used by multi-slide hero carousels so switching to any slide renders
 * its winning banner in 0 ms without probing on demand).
 */
export async function prefetchHeroBanner(
  anilistId: number,
  candidates: HeroBannerCandidate[],
): Promise<string | null> {
  if (!Number.isInteger(anilistId) || anilistId <= 0 || typeof window === 'undefined') {
    return candidates[0]?.url ?? null
  }
  await ensureDiskBootstrap()
  const existing = resolvedBannerByAnimeId.get(anilistId)
  if (existing !== undefined) {
    return existing
  }
  if (candidates.length === 0) return null

  const inflightKey = `${anilistId}:${candidates.map((c) => `${c.scope}:${c.url}`).join('|')}`
  const running = prefetchInFlight.get(inflightKey)
  if (running) return running

  const task = (async () => {
    try {
      const { winner, winnerIsClean } = await probeCandidatesSmart(candidates)
      if (winner && winnerIsClean) {
        resolvedBannerByAnimeId.set(anilistId, winner)
        void window.electronAPI?.saveCachedHeroBanner?.(anilistId, winner).catch(() => {})
      }
      if (!liveBannerByAnimeId.has(anilistId) || liveBannerByAnimeId.get(anilistId) !== winner) {
        liveBannerByAnimeId.set(anilistId, winner)
      }
      notifyBannerListeners()
      return winner
    } finally {
      prefetchInFlight.delete(inflightKey)
    }
  })()

  prefetchInFlight.set(inflightKey, task)
  return task
}
