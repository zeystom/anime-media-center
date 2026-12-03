import { useCallback, useEffect, useRef, useState } from 'react'
import type { AiringEntry, CatalogItem, CatalogStudio, CatalogTrailer, GenrePickRail } from '../types'
import { resolveAnimeTitle } from '../utils/title'

/**
 * Normalized rail/card item shared by catalog rails, the airing schedule and
 * catalog search. Optional fields degrade gracefully so cards can render
 * partial data without special cases.
 */
export interface RailItem {
  anilistId: number
  idMal?: number | null
  title: string
  posterUrl: string | null
  coverColor?: string | null
  bannerUrl?: string | null
  trailer?: CatalogTrailer | null
  description?: string | null
  dubLanguages?: string[] | null
  averageScore?: number | null
  episodesCount?: number | null
  durationMinutes?: number | null
  format?: string
  status?: string
  isAdult?: boolean
  genres?: string[]
  studios?: string[]
  studioDetails?: CatalogStudio[]
  season?: string | null
  seasonYear?: number | null
  airingAt?: number | null
  airingEpisode?: number | null
  rawTitle?: { english: string | null; romaji: string | null; native: string | null }
  synonyms?: string[]
}

export type CatalogSection = 'trending' | 'season' | 'justAired' | 'allTime' | 'airingToday' | 'recommended'

interface CatalogSectionState {
  items: RailItem[]
  loading: boolean
  error: string | null
  refresh: () => void
}

interface AiringScheduleState {
  entries: AiringEntry[]
  loading: boolean
  error: string | null
  refresh: () => void
}

interface CatalogSearchState {
  results: RailItem[]
  loading: boolean
}

interface GenrePicksState {
  rails: { genre: string; items: RailItem[] }[]
  loading: boolean
  error: string | null
}

const DEFAULT_SEARCH_DEBOUNCE_MS = 300

function toErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message
  if (typeof err === 'string' && err) return err
  return 'Something went wrong while loading the catalog'
}

/**
 * Converts a catalog list/search result (CatalogItem) or an airing schedule
 * entry (AiringEntry) into the shared RailItem shape. The two are told apart
 * structurally: AiringEntry carries a top-level `airingAt` unix timestamp
 * while CatalogItem nests its airing info under `nextAiringEpisode`.
 */
export function toRailItem(item: CatalogItem | AiringEntry): RailItem {
  if ('airingAt' in item) {
    const entry = item
    return {
      anilistId: entry.anilistId,
      title: entry.title,
      posterUrl: entry.posterUrl,
      coverColor: entry.coverColor ?? null,
      bannerUrl: entry.bannerUrl ?? null,
      airingAt: entry.airingAt,
      airingEpisode: entry.episode ?? undefined,
    }
  }
  const catalog = item
  const resolvedTitle = resolveAnimeTitle(catalog.title, catalog.synonyms, 'english')
  return {
    anilistId: catalog.anilistId,
    idMal: catalog.idMal,
    title: resolvedTitle,
    posterUrl: catalog.posterUrl,
    coverColor: catalog.coverColor ?? null,
    bannerUrl: catalog.bannerUrl,
    trailer: catalog.trailer ?? null,
    description: catalog.description ?? null,
    dubLanguages: catalog.dubLanguages ?? null,
    averageScore: catalog.averageScore,
    episodesCount: catalog.episodesCount,
    durationMinutes: catalog.durationMinutes ?? null,
    format: catalog.format ?? undefined,
    status: catalog.status ?? undefined,
    isAdult: catalog.isAdult,
    genres: catalog.genres,
    studios: catalog.studios,
    studioDetails: catalog.studioDetails,
    season: catalog.season ?? null,
    seasonYear: catalog.seasonYear ?? catalog.startDate?.year ?? null,
    airingAt: catalog.nextAiringEpisode ? catalog.nextAiringEpisode.airingAt : null,
    airingEpisode: catalog.nextAiringEpisode ? catalog.nextAiringEpisode.episode : null,
    rawTitle: catalog.title,
    synonyms: catalog.synonyms,
  }
}

