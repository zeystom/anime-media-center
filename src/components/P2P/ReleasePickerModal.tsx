/**
 * ReleasePickerModal: searches the user's own RSS/Torznab indexers for a given
 * anime title (optionally scoped to a single episode) and shows the ranked
 * results. Purely a picker — the parent performs addDownload via onPicked and
 * owns toasts / library refresh.
 *
 * Results area is a small state machine driven by the per-provider reports
 * from ReleaseSearchResponse: loading skeleton -> no indexers (amber) ->
 * every provider failed (red card + query editor) -> some ok but zero results
 * (query editor + hint) -> results list (+ amber strip when some providers
 * failed). The query editor lets the user fix the search string and re-run
 * with queryOverride when a tracker finds nothing.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Download,
  Info,
  Package,
  Search,
  X,
} from 'lucide-react'
import type { FranchiseSeasonEntry, ProviderReport, ReleaseSearchResult } from '../../types'
import type { ParsedRelease } from '../../lib/releaseParser/types.ts'
import { formatEpisodeNumberPart, parseReleaseCore } from '../../lib/releaseParser/regexEngine.ts'
import {
  classifyRelease,
  computeLanguagePreferenceRank,
  detectSeasonFromTitle,
  getTorrentLanguageLabel,
  qualityRank,
  TORRENT_LANGUAGES,
  type ReleaseClassification,
  type ReleaseKind,
  type TorrentLanguageCode,
} from '../../lib/releaseParser/releaseClassification.ts'
import { formatFileSize } from '../../utils/format'
import { GlassSelect } from '../common/GlassSelect'

interface ReleasePickerModalProps {
  open: boolean
  /** Display title of the anime to search for. */
  title: string
  anilistId: number | null
  mediaFormat?: string | null
  season?: number | null
  part?: number | null
  /** null = whole season / pack. */
  episode?: number | null
  /** Episode count of the season when known — extra context for the search. */
  episodeCount?: number | null
  episodeDurationMinutes?: number | null
  /** Alternative titles (romaji/english) tried alongside the main query. */
  aliases?: string[]
  franchiseSeasons?: FranchiseSeasonEntry[]
  preferredAudioLanguages?: string[]
  preferredSubtitleLanguages?: string[]
  onCancel: () => void
  onPicked: (result: ReleaseSearchResult) => void
}

const SKELETON_ROWS = 6
type ReleaseTab = 'all' | 'batches' | 'episodes'
type ReleaseTypeFilter = 'all' | ReleaseKind
type ReleaseLanguageFilter = 'all' | 'multi' | 'unknown' | TorrentLanguageCode

const RELEASE_TABS: Array<{ id: ReleaseTab; label: string }> = [
  { id: 'all', label: 'All Releases' },
  { id: 'batches', label: 'Batches' },
  { id: 'episodes', label: 'Episodes' },
]

const TAB_EMPTY_TEXT: Record<ReleaseTab, string> = {
  all: 'No releases match your filter',
  batches: 'No batches in results',
  episodes: 'No episodes in results',
}

interface ClassifiedRelease {
  result: ReleaseSearchResult
  parsed: ParsedRelease
  classification: ReleaseClassification
  kind: 'batch' | 'episode' | 'other'
}

/** Sky chip label for episode info: "EP 05" for a single, "E 01-12" for a range. */
/** Technical tags only; language and release kind are classified separately. */
function buildReleaseChips(parsed: ParsedRelease): Array<{ label: string; className: string }> {
  const chips: Array<{ label: string; className: string }> = []
  if (parsed.releaseGroup) {
    chips.push({
      label: parsed.releaseGroup,
      className: 'border border-indigo-400/30 bg-indigo-500/15 text-indigo-300',
    })
  }
  if (parsed.resolution) {
    chips.push({ label: parsed.resolution, className: 'bg-zinc-800 text-zinc-400' })
  }
  if (parsed.videoTerm) {
    chips.push({ label: parsed.videoTerm, className: 'bg-zinc-800 text-zinc-400' })
  }
  return chips.slice(0, 3)
}

interface LanguageBadgeItem {
  label: string
  tone: 'emerald' | 'sky' | 'violet' | 'amber'
  tooltip?: string
}

const BADGE_TONE_CLASSES: Record<LanguageBadgeItem['tone'], string> = {
  emerald: 'border border-emerald-400/30 bg-emerald-500/15 text-emerald-200',
  sky: 'border border-sky-400/25 bg-sky-500/15 text-sky-200',
  violet: 'border border-violet-400/25 bg-violet-500/15 text-violet-200',
  amber: 'border border-amber-400/25 bg-amber-500/10 text-amber-200',
}

function orderCodesByPreference(
  codes: TorrentLanguageCode[],
  preferences: string[],
): TorrentLanguageCode[] {
  const prefIndex = new Map(preferences.map((code, idx) => [code, idx]))
  return [...codes].sort((a, b) => {
    const idxA = prefIndex.get(a) ?? Number.MAX_SAFE_INTEGER
    const idxB = prefIndex.get(b) ?? Number.MAX_SAFE_INTEGER
    if (idxA !== idxB) return idxA - idxB
    return 0
  })
}

function buildLanguageBadges(
  classification: ReleaseClassification,
  preferredAudioLanguages: string[],
  preferredSubtitleLanguages: string[],
): LanguageBadgeItem[] {
  const badges: LanguageBadgeItem[] = []
  const prefAudioSet = new Set(preferredAudioLanguages)
  const prefSubSet = new Set(preferredSubtitleLanguages)

  if (classification.hasUnlistedMultiAudio) {
    badges.push({
      label: 'Multi-Audio (tracks unlisted)',
      tone: 'amber',
      tooltip: 'Tagged Multi-Audio, but exact audio tracks were not listed in the release details.',
    })
  } else if (classification.isMultiAudio || classification.audioLanguageCodes.length >= 3) {
    const ordered = orderCodesByPreference(classification.audioLanguageCodes, preferredAudioLanguages)
    const shown = ordered.slice(0, 3).map((c) => c.toUpperCase())
    const rest = ordered.length - shown.length
    const matched = ordered.some((c) => prefAudioSet.has(c))
    const summary = rest > 0 ? `${shown.join(', ')} +${rest}` : shown.join(', ')
    badges.push({
      label: `Multi-Audio (${summary})`,
      tone: matched ? 'emerald' : 'sky',
      tooltip: `Audio tracks: ${classification.audioLanguageCodes.map((c) => getTorrentLanguageLabel(c)).join(', ')}`,
    })
  } else {
    classification.audioLanguageCodes.forEach((code, idx) => {
      const matched = prefAudioSet.has(code)
      badges.push({
        label: classification.audioLabels[idx] || `${getTorrentLanguageLabel(code)} Audio`,
        tone: matched ? 'emerald' : code === 'en' ? 'sky' : code === 'ja' ? 'violet' : 'amber',
      })
    })
  }

  if (classification.hasDubtitles) {
    const matched = classification.subtitleLanguageCodes.some((c) => prefSubSet.has(c))
    badges.push({
      label: 'Dubtitles',
      tone: matched ? 'emerald' : 'sky',
      tooltip: 'Subtitles timed to the dub dialogue',
    })
  } else if (classification.hasUnlistedMultiSubs) {
    badges.push({
      label: 'Multi-Subs (tracks unlisted)',
      tone: 'amber',
      tooltip: 'Tagged Multi-Subs, but exact subtitle tracks were not listed in the release details.',
    })
  } else if (classification.subtitleLanguageCodes.length >= 3) {
    const ordered = orderCodesByPreference(classification.subtitleLanguageCodes, preferredSubtitleLanguages)
    const matchedCount = ordered.filter((c) => prefSubSet.has(c)).length
    const shownCount = matchedCount >= 3 ? 3 : 2
    const shown = ordered.slice(0, shownCount).map((c) => c.toUpperCase())
    const rest = ordered.length - shown.length
    const matched = matchedCount > 0
    const summary = rest > 0 ? `${shown.join(', ')} +${rest}` : shown.join(', ')
    badges.push({
      label: `Multi-Subs (${summary})`,
      tone: matched ? 'emerald' : 'violet',
      tooltip: `Subtitle tracks: ${classification.subtitleLanguageCodes.map((c) => getTorrentLanguageLabel(c)).join(', ')}`,
    })
  } else {
    classification.subtitleLanguageCodes.forEach((code, idx) => {
      const matched = prefSubSet.has(code)
      badges.push({
        label: classification.subtitleLabels[idx] || `${getTorrentLanguageLabel(code)} Subs`,
        tone: matched ? 'emerald' : 'violet',
      })
    })
  }

  return badges
}