/**
 * Filters the current week's schedule down to entries airing within TODAY's
 * local calendar day (unix seconds, inclusive start / exclusive end), keeping
 * only the earliest airing per anilistId, sorted by airing time.
 */
function pickAiringToday(entries: AiringEntry[]): RailItem[] {
  const now = new Date()
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const from = Math.floor(dayStart.getTime() / 1000)
  const to = from + 24 * 60 * 60

  const earliestByAnime = new Map<number, AiringEntry>()
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry.airingAt !== 'number' || !Number.isFinite(entry.airingAt)) continue
    if (entry.airingAt < from || entry.airingAt >= to) continue
    const existing = earliestByAnime.get(entry.anilistId)
    if (!existing || entry.airingAt < existing.airingAt) {
      earliestByAnime.set(entry.anilistId, entry)
    }
  }

  return Array.from(earliestByAnime.values())
    .sort((a, b) => a.airingAt - b.airingAt)
    .map(toRailItem)
}

async function fetchSectionItems(section: CatalogSection): Promise<RailItem[]> {
  if (!window.electronAPI) return []
  switch (section) {
    case 'trending':
      return (await window.electronAPI.getCatalogTrending()).map(toRailItem)
    case 'season':
      return (await window.electronAPI.getCatalogSeason()).map(toRailItem)
    case 'justAired':
      return (await window.electronAPI.getCatalogJustAired()).map(toRailItem)
    case 'allTime':
      return (await window.electronAPI.getCatalogAllTime()).map(toRailItem)
    case 'recommended':
      // No explicit seeds: the main process derives personal seeds from the
      // user library.
      return (await window.electronAPI.getCatalogRecommendations()).map(toRailItem)
    case 'airingToday':
      return pickAiringToday(await window.electronAPI.getAiringSchedule(0))
    default:
      return []
  }
}

/**
 * Loads one catalog rail section. Never throws: failures set `error` and
 * empty the rail. `refresh` re-fetches the same section.
 */
export function useCatalogSection(section: CatalogSection, enabled = true): CatalogSectionState {
  const [items, setItems] = useState<RailItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [refreshTick, setRefreshTick] = useState(0)
  const hasItemsRef = useRef(false)
  const silentRefreshRef = useRef(false)
  const retryCountRef = useRef(0)

  useEffect(() => {
    retryCountRef.current = 0
  }, [section, enabled])

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    let retryTimer: number | null = null
    const silent = silentRefreshRef.current && hasItemsRef.current
    silentRefreshRef.current = false
    const load = async () => {
      if (!silent) setLoading(true)
      setError(null)
      let failed = false
      let next: RailItem[] = []
      try {
        next = await fetchSectionItems(section)
        if (!cancelled) {
          hasItemsRef.current = next.length > 0
          setItems(next)
          if (next.length > 0) retryCountRef.current = 0
        }
      } catch (err) {
        failed = true
        if (!cancelled) {
          if (!silent) {
            hasItemsRef.current = false
            setItems([])
          }
          setError(toErrorMessage(err))
        }
      } finally {
        if (!cancelled) {
          setLoading(false)
          if (
            section !== 'recommended' &&
            (failed || next.length === 0) &&
            window.electronAPI &&
            retryCountRef.current < 1
          ) {
            retryCountRef.current += 1
            retryTimer = window.setTimeout(() => {
              if (!cancelled) {
                silentRefreshRef.current = hasItemsRef.current
                setRefreshTick((t) => t + 1)
              }
            }, 5000)
          }
        }
      }
    }
    load()
    return () => {
      cancelled = true
      if (retryTimer != null) window.clearTimeout(retryTimer)
    }
  }, [section, enabled, refreshTick])

  useEffect(() => {
    if (!enabled || section === 'recommended') return
    const unsub = window.electronAPI?.onCatalogUpdated?.((event) => {
      const matches =
        event.section === section ||
        (section === 'airingToday' && event.section === 'schedule' && (event.weekOffset == null || event.weekOffset === 0))
      if (!matches) return
      silentRefreshRef.current = hasItemsRef.current
      setRefreshTick((t) => t + 1)
    })
    return () => unsub?.()
  }, [enabled, section])

  useEffect(() => {
    if (!enabled || section === 'recommended') return
    const onOnline = () => {
      if (hasItemsRef.current) return
      retryCountRef.current = 0
      silentRefreshRef.current = false
      setRefreshTick((t) => t + 1)
    }
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
  }, [enabled, section])

  const refresh = useCallback(() => {
    retryCountRef.current = 0
    silentRefreshRef.current = hasItemsRef.current
    setRefreshTick((t) => t + 1)
  }, [])

  return { items, loading, error, refresh }
}