const TYPE_FILTERS: Array<{ value: ReleaseTypeFilter; label: string }> = [
  { value: 'all', label: 'All release types' },
  { value: 'episode', label: 'Single episodes' },
  { value: 'episode-range', label: 'Episode ranges' },
  { value: 'season-pack', label: 'Season packs' },
  { value: 'movie', label: 'Movies' },
  { value: 'ova', label: 'OVA / OAD' },
  { value: 'special', label: 'Specials' },
  { value: 'unknown', label: 'Unknown type' },
]

export const ReleasePickerModal: React.FC<ReleasePickerModalProps> = ({
  open,
  title,
  anilistId,
  mediaFormat,
  season,
  part,
  episode,
  episodeCount,
  episodeDurationMinutes,
  aliases,
  franchiseSeasons,
  preferredAudioLanguages = ['en'],
  preferredSubtitleLanguages = ['en'],
  onCancel,
  onPicked,
}) => {
  const [loading, setLoading] = useState(false)
  const [results, setResults] = useState<ReleaseSearchResult[]>([])
  const [reports, setReports] = useState<ProviderReport[]>([])
  /** IPC / API-level failure — per-provider failures live in `reports` instead. */
  const [fatalError, setFatalError] = useState<string | null>(null)
  /** What the user is searching with; kept in sync with the response's primary query. */
  const [activeQuery, setActiveQuery] = useState('')
  const [filter, setFilter] = useState('')
  const [tab, setTab] = useState<ReleaseTab>('all')
  const [typeFilter, setTypeFilter] = useState<ReleaseTypeFilter>('all')
  const [audioFilter, setAudioFilter] = useState<ReleaseLanguageFilter>('all')
  const [subtitleFilter, setSubtitleFilter] = useState<ReleaseLanguageFilter>('all')
  const [dubOnly, setDubOnly] = useState(false)

  const searchGenRef = useRef(0)

  // Escape closes the picker. Capture phase + preventDefault so it wins over
  // the detail overlay's own Escape handler (which skips defaultPrevented
  // events) and the global player rescue listener in App.
  // Yields to an open GlassSelect menu so one Escape press closes only the menu.
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (document.querySelector('[data-select-menu-open="true"]')) return
        e.preventDefault()
        e.stopPropagation()
        onCancel()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, onCancel])

  // Shared search runner: initial/param-driven searches omit queryOverride;
  // the query editor re-search passes the edited string through.
  const runSearch = useCallback(
    (queryOverride?: string) => {
      const api = window.electronAPI
      if (!api?.searchReleases) {
        setResults([])
        setReports([])
        setActiveQuery(queryOverride || title)
        setFatalError('Release search is unavailable in this build of the app.')
        setLoading(false)
        return
      }
      const gen = ++searchGenRef.current
      setLoading(true)
      setFatalError(null)
      api
        .searchReleases({
          title,
          aliases: aliases ?? [],
          anilistId,
          mediaFormat: mediaFormat ?? null,
          season: season ?? null,
          part: part ?? null,
          episode: episode ?? null,
          episodeCount: episodeCount ?? null,
          episodeDurationMinutes: episodeDurationMinutes ?? null,
          franchiseSeasons: franchiseSeasons ?? [],
          queryOverride,
        })
        .then((res) => {
          if (gen !== searchGenRef.current) return
          setResults(Array.isArray(res?.results) ? res.results : [])
          setReports(Array.isArray(res?.reports) ? res.reports : [])
          setActiveQuery(res?.queries?.[0] || queryOverride || title)
          setTab('all')
          setTypeFilter('all')
          setAudioFilter('all')
          setSubtitleFilter('all')
          setDubOnly(false)
          setLoading(false)
        })
        .catch((err) => {
          if (gen !== searchGenRef.current) return
          console.error('Release search failed:', err)
          setResults([])
          setReports([])
          setActiveQuery(queryOverride || title)
          setTab('all')
          setTypeFilter('all')
          setAudioFilter('all')
          setSubtitleFilter('all')
          setFatalError(err instanceof Error && err.message ? err.message : 'Release search failed.')
          setLoading(false)
        })
    },
    [title, aliases, anilistId, mediaFormat, season, part, episode, episodeCount, episodeDurationMinutes, franchiseSeasons],
  )

  // Reset the client-side filter each time the picker opens.
  useEffect(() => {
    if (open) {
      setFilter('')
      setTypeFilter('all')
      setAudioFilter('all')
      setSubtitleFilter('all')
      setDubOnly(false)
    }
  }, [open])

  // Search while open; re-runs when the key params change (e.g. the picker is
  // kept mounted for another episode of the same title).
  useEffect(() => {
    if (!open) return
    runSearch()
  }, [open, runSearch])

  const okReports = useMemo(() => reports.filter((r) => r.ok), [reports])
  const failedReports = useMemo(() => reports.filter((r) => !r.ok), [reports])
  const firstFailure = failedReports.length > 0 ? (failedReports[0].error ?? 'unknown error') : null

  // Client-side classification uses the same explicit-token parser as main-process ranking.
  const classified = useMemo<ClassifiedRelease[]>(
    () =>
      results.map((result) => {
        const parsed = parseReleaseCore(result.title || '')
        const classification = classifyRelease(result.title || '', result.description)
        const kind: ClassifiedRelease['kind'] = classification.kind === 'season-pack' || classification.kind === 'episode-range'
          ? 'batch'
          : classification.kind === 'episode'
            ? 'episode'
            : 'other'
        return { result, parsed, classification, kind }
      }),
    [results],
  )

  const effectiveSeason =
    mediaFormat?.toUpperCase() === 'MOVIE'
      ? null
      : (season ?? (title ? detectSeasonFromTitle(title) : null))

  // Preserve backend's match ordering inside each audio/subtitle preference group.
  const languageSorted = useMemo(() => [...classified].sort((a, b) => {
    const priorityDiff =
      computeLanguagePreferenceRank(a.classification, preferredAudioLanguages, preferredSubtitleLanguages)
      - computeLanguagePreferenceRank(b.classification, preferredAudioLanguages, preferredSubtitleLanguages)
    if (priorityDiff) return priorityDiff

    // 2. Size warning
    if (!!a.result.sizeWarning !== !!b.result.sizeWarning) return a.result.sizeWarning ? 1 : -1

    // 3. For whole-season downloads: batch/season-pack strictly beats individual episode
    if (episode == null) {
      const aBatch = a.kind === 'batch'
      const bBatch = b.kind === 'batch'
      if (aBatch !== bBatch) return aBatch ? -1 : 1
    } else {
      const aMatch = a.parsed.episodeNumbers.includes(episode) ? 1 : 0
      const bMatch = b.parsed.episodeNumbers.includes(episode) ? 1 : 0
      if (aMatch !== bMatch) return bMatch - aMatch
    }

    // 4. Season match
    if (effectiveSeason != null) {
      const aSeason = a.parsed.season ?? detectSeasonFromTitle(a.result.title)
      const bSeason = b.parsed.season ?? detectSeasonFromTitle(b.result.title)
      const aMatch = aSeason === effectiveSeason ? 1 : (aSeason != null ? -1 : 0)
      const bMatch = bSeason === effectiveSeason ? 1 : (bSeason != null ? -1 : 0)
      if (aMatch !== bMatch) return bMatch - aMatch
    }

    // 5. Quality / Resolution: within the same language confidence group, higher resolution (2160p > 1080p > 720p) wins!
    // Quality never sacrifices dub & sub because priorityDiff was checked first!
    const aQuality = qualityRank(a.result.title, a.parsed.resolution)
    const bQuality = qualityRank(b.result.title, b.parsed.resolution)
    if (bQuality !== aQuality) return bQuality - aQuality

    // 6. Seeders
    return (b.result.seeders ?? -1) - (a.result.seeders ?? -1)
  }), [classified, episode, effectiveSeason, preferredAudioLanguages, preferredSubtitleLanguages])

  const targetDubLanguage = useMemo(() => {
    const nonOriginal = preferredAudioLanguages.find((l) => !['ja', 'jpn', 'jp'].includes(l.toLowerCase()))
    return (nonOriginal || 'en').toLowerCase()
  }, [preferredAudioLanguages])

  const releaseMatchesTargetDub = useCallback(
    (item: ClassifiedRelease) => {
      if (item.classification.audioLanguageCodes.includes(targetDubLanguage as TorrentLanguageCode)) return true
      if (targetDubLanguage === 'en' && (item.classification.isDualAudio || item.classification.languageGroup.startsWith('eng-dub'))) {
        return true
      }
      return false
    },
    [targetDubLanguage],
  )

  const dubReleasesCount = useMemo(
    () => classified.filter(releaseMatchesTargetDub).length,
    [classified, releaseMatchesTargetDub],
  )

  // Local search and controls compose; unclassified items naturally stay last.
  const normalizedFilter = filter.trim().toLowerCase()
  const filterMatched = useMemo(() => {
    return languageSorted.filter((item) => {
      if (dubOnly && !releaseMatchesTargetDub(item)) return false
      if (normalizedFilter && !(item.result.title || '').toLowerCase().includes(normalizedFilter)
        && !(item.result.description || '').toLowerCase().includes(normalizedFilter)) return false
      if (audioFilter === 'unknown' && item.classification.audioLanguageCodes.length > 0) return false
      if (audioFilter === 'multi' && !item.classification.isMultiAudio && item.classification.audioLanguageCodes.length < 3) return false
      if (audioFilter !== 'all' && audioFilter !== 'unknown' && audioFilter !== 'multi' && !item.classification.audioLanguageCodes.includes(audioFilter)) return false
      if (subtitleFilter === 'unknown' && item.classification.subtitleLanguageCodes.length > 0) return false
      if (subtitleFilter === 'multi' && !item.classification.isMultiSubs && item.classification.subtitleLanguageCodes.length < 3) return false
      if (subtitleFilter !== 'all' && subtitleFilter !== 'unknown' && subtitleFilter !== 'multi' && !item.classification.subtitleLanguageCodes.includes(subtitleFilter)) return false
      if (typeFilter !== 'all' && item.classification.kind !== typeFilter) return false
      return true
    })
  }, [languageSorted, dubOnly, releaseMatchesTargetDub, normalizedFilter, audioFilter, subtitleFilter, typeFilter])

  const tabCounts = useMemo(
    () => ({
      all: filterMatched.length,
      batches: filterMatched.filter((c) => c.kind === 'batch').length,
      episodes: filterMatched.filter((c) => c.kind === 'episode').length,
    }),
    [filterMatched],
  )

  const visible = useMemo(() => {
    if (tab === 'all') return filterMatched
    const kind: ClassifiedRelease['kind'] = tab === 'batches' ? 'batch' : 'episode'
    return filterMatched.filter((c) => c.kind === kind)
  }, [filterMatched, tab])

  if (!open) return null

  const scopeLabel =
    episode != null
      ? `Episode ${episode}`
      : mediaFormat?.toUpperCase() === 'MOVIE'
        ? 'Movie'
        : mediaFormat?.toUpperCase() === 'OVA'
          ? `OVA${effectiveSeason != null ? ` · Season ${effectiveSeason}` : ''}`
          : effectiveSeason != null
            ? `Season ${effectiveSeason}`
            : 'Season pack'

  // Results-area state machine (see file header): loading -> fatal / all
  // providers failed -> no indexers -> some ok but zero results -> results.
  const allProvidersFailed = reports.length > 0 && okReports.length === 0
  const fatalOrAllFailed = fatalError != null || allProvidersFailed
  const errorHeadline = fatalError ?? 'Indexer request failed'
  const errorDetail = fatalError ?? firstFailure ?? 'The request did not return an error detail.'
  const showQueryEditor = fatalOrAllFailed || (okReports.length > 0 && results.length === 0)

  const submitQuery = () => {
    const query = activeQuery.trim()
    if (!query || loading) return
    runSearch(query)
  }

  const renderQueryEditor = () => (
    <form
      className="flex w-full items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault()
        submitQuery()
      }}
    >
      <input
        type="text"
        value={activeQuery}
        onChange={(e) => setActiveQuery(e.target.value)}
        placeholder="Search query"
        spellCheck={false}
        className="min-w-0 flex-1 rounded-lg border border-zinc-700/60 bg-zinc-800/80 px-3 py-1.5 font-mono text-xs text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:ring-2 focus:ring-red-600/40"
      />
      <button
        type="submit"
        disabled={loading || !activeQuery.trim()}
        className="flex shrink-0 select-none items-center gap-1.5 rounded-lg border border-indigo-500/40 bg-indigo-500/15 px-3 py-1.5 text-xs font-bold text-indigo-200 transition-colors hover:bg-indigo-500/25 active:scale-[0.98] disabled:opacity-50"
      >
        <Search className="h-3.5 w-3.5" />
        <span>Search</span>
      </button>
    </form>
  )

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center modal-dimmer p-4 animate-in fade-in duration-150"
      onClick={onCancel}
    >
      <div
        role="dialog"
        aria-modal="true"
        data-modal="true"
        className="modal-glass flex max-h-[85vh] w-full max-w-2xl flex-col rounded-2xl animate-in zoom-in-95 duration-150"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-white/10 px-5 py-4">
          <div className="min-w-0">
            <h2 className="flex items-center gap-2 text-sm font-bold text-white">
              <Download className="h-4 w-4 shrink-0 text-indigo-400" />
              <span className="truncate" title={title}>
                {title}
              </span>
            </h2>
            <p className="mt-0.5 text-[11px] text-zinc-500">
              Pick a release to download · {scopeLabel}
            </p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            title="Close (Esc)"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-white/10 bg-white/5 text-zinc-300 transition-colors hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Filter + result count */}
        <div className="flex items-center gap-3 px-5 pt-3">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
            <input
              type="text"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter releases…"
              className="w-full rounded-lg border border-zinc-700/60 bg-zinc-800/80 py-1.5 pl-8 pr-3 text-xs text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:ring-2 focus:ring-red-600/40"
            />
          </div>
          <span className="shrink-0 text-[11px] text-zinc-500">
            {loading
              ? 'Searching…'
              : results.length > 0
                ? `${visible.length} of ${results.length} releases`
                : ''}
          </span>
        </div>

        {/* Tabs: All / Batches / Episodes — counts reflect the active filter */}
        {!loading && results.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 px-5 pt-2">
            {RELEASE_TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id)}
                className={
                  tab === t.id
                    ? 'rounded-full bg-zinc-600 px-3 py-1 text-[11px] font-bold text-white transition-colors'
                    : 'rounded-full bg-zinc-800/70 px-3 py-1 text-[11px] font-semibold text-zinc-400 transition-colors hover:bg-zinc-700/80 hover:text-zinc-200'
                }
              >
                {t.label} ({tabCounts[t.id]})
              </button>
            ))}

            <div className="ml-auto flex items-center gap-1.5">
              {dubReleasesCount > 0 ? (
                <button
                  type="button"
                  onClick={() => setDubOnly((prev) => !prev)}
                  title="Filter to dubbed / dual-audio releases"
                  className={`rounded-full border px-2.5 py-1 text-[11px] font-bold transition-colors ${
                    dubOnly
                      ? 'border-emerald-400/60 bg-emerald-500/25 text-emerald-100'
                      : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20'
                  }`}
                >
                  {dubOnly ? `Showing Dub Only (${dubReleasesCount})` : `Dub Available (${dubReleasesCount})`}
                </button>
              ) : (
                <span className="rounded-full border border-amber-500/25 bg-amber-500/10 px-2.5 py-1 text-[11px] font-semibold text-amber-200/90">
                  No Dub Found · Sub Only
                </span>
              )}
            </div>
          </div>
        )}

        {!loading && results.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 px-5 pt-2">
            <GlassSelect
              ariaLabel="Filter by release type"
              value={typeFilter}
              onChange={(value) => setTypeFilter(value as ReleaseTypeFilter)}
              options={TYPE_FILTERS.map((option) => ({ value: option.value, label: option.label }))}
              className="min-w-40 py-1.5 rounded-lg"
            />
            <GlassSelect
              ariaLabel="Filter by audio language"
              value={audioFilter}
              onChange={(value) => setAudioFilter(value as ReleaseLanguageFilter)}
              options={[
                { value: 'all', label: 'Any audio' },
                { value: 'multi', label: 'Multi-Audio' },
                { value: 'unknown', label: 'Audio not listed' },
                ...TORRENT_LANGUAGES.map((option) => ({ value: option.code, label: `${option.label} audio` })),
              ]}
              className="min-w-36 py-1.5 rounded-lg"
            />
            <GlassSelect
              ariaLabel="Filter by subtitle language"
              value={subtitleFilter}
              onChange={(value) => setSubtitleFilter(value as ReleaseLanguageFilter)}
              options={[
                { value: 'all', label: 'Any subtitles' },
                { value: 'multi', label: 'Multi-Subs' },
                { value: 'unknown', label: 'Subtitles not listed' },
                ...TORRENT_LANGUAGES.map((option) => ({ value: option.code, label: `${option.label} subtitles` })),
              ]}
              className="min-w-36 py-1.5 rounded-lg"
            />
            <span className="ml-auto text-[10px] text-zinc-500">Language filters use release title and details</span>
          </div>
        )}

        {/* Results */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-3">
          {loading ? (
            <div className="flex flex-col gap-1.5">
              {Array.from({ length: SKELETON_ROWS }, (_, i) => (
                <div
                  key={i}
                  className="animate-pulse rounded-xl border border-white/5 bg-zinc-900/60 px-3 py-2.5"
                >
                  <div className="h-3.5 w-3/4 rounded bg-zinc-800" />
                  <div className="mt-2 flex gap-2">
                    <div className="h-2.5 w-16 rounded bg-zinc-800/80" />
                    <div className="h-2.5 w-10 rounded bg-zinc-800/80" />
                    <div className="h-2.5 w-14 rounded bg-zinc-800/80" />
                  </div>
                </div>
              ))}
            </div>
          ) : fatalOrAllFailed ? (
            <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3">
              <div className="flex items-center gap-2">
                <AlertCircle className="h-4 w-4 shrink-0 text-red-400" />
                <p className="text-sm font-bold text-red-300">{errorHeadline}</p>
              </div>
              <p className="mt-1 break-words text-xs text-red-300/90">{errorDetail}</p>
              {reports.length > 0 && (
                <ul className="mt-2 space-y-0.5">
                  {reports.map((r) => (
                    <li key={r.providerId} className="break-words text-[11px] text-zinc-500">
                      {r.providerName}: {r.error ?? 'failed'}
                    </li>
                  ))}
                </ul>
              )}
              <div className="mt-3 border-t border-white/10 pt-3">{renderQueryEditor()}</div>
            </div>
          ) : reports.length === 0 ? (
            <div className="flex items-start gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3">
              <Info className="h-4 w-4 shrink-0 text-amber-400" />
              <div className="min-w-0">
                <p className="text-sm font-bold text-amber-200">No active indexers.</p>
                <p className="mt-0.5 text-xs leading-relaxed text-amber-200/70">
                  Add RSS/Torznab providers in Settings → P2P &amp; Downloads.
                </p>
              </div>
            </div>
          ) : results.length === 0 ? (
            <div className="flex flex-col px-2 py-6">
              <div className="flex flex-col items-center text-center">
                <Search className="h-8 w-8 text-zinc-700" />
                <p className="mt-2 max-w-md break-words text-sm font-semibold text-zinc-400">
                  No torrents found for query: &ldquo;{activeQuery}&rdquo;
                </p>
                <p className="mt-1 text-xs text-zinc-500">
                  Try the Romaji title or remove episode numbers
                </p>
              </div>
              <div className="mt-4">{renderQueryEditor()}</div>
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">
              {failedReports.length > 0 && (
                <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-1.5">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                  <span
                    className="min-w-0 flex-1 truncate text-[11px] font-semibold text-amber-300"
                    title={`${failedReports.length} provider(s) failed: ${firstFailure}`}
                  >
                    {failedReports.length} provider{failedReports.length === 1 ? '' : 's'} failed:{' '}
                    {firstFailure}
                  </span>
                </div>
              )}
              {visible.length === 0 ? (
                <div className="flex flex-col items-center px-4 py-10 text-center">
                  {tab === 'batches' ? (
                    <Package className="h-8 w-8 text-zinc-700" />
                  ) : (
                    <Search className="h-8 w-8 text-zinc-700" />
                  )}
                  <p className="mt-2 text-sm font-semibold text-zinc-400">{TAB_EMPTY_TEXT[tab]}</p>
                </div>
              ) : (
                visible.map((item, index) => {
                  const { result, parsed, classification } = item
                  const chips = buildReleaseChips(parsed)
                  const languageBadges = buildLanguageBadges(
                    classification,
                    preferredAudioLanguages,
                    preferredSubtitleLanguages,
                  )
                  return (
                    <div
                      key={`${result.providerId}-${result.downloadUrl}-${index}`}
                      onClick={() => onPicked(result)}
                      className="cursor-pointer rounded-xl border border-white/10 bg-zinc-900/70 px-3 py-2.5 transition-colors hover:border-zinc-600/80 hover:bg-zinc-800/70"
                    >
                      <div className="flex items-start gap-3">
                        <div className="min-w-0 flex-1">
                          <p
                            className="line-clamp-2 text-sm font-medium text-zinc-100"
                            title={result.title}
                          >
                            {result.title}
                          </p>
                          {(classification.kindLabel || languageBadges.length > 0) && (
                            <div className="mt-1.5 flex flex-wrap items-center gap-1">
                              {classification.kindLabel && (
                                <span className="rounded border border-indigo-300/25 bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-bold text-indigo-200">
                                  {classification.kindLabel}
                                </span>
                              )}
                              {languageBadges.map((badge, badgeIndex) => (
                                <span
                                  key={`${badge.label}-${badgeIndex}`}
                                  title={badge.tooltip}
                                  className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${BADGE_TONE_CLASSES[badge.tone]}`}
                                >
                                  {badge.label}
                                </span>
                              ))}
                            </div>
                          )}
                          {chips.length > 0 && (
                            <div className="mt-1 flex flex-wrap items-center gap-1">
                              {chips.map((chip, chipIndex) => (
                                <span
                                  key={`${chip.label}-${chipIndex}`}
                                  className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${chip.className}`}
                                >
                                  {chip.label}
                                </span>
                              ))}
                            </div>
                          )}
                          {result.sizeWarning && (
                            <p className="mt-1.5 flex items-center gap-1 text-[10px] font-semibold text-amber-300" title={result.sizeWarning}>
                              <AlertTriangle className="h-3 w-3 shrink-0" />
                              {result.sizeWarning}
                            </p>
                          )}
                          <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px]">
                            <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] font-semibold text-zinc-400">
                              {result.providerName}
                            </span>
                            <span
                              className="flex items-center gap-0.5 font-semibold text-emerald-400"
                              title="Seeders"
                            >
                              <ArrowDown className="h-3 w-3" />
                              {result.seeders != null ? result.seeders : '—'}
                            </span>
                            {result.leechers != null && (
                              <span
                                className="flex items-center gap-0.5 text-zinc-500"
                                title="Leechers"
                              >
                                <ArrowUp className="h-3 w-3" />
                                {result.leechers}
                              </span>
                            )}
                            <span className="text-zinc-400">
                              {result.sizeBytes != null ? formatFileSize(result.sizeBytes) : '—'}
                            </span>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            onPicked(result)
                          }}
                          className="flex shrink-0 select-none items-center gap-1.5 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-1.5 text-xs font-bold text-red-300 transition-colors hover:bg-red-500/20 active:scale-[0.98]"
                        >
                          <Download className="h-3.5 w-3.5" />
                          <span>Download</span>
                        </button>
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          )}
        </div>

        {/* Footer note */}
        <div className="border-t border-white/10 px-5 py-3">
          <p className="text-[11px] text-zinc-500">
            Downloads go to your library folder on disk. Files are never streamed.
          </p>
        </div>
      </div>
    </div>
  )
}