/** Loads the home genre rails; the main process persists a three-day snapshot. */
export function useGenrePicks(enabled = true): GenrePicksState {
  const [rails, setRails] = useState<GenrePicksState['rails']>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [refreshTick, setRefreshTick] = useState(0)
  const hasRailsRef = useRef(false)
  const silentRefreshRef = useRef(false)
  const retryCountRef = useRef(0)

  useEffect(() => {
    retryCountRef.current = 0
  }, [enabled])

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    let retryTimer: number | null = null
    const silent = silentRefreshRef.current && hasRailsRef.current
    silentRefreshRef.current = false
    const load = async () => {
      if (!silent) setLoading(true)
      setError(null)
      let failed = false
      let mapped: GenrePicksState['rails'] = []
      try {
        const data: GenrePickRail[] = window.electronAPI ? await window.electronAPI.getCatalogGenrePicks() : []
        mapped = (Array.isArray(data) ? data : []).map((rail) => ({
          genre: rail.genre,
          items: (Array.isArray(rail.items) ? rail.items : []).map(toRailItem),
        }))
        if (!cancelled) {
          hasRailsRef.current = mapped.some((rail) => rail.items.length > 0)
          setRails(mapped)
          if (hasRailsRef.current) retryCountRef.current = 0
        }
      } catch (err) {
        failed = true
        if (!cancelled) {
          if (!silent) {
            hasRailsRef.current = false
            setRails([])
          }
          setError(toErrorMessage(err))
        }
      } finally {
        if (!cancelled) {
          setLoading(false)
          const hasAnyItems = mapped.some((rail) => rail.items.length > 0)
          if ((failed || !hasAnyItems) && window.electronAPI && retryCountRef.current < 1) {
            retryCountRef.current += 1
            retryTimer = window.setTimeout(() => {
              if (!cancelled) {
                silentRefreshRef.current = hasRailsRef.current
                setRefreshTick((t) => t + 1)
              }
            }, 5000)
          }
        }
      }
    }
    load()
    return () => {
      cancelled = true
      if (retryTimer != null) window.clearTimeout(retryTimer)
    }
  }, [enabled, refreshTick])

  useEffect(() => {
    if (!enabled) return
    const unsub = window.electronAPI?.onCatalogUpdated?.((event) => {
      if (event.section !== 'genrePicks') return
      silentRefreshRef.current = hasRailsRef.current
      setRefreshTick((t) => t + 1)
    })
    return () => unsub?.()
  }, [enabled])

  useEffect(() => {
    if (!enabled) return
    const onOnline = () => {
      if (hasRailsRef.current) return
      retryCountRef.current = 0
      silentRefreshRef.current = false
      setRefreshTick((t) => t + 1)
    }
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
  }, [enabled])

  return { rails, loading, error }
}

/**
 * Airing schedule entries for the calendar week (Monday-Sunday, local time)
 * `weekOffset` weeks from the current one. Never throws: failures set `error`
 * and empty the list. `refresh` re-fetches.
 */
export function useAiringSchedule(weekOffset?: number): AiringScheduleState {
  const offset = weekOffset ?? 0
  const [entries, setEntries] = useState<AiringEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [refreshTick, setRefreshTick] = useState(0)
  const hasEntriesRef = useRef(false)
  const silentRefreshRef = useRef(false)
  const retryCountRef = useRef(0)
  const prevOffsetRef = useRef(offset)

  if (prevOffsetRef.current !== offset) {
    prevOffsetRef.current = offset
    hasEntriesRef.current = false
    silentRefreshRef.current = false
    retryCountRef.current = 0
  }

  useEffect(() => {
    let cancelled = false
    let retryTimer: number | null = null
    const silent = silentRefreshRef.current && hasEntriesRef.current
    silentRefreshRef.current = false
    const load = async () => {
      if (!silent) setLoading(true)
      setError(null)
      let failed = false
      let next: AiringEntry[] = []
      try {
        if (!window.electronAPI) {
          hasEntriesRef.current = false
          setEntries([])
        } else {
          const data = await window.electronAPI.getAiringSchedule(offset)
          next = Array.isArray(data) ? data : []
          if (!cancelled) {
            hasEntriesRef.current = next.length > 0
            setEntries(next)
            if (next.length > 0) retryCountRef.current = 0
          }
        }
      } catch (err) {
        failed = true
        if (!cancelled) {
          if (!silent) {
            hasEntriesRef.current = false
            setEntries([])
          }
          setError(toErrorMessage(err))
        }
      } finally {
        if (!cancelled) {
          setLoading(false)
          if ((failed || next.length === 0) && window.electronAPI && retryCountRef.current < 2) {
            const delayMs = retryCountRef.current === 0 ? 4000 : 10000
            retryCountRef.current += 1
            retryTimer = window.setTimeout(() => {
              if (!cancelled) {
                silentRefreshRef.current = hasEntriesRef.current
                setRefreshTick((t) => t + 1)
              }
            }, delayMs)
          }
        }
      }
    }
    load()
    return () => {
      cancelled = true
      if (retryTimer != null) window.clearTimeout(retryTimer)
    }
  }, [offset, refreshTick])

  useEffect(() => {
    const unsub = window.electronAPI?.onCatalogUpdated?.((event) => {
      if (event.section !== 'schedule') return
      if (event.weekOffset != null && event.weekOffset !== offset) return
      silentRefreshRef.current = hasEntriesRef.current
      setRefreshTick((t) => t + 1)
    })
    return () => unsub?.()
  }, [offset])

  useEffect(() => {
    const onOnline = () => {
      if (hasEntriesRef.current) return
      retryCountRef.current = 0
      silentRefreshRef.current = false
      setRefreshTick((t) => t + 1)
    }
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
  }, [])

  const refresh = useCallback(() => {
    retryCountRef.current = 0
    silentRefreshRef.current = hasEntriesRef.current
    setRefreshTick((t) => t + 1)
  }, [])

  return { entries, loading, error, refresh }
}

/**
 * Debounced catalog search. An empty/whitespace query clears the results and
 * is never sent over IPC. Search failures degrade to an empty result set
 * (no error state per contract, loading still settles to false).
 */
export function useCatalogSearch(query: string, debounceMs?: number): CatalogSearchState {
  const [results, setResults] = useState<RailItem[]>([])
  const [loading, setLoading] = useState(false)
  const delay =
    typeof debounceMs === 'number' && Number.isFinite(debounceMs) && debounceMs >= 0
      ? debounceMs
      : DEFAULT_SEARCH_DEBOUNCE_MS

  useEffect(() => {
    const trimmed = (query || '').trim()
    if (!trimmed) {
      setResults([])
      setLoading(false)
      return
    }

    let cancelled = false
    setLoading(true)
    const timer = setTimeout(async () => {
      try {
        if (!window.electronAPI) {
          if (!cancelled) setResults([])
          return
        }
        const data = await window.electronAPI.searchCatalog(trimmed)
        if (!cancelled) setResults((Array.isArray(data) ? data : []).map(toRailItem))
      } catch {
        if (!cancelled) setResults([])
      } finally {
        if (!cancelled) setLoading(false)
      }
    }, delay)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [query, delay])

  return { results, loading }
}
