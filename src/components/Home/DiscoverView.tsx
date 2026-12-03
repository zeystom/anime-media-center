import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  ArrowLeft,
  Building2,
  CalendarDays,
  Check,
  ChevronDown,
  Compass,
  LoaderCircle,
  RotateCcw,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react'
import type { AppSettings, CatalogStudio, DiscoverAgeRating, DiscoverCatalogParams, DiscoverMode, DiscoverSeason, DiscoverSort, DiscoverStudioSelection, PlaybackProgress, UserLibraryEntry } from '../../types'
import { toRailItem, type RailItem } from '../../hooks/useCatalog'
import { useLocalStatus } from '../../hooks/useLocalStatus'
import { AnimeCard } from '../common/AnimeCard'
import { GlassSelect } from '../common/GlassSelect'
import { normalizeAgeRating } from '../../utils/ageRating'
import { useAgeRatings } from '../../hooks/useAgeRatings'
import type { TrailerModalTarget } from '../common/TrailerModal'

interface DiscoverViewProps {
  history: Record<string, PlaybackProgress>
  userEntries: Record<number, UserLibraryEntry>
  folders: Parameters<typeof useLocalStatus>[0]
  onSelectItem: (item: RailItem) => void
  onWatchTrailer?: (target: TrailerModalTarget) => void
  initialMode?: Exclude<DiscoverMode, 'search'> | null
  onClearInitialMode?: () => void
  initialGenre?: string | null
  onClearInitialGenre?: () => void
  initialStudio?: DiscoverStudioSelection | null
  onClearInitialStudio?: () => void
  initialSeason?: { season: DiscoverSeason; year: number } | null
  onClearInitialSeason?: () => void
  settings?: AppSettings
  dismissRef?: React.MutableRefObject<(() => boolean) | null>
  backTargetLabel?: string | null
  onNavigateBack?: () => void
}

const SEASONS: Array<{ value: DiscoverSeason; label: string }> = [
  { value: 'WINTER', label: 'Winter' },
  { value: 'SPRING', label: 'Spring' },
  { value: 'SUMMER', label: 'Summer' },
  { value: 'FALL', label: 'Fall' },
]

const OFFICIAL_GENRES = [
  'Action',
  'Adventure',
  'Comedy',
  'Drama',
  'Ecchi',
  'Fantasy',
  'Horror',
  'Mahou Shoujo',
  'Mecha',
  'Music',
  'Mystery',
  'Psychological',
  'Romance',
  'Sci-Fi',
  'Slice of Life',
  'Sports',
  'Supernatural',
  'Thriller',
] as const

const DEMOGRAPHICS = [
  'Shounen',
  'Seinen',
  'Shoujo',
  'Josei',
  'Kids',
] as const

const SETTING_TAGS = [
  'Isekai',
  'Cyberpunk',
  'Steampunk',
  'Space',
  'Post-Apocalyptic',
  'Dystopian',
  'Urban Fantasy',
  'Dark Fantasy',
  'Historical',
  'School',
  'Work',
  'Rural',
  'Virtual World',
  'Alternate Universe',
  'Dungeon',
  'Foreign',
] as const

const THEME_TAGS = [
  'Military',
  'Super Power',
  'Martial Arts',
  'Magic',
  'Swordplay',
  'Mythology',
  'Vampire',
  'Demons',
  'Youkai',
  'Ghost',
  'Aliens',
  'Robots',
  'Kaiju',
  'Survival',
  'Battle Royale',
  'Time Manipulation',
  'Time Skip',
  'Crime',
  'Detective',
  'Noir',
  'Conspiracy',
  'Politics',
  'Revenge',
  'Tragedy',
  'Gore',
  'Body Horror',
  'Cosmic Horror',
  'Parody',
  'Satire',
  'Slapstick',
  'Cute Girls Doing Cute Things',
  'Iyashikei',
  'Coming of Age',
  'Family Life',
  'Food',
  'Idol',
  'Band',
  'Otaku Culture',
  'Video Games',
  'Gambling',
  'Samurai',
  'Ninja',
  'Pirates',
  'Mafia',
  'Assassins',
  'Espionage',
  'Delinquents',
  'Love Triangle',
  'Harem',
  'Reverse Harem',
  "Boys' Love",
  "Girls' Love",
  'Gender Bending',
  'Reincarnation',
  'Philosophy',
  'Surreal Comedy',
  'Meta',
] as const
const FORMATS = [
  { value: 'TV', label: 'TV' },
  { value: 'TV_SHORT', label: 'TV short' },
  { value: 'MOVIE', label: 'Movie' },
  { value: 'OVA', label: 'OVA' },
  { value: 'ONA', label: 'ONA' },
  { value: 'SPECIAL', label: 'Special' },
  { value: 'MUSIC', label: 'Music' },
] as const
const STATUSES = [
  { value: 'RELEASING', label: 'Airing' },
  { value: 'FINISHED', label: 'Finished' },
  { value: 'NOT_YET_RELEASED', label: 'Not yet released' },
  { value: 'HIATUS', label: 'On hiatus' },
  { value: 'CANCELLED', label: 'Cancelled' },
] as const
const POPULAR_STUDIOS = [
  'MAPPA',
  'ufotable',
  'Kyoto Animation',
  'Madhouse',
  'bones',
  'WIT STUDIO',
  'CloverWorks',
  'A-1 Pictures',
  'SHAFT',
  'TRIGGER',
  'Production I.G',
  'Studio Ghibli',
  'J.C.STAFF',
  'Sunrise',
  'Toei Animation',
  'Studio Pierrot',
  'Science SARU',
  'CoMix Wave Films',
] as const
const SORTS: Array<{ value: DiscoverSort; label: string }> = [
  { value: 'POPULARITY_DESC', label: 'Popularity' },
  { value: 'TRENDING_DESC', label: 'Trending' },
  { value: 'RECENTLY_AIRED', label: 'Recently finished' },
  { value: 'SCORE_DESC', label: 'Score' },
  { value: 'TITLE_ROMAJI', label: 'Title A–Z' },
  { value: 'RECOMMENDATION', label: 'For you (Recommended)' },
  { value: 'SEARCH_MATCH', label: 'Best match' },
]

// Earliest premieres of a new anime season in Japan typically begin airing
// around the 5th of Jan/Apr/Jul/Oct (especially in Winter after the Jan 1-3
// New Year holidays), so Discover opens on the previous season until then.
const DISCOVER_SEASON_DELAY_DAYS = 4

function getCurrentSeason(): { season: DiscoverSeason; year: number } {
  const now = new Date()
  const shifted = new Date(now.getFullYear(), now.getMonth(), now.getDate() - DISCOVER_SEASON_DELAY_DAYS)
  const month = shifted.getMonth()
  const year = shifted.getFullYear()
  if (month < 3) return { season: 'WINTER', year }
  if (month < 6) return { season: 'SPRING', year }
  if (month < 9) return { season: 'SUMMER', year }
  return { season: 'FALL', year }
}

function isHentaiItem(item: { isAdult?: boolean; genres?: string[]; tags?: string[] }): boolean {
  if (item.isAdult === true) return true
  if (Array.isArray(item.genres) && item.genres.some((g) => g.toLowerCase() === 'hentai')) return true
  if (Array.isArray(item.tags) && item.tags.some((t) => t.toLowerCase().includes('hentai'))) return true
  return false
}

function SelectField({ label, value, onChange, options, className = '', disabled = false }: {
  label: string
  value: string
  onChange: (value: string) => void
  options: Array<{ value: string; label: string }>
  className?: string
  disabled?: boolean
}) {
  return (
    <div className={`relative flex min-w-0 flex-col gap-1.5 ${disabled ? 'opacity-45' : ''} ${className}`}>
      <span className="text-[9px] font-bold uppercase tracking-[0.15em] text-zinc-500">{label}</span>
      <GlassSelect
        disabled={disabled}
        value={value}
        onChange={onChange}
        options={options}
        ariaLabel={label}
        className="h-10 w-full"
      />
    </div>
  )
}

const DiscoverViewImpl: React.FC<DiscoverViewProps> = ({
  history,
  userEntries,
  folders,
  onSelectItem,
  onWatchTrailer,
  initialMode,
  onClearInitialMode,
  initialGenre,
  onClearInitialGenre,
  initialStudio,
  onClearInitialStudio,
  initialSeason,
  onClearInitialSeason,
  settings,
  dismissRef,
  backTargetLabel,
  onNavigateBack,
}) => {
  const current = useMemo(getCurrentSeason, [])
  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [year, setYear] = useState(current.year)
  const [season, setSeason] = useState<DiscoverSeason>(current.season)
  const [seasonFilterEnabled, setSeasonFilterEnabled] = useState(true)
  const [selectedGenres, setSelectedGenres] = useState<string[]>([])
  const [isGenrePickerOpen, setIsGenrePickerOpen] = useState(false)
  const [genreSearch, setGenreSearch] = useState('')
  const genreDropdownRef = useRef<HTMLDivElement | null>(null)
  const [selectedStudio, setSelectedStudio] = useState<DiscoverStudioSelection | null>(null)
  const [isStudioPickerOpen, setIsStudioPickerOpen] = useState(false)
  const [studioSearch, setStudioSearch] = useState('')
  const [studioResults, setStudioResults] = useState<CatalogStudio[]>([])
  const [studioSearching, setStudioSearching] = useState(false)
  const studioDropdownRef = useRef<HTMLDivElement | null>(null)
  const studioSearchGenRef = useRef(0)
  const [format, setFormat] = useState('')
  const [status, setStatus] = useState('')
  const [minScore, setMinScore] = useState(0)
  const [sort, setSort] = useState<DiscoverSort>('POPULARITY_DESC')
  const [ageRating, setAgeRating] = useState<DiscoverAgeRating>('ALL')
  const [items, setItems] = useState<RailItem[]>([])
  const [page, setPage] = useState(1)
  const [hasNextPage, setHasNextPage] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const loadingMoreRef = useRef(false)
  const [error, setError] = useState<string | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const wasSearchingRef = useRef(false)
  const preSearchSortRef = useRef<DiscoverSort>('POPULARITY_DESC')
  const requestGenerationRef = useRef(0)
  const autoRatingLoadRef = useRef({ key: '', pages: 0 })
  const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null)
  const statusResolver = useLocalStatus(folders, history, userEntries)

  useEffect(() => {
    if (initialMode) {
      setQuery('')
      setDebouncedQuery('')
      if (!initialGenre) {
        setSelectedGenres([])
      }
      if (!initialStudio) {
        setSelectedStudio(null)
      }
      if (initialMode === 'season') {
        setSeasonFilterEnabled(true)
        setSeason(current.season)
        setYear(current.year)
        setSort('POPULARITY_DESC')
      } else if (initialMode === 'trending') {
        setSeasonFilterEnabled(false)
        setSort('TRENDING_DESC')
      } else if (initialMode === 'justAired') {
        setSeasonFilterEnabled(false)
        setSort('RECENTLY_AIRED')
      } else if (initialMode === 'recommended') {
        setSeasonFilterEnabled(false)
        setSort('RECOMMENDATION')
      } else {
        setSeasonFilterEnabled(false)
        setSort('POPULARITY_DESC')
      }
      onClearInitialMode?.()
    }
  }, [initialMode, initialGenre, initialStudio, current.season, current.year, onClearInitialMode])

  useEffect(() => {
    if (initialGenre) {
      setSelectedGenres([initialGenre])
      if (!initialStudio) {
        setSelectedStudio(null)
      }
      setQuery('')
      setDebouncedQuery('')
      onClearInitialGenre?.()
    }
  }, [initialGenre, initialStudio, onClearInitialGenre])

  useEffect(() => {
    if (initialStudio) {
      setSelectedStudio(initialStudio)
      setSort('POPULARITY_DESC')
      setQuery('')
      setDebouncedQuery('')
      setSeasonFilterEnabled(false)
      setSelectedGenres([])
      setFormat('')
      setStatus('')
      setMinScore(0)
      setAgeRating('ALL')
      setIsStudioPickerOpen(false)
      setStudioSearch('')
      onClearInitialStudio?.()
    }
  }, [initialStudio, onClearInitialStudio])

  useEffect(() => {
    if (initialSeason) {
      setSeasonFilterEnabled(true)
      setSeason(initialSeason.season)
      setYear(initialSeason.year)
      setSort('POPULARITY_DESC')
      setQuery('')
      setDebouncedQuery('')
      setSelectedStudio(null)
      setSelectedGenres([])
      setFormat('')
      setStatus('')
      setMinScore(0)
      setAgeRating('ALL')
      setIsStudioPickerOpen(false)
      setIsGenrePickerOpen(false)
      onClearInitialSeason?.()
    }
  }, [initialSeason, onClearInitialSeason])

  useEffect(() => {
    if (!dismissRef) return
    dismissRef.current = () => {
      if (isStudioPickerOpen || isGenrePickerOpen) {
        setIsStudioPickerOpen(false)
        setIsGenrePickerOpen(false)
        return true
      }
      return false
    }
    return () => {
      dismissRef.current = null
    }
  }, [dismissRef, isStudioPickerOpen, isGenrePickerOpen])

  useEffect(() => {
    if (!isStudioPickerOpen) return
    const handleClickOutside = (event: MouseEvent) => {
      if (studioDropdownRef.current && !studioDropdownRef.current.contains(event.target as Node)) {
        setIsStudioPickerOpen(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setIsStudioPickerOpen(false)
    }
    document.addEventListener('mousedown', handleClickOutside)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [isStudioPickerOpen])

  useEffect(() => {
    const clean = studioSearch.trim()
    if (!isStudioPickerOpen || clean.length < 2) {
      studioSearchGenRef.current += 1
      setStudioResults([])
      setStudioSearching(false)
      return
    }
    const searchStudiosApi = window.electronAPI?.searchStudios
    if (!searchStudiosApi) {
      setStudioResults([])
      setStudioSearching(false)
      return
    }
    let cancelled = false
    const gen = ++studioSearchGenRef.current
    setStudioSearching(true)
    const timer = window.setTimeout(() => {
      searchStudiosApi(clean)
        .then((results) => {
          if (!cancelled && gen === studioSearchGenRef.current) {
            setStudioResults(Array.isArray(results) ? results : [])
          }
        })
        .catch(() => {
          if (!cancelled && gen === studioSearchGenRef.current) {
            setStudioResults([])
          }
        })
        .finally(() => {
          if (!cancelled && gen === studioSearchGenRef.current) {
            setStudioSearching(false)
          }
        })
    }, 250)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [isStudioPickerOpen, studioSearch])

  const studioOptions = useMemo<DiscoverStudioSelection[]>(() => {
    const q = studioSearch.trim().toLowerCase()
    if (!q) {
      return POPULAR_STUDIOS.map((name) => ({ name }))
    }
    const byName = new Map<string, DiscoverStudioSelection>()
    for (const studio of studioResults) {
      const cleanName = studio.name?.trim()
      if (!cleanName) continue
      const key = cleanName.toLowerCase()
      if (!byName.has(key)) byName.set(key, { id: studio.id, name: cleanName })
    }
    for (const name of POPULAR_STUDIOS) {
      const key = name.toLowerCase()
      if (key.includes(q) && !byName.has(key)) {
        byName.set(key, { name })
      }
    }
    return Array.from(byName.values())
  }, [studioSearch, studioResults])

  const selectStudio = (studio: DiscoverStudioSelection | null) => {
    setSelectedStudio((prev) => {
      if (!studio) return null
      const same = prev && (
        (prev.id != null && studio.id != null && prev.id === studio.id) ||
        prev.name.toLowerCase() === studio.name.toLowerCase()
      )
      return same ? null : studio
    })
    if (studio && sort === 'SEARCH_MATCH') {
      setSort('POPULARITY_DESC')
    }
    setStudioSearch('')
    setIsStudioPickerOpen(false)
  }

  useEffect(() => {
    if (!isGenrePickerOpen) return
    const handleClickOutside = (event: MouseEvent) => {
      if (genreDropdownRef.current && !genreDropdownRef.current.contains(event.target as Node)) {
        setIsGenrePickerOpen(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setIsGenrePickerOpen(false)
    }
    document.addEventListener('mousedown', handleClickOutside)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [isGenrePickerOpen])

  const toggleGenre = (genreName: string) => {
    setSelectedGenres((prev) =>
      prev.includes(genreName) ? prev.filter((g) => g !== genreName) : [...prev, genreName]
    )
  }

  const filteredOfficialGenres = useMemo(() => {
    const q = genreSearch.trim().toLowerCase()
    if (!q) return OFFICIAL_GENRES
    return OFFICIAL_GENRES.filter((g) => g.toLowerCase().includes(q))
  }, [genreSearch])

  const filteredDemographics = useMemo(() => {
    const q = genreSearch.trim().toLowerCase()
    if (!q) return DEMOGRAPHICS
    return DEMOGRAPHICS.filter((t) => t.toLowerCase().includes(q))
  }, [genreSearch])

  const filteredSettings = useMemo(() => {
    const q = genreSearch.trim().toLowerCase()
    if (!q) return SETTING_TAGS
    return SETTING_TAGS.filter((t) => t.toLowerCase().includes(q))
  }, [genreSearch])

  const filteredThemes = useMemo(() => {
    const q = genreSearch.trim().toLowerCase()
    if (!q) return THEME_TAGS
    return THEME_TAGS.filter((t) => t.toLowerCase().includes(q))
  }, [genreSearch])

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 300)
    return () => window.clearTimeout(timer)
  }, [query])

  useEffect(() => {
    const searching = debouncedQuery.length > 0
    if (selectedStudio) {
      if (sort === 'SEARCH_MATCH') {
        setSort(preSearchSortRef.current !== 'SEARCH_MATCH' ? preSearchSortRef.current : 'POPULARITY_DESC')
      }
    } else {
      if (searching && !wasSearchingRef.current) {
        if (sort !== 'SEARCH_MATCH') preSearchSortRef.current = sort
        setSort('SEARCH_MATCH')
      } else if (!searching && wasSearchingRef.current && sort === 'SEARCH_MATCH') {
        setSort(preSearchSortRef.current !== 'SEARCH_MATCH' ? preSearchSortRef.current : 'POPULARITY_DESC')
      }
    }
    wasSearchingRef.current = searching
  }, [debouncedQuery, selectedStudio, sort])

  const effectiveMode: DiscoverMode = debouncedQuery
    ? 'search'
    : sort === 'RECOMMENDATION'
      ? 'recommended'
      : sort === 'RECENTLY_AIRED'
        ? 'justAired'
        : seasonFilterEnabled
          ? 'season'
          : sort === 'TRENDING_DESC'
            ? 'trending'
            : 'popular'

  const requestParams = useMemo<DiscoverCatalogParams>(() => ({
    mode: effectiveMode,
    search: debouncedQuery || undefined,
    searchScope: seasonFilterEnabled ? 'season' : 'all',
    seasonFilterEnabled,
    year,
    season,
    genre: selectedGenres[0] || undefined,
    genres: selectedGenres.length > 0 ? selectedGenres : undefined,
    studioId: selectedStudio?.id,
    studioName: selectedStudio?.name,
    format: format ? format as DiscoverCatalogParams['format'] : undefined,
    status: status ? status as DiscoverCatalogParams['status'] : undefined,
    minScore: minScore || undefined,
    ageRating,
    sort,
    page: 1,
  }), [effectiveMode, debouncedQuery, seasonFilterEnabled, year, season, selectedGenres, selectedStudio, format, status, minScore, ageRating, sort])

  useEffect(() => {
    let cancelled = false
    const generation = ++requestGenerationRef.current
    setLoading(true)
    setLoadingMore(false)
    loadingMoreRef.current = false
    setError(null)
    setItems([])
    setPage(1)
    setHasNextPage(false)

    const api = window.electronAPI
    if (!api?.getDiscoverCatalog) {
      setError('Discover catalog is unavailable in this app build.')
      setLoading(false)
      return () => { cancelled = true }
    }

    api.getDiscoverCatalog(requestParams)
      .then((result) => {
        if (cancelled || generation !== requestGenerationRef.current) return
        setItems((result?.items || []).filter((item) => !isHentaiItem(item)).map(toRailItem))
        setPage(result?.page || 1)
        setHasNextPage(Boolean(result?.hasNextPage))
      })
      .catch((err) => {
        if (!cancelled && generation === requestGenerationRef.current) setError(err instanceof Error ? err.message : 'Could not load the catalog.')
      })
      .finally(() => {
        if (!cancelled && generation === requestGenerationRef.current) setLoading(false)
      })

    return () => { cancelled = true }
  }, [requestParams, refreshKey])

  const { ratings: ageRatings, loadingIds: loadingAgeRatingIds } = useAgeRatings(items)
  const visibleItems = useMemo(() => {
    const safeItems = items.filter((item) => !isHentaiItem(item))
    if (ageRating === 'ALL') return safeItems
    return safeItems.filter((item) => {
      if (item.idMal == null) return ageRating === 'NR'
      if (!Object.prototype.hasOwnProperty.call(ageRatings, item.idMal)) return false
      return normalizeAgeRating(ageRatings[item.idMal]) === ageRating
    })
  }, [items, ageRating, ageRatings])
  const ageRatingsPending = items.some((item) => item.idMal != null && loadingAgeRatingIds.includes(item.idMal))

  const loadMore = useCallback(async () => {
    const api = window.electronAPI
    if (!api?.getDiscoverCatalog || !hasNextPage || loadingMore || loading || loadingMoreRef.current) return
    const nextPage = page + 1
    const generation = requestGenerationRef.current
    loadingMoreRef.current = true
    setLoadingMore(true)
    setError(null)
    try {
      const result = await api.getDiscoverCatalog({ ...requestParams, page: nextPage })
      if (generation !== requestGenerationRef.current) return
      const newItems = (result?.items || []).filter((item) => !isHentaiItem(item)).map(toRailItem)
      setItems((previous) => {
        const merged = new Map(previous.map((item) => [item.anilistId, item]))
        newItems.forEach((item) => merged.set(item.anilistId, item))
        return [...merged.values()]
      })
      setPage(result?.page || nextPage)
      setHasNextPage(Boolean(result?.hasNextPage))
    } catch (err) {
      if (generation === requestGenerationRef.current) setError(err instanceof Error ? err.message : 'Could not load more titles.')
    } finally {
      if (generation === requestGenerationRef.current) {
        loadingMoreRef.current = false
        setLoadingMore(false)
      }
    }
  }, [hasNextPage, loadingMore, loading, page, requestParams])

  const hasExtraStudioFilters = Boolean(
    selectedStudio && (
      debouncedQuery ||
      seasonFilterEnabled ||
      selectedGenres.length > 0 ||
      format ||
      status ||
      minScore ||
      ageRating !== 'ALL'
    )
  )

  const autoLoadKey = JSON.stringify({ query: debouncedQuery, seasonFilterEnabled, year, season, selectedGenres, selectedStudio, format, status, minScore, sort, ageRating })
  useEffect(() => {
    if (autoRatingLoadRef.current.key !== autoLoadKey) {
      autoRatingLoadRef.current = { key: autoLoadKey, pages: 0 }
    }
    const autoLoadLimit = ageRating !== 'ALL' ? 3 : hasExtraStudioFilters ? 2 : 0
    if (
      autoLoadLimit === 0 || loading || loadingMore || !hasNextPage || ageRatingsPending ||
      visibleItems.length >= 24 || autoRatingLoadRef.current.pages >= autoLoadLimit
    ) return
    autoRatingLoadRef.current.pages += 1
    void loadMore()
  }, [autoLoadKey, ageRating, hasExtraStudioFilters, loading, loadingMore, hasNextPage, ageRatingsPending, visibleItems.length, page, loadMore])

  useEffect(() => {
    if (loading || loadingMore || !hasNextPage || !loadMoreSentinelRef.current) return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void loadMore()
    }, { rootMargin: '800px 0px' })
    observer.observe(loadMoreSentinelRef.current)
    return () => observer.disconnect()
  }, [loading, loadingMore, hasNextPage, visibleItems.length, loadMore])

  const clearFilters = () => {
    setSelectedStudio(null)
    setSelectedGenres([])
    setFormat('')
    setStatus('')
    setMinScore(0)
    preSearchSortRef.current = 'POPULARITY_DESC'
    setSort(debouncedQuery ? 'SEARCH_MATCH' : 'POPULARITY_DESC')
    setAgeRating('ALL')
  }

  const clearStudioExtraFilters = () => {
    setQuery('')
    setDebouncedQuery('')
    setSeasonFilterEnabled(false)
    setSelectedGenres([])
    setFormat('')
    setStatus('')
    setMinScore(0)
    setAgeRating('ALL')
    if (sort === 'SEARCH_MATCH') {
      setSort('POPULARITY_DESC')
    }
  }

  const resetAll = () => {
    setQuery('')
    setYear(current.year)
    setSeason(current.season)
    setSeasonFilterEnabled(true)
    clearFilters()
  }

  const hasFilters = Boolean(selectedStudio || selectedGenres.length > 0 || format || status || minScore || ageRating !== 'ALL' || !seasonFilterEnabled || sort !== 'POPULARITY_DESC')
  const selectedSeasonLabel = `${SEASONS.find((entry) => entry.value === season)?.label} ${year}`
  const availableYears = useMemo(
    () => Array.from({ length: Math.max(1, current.year + 2 - 1970) }, (_, index) => current.year + 1 - index),
    [current.year]
  )

  return (
    <div className="min-h-full w-full px-6 py-7 2xl:px-8">
      <section className="relative mb-6 flex h-[160px] flex-col justify-center overflow-hidden rounded-[26px] border border-white/[0.08] bg-[#0F0B15] px-6 shadow-2xl shadow-black/20 md:h-[168px] md:px-9">
        <div
          aria-hidden
          className="pointer-events-none absolute -right-28 -top-40 h-[440px] w-[440px] rounded-full"
          style={{ background: 'radial-gradient(closest-side, rgba(255,30,109,0.085), rgba(255,30,109,0.025) 55%, transparent 100%)' }}
        />
        <div
          aria-hidden
          className="pointer-events-none absolute -bottom-44 left-1/3 h-[400px] w-[400px] rounded-full"
          style={{ background: 'radial-gradient(closest-side, rgba(156,70,165,0.08), rgba(156,70,165,0.02) 55%, transparent 100%)' }}
        />
        <div className="relative">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-rose-300">
              <Compass className="h-4 w-4" />
              <span className="text-[10px] font-bold uppercase tracking-[0.22em]">Kaiko / Discover</span>
            </div>
            {backTargetLabel && onNavigateBack && (
              <button
                type="button"
                onClick={onNavigateBack}
                title={`Back to ${backTargetLabel}`}
                className="inline-flex max-w-[320px] items-center gap-1.5 rounded-full border border-white/[0.12] bg-white/[0.06] px-3 py-1 text-xs font-semibold text-zinc-100 backdrop-blur-md transition hover:border-rose-400/50 hover:bg-rose-500/20 hover:text-white"
              >
                <ArrowLeft className="h-3.5 w-3.5 shrink-0 text-rose-300" />
                <span className="truncate">Back to {backTargetLabel}</span>
              </button>
            )}
          </div>
          <h1 className="mt-2.5 text-3xl font-black leading-tight tracking-tight text-white md:text-4xl">Find your next anime</h1>
          <p className="mt-2 max-w-3xl truncate text-sm leading-normal text-zinc-400">Browse seasonal lineups, follow what’s trending, and filter the catalog down to exactly what you want.</p>
        </div>
      </section>

      {/* Filter wrapper shares the warm neutral surface (bg-white/[0.025]). Inner controls keep their own styling. */}
      <section className="mb-5 rounded-2xl border border-white/[0.07] bg-white/[0.025] p-4 shadow-xl shadow-black/10 md:p-5">
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
            <label className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" />
              <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search titles, aliases, or Japanese names…" className="h-12 w-full rounded-xl border border-white/[0.09] bg-[#07060A] pl-11 pr-4 text-sm text-zinc-100 outline-none transition placeholder:text-zinc-600 focus:border-rose-400/50 focus:ring-2 focus:ring-rose-500/10" />
              {query && <button type="button" onClick={() => setQuery('')} className="absolute right-3 top-1/2 -translate-y-1/2 rounded-md px-2 py-1 text-[10px] font-semibold text-zinc-500 hover:text-white">Clear</button>}
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-4 rounded-2xl border border-white/[0.06] bg-[#0F0B15]/70 px-4 py-3">
            <div className="flex min-w-[220px] flex-1 items-center gap-3">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-rose-300/15 bg-rose-400/[0.08] text-rose-200"><CalendarDays className="h-4 w-4" /></span>
              <span className="min-w-0">
                <span className="block text-xs font-bold text-zinc-200">{debouncedQuery ? 'Limit search to a season' : 'Filter by season'}</span>
                <span className="mt-0.5 block text-[10px] text-zinc-500">Choose one season or include releases from every year.</span>
              </span>
            </div>
            <div role="group" aria-label="Season filter" className="inline-flex shrink-0 items-center rounded-xl border border-white/[0.08] bg-[#0c0910] p-1">
              <button
                type="button"
                aria-pressed={seasonFilterEnabled}
                onClick={() => setSeasonFilterEnabled(true)}
                className={`rounded-lg px-3 py-2 text-[11px] font-bold transition ${seasonFilterEnabled ? 'bg-[linear-gradient(135deg,#FF1E6D_0%,#A31246_100%)] text-white shadow-[0_4px_14px_rgba(255,30,109,0.35)]' : 'text-zinc-500 hover:text-zinc-200'}`}
              >One season</button>
              <button
                type="button"
                aria-pressed={!seasonFilterEnabled}
                onClick={() => setSeasonFilterEnabled(false)}
                className={`rounded-lg px-3 py-2 text-[11px] font-bold transition ${!seasonFilterEnabled ? 'bg-[linear-gradient(135deg,#FF1E6D_0%,#A31246_100%)] text-white shadow-[0_4px_14px_rgba(255,30,109,0.35)]' : 'text-zinc-500 hover:text-zinc-200'}`}
              >All seasons</button>
            </div>
            <div className="flex flex-wrap items-end gap-3 border-l border-white/[0.07] pl-4">
              <SelectField disabled={!seasonFilterEnabled} label="Season" value={season} onChange={(value) => setSeason(value as DiscoverSeason)} className="w-[145px]"
                options={SEASONS.map((entry) => ({ value: entry.value, label: entry.label }))}
              />
              <SelectField disabled={!seasonFilterEnabled} label="Year" value={String(year)} onChange={(value) => setYear(Number(value))} className="w-[115px]"
                options={availableYears.map((value) => ({ value: String(value), label: String(value) }))}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-7">
            {/* Multi-select Genre Dropdown */}
            <div ref={genreDropdownRef} className="relative flex min-w-0 flex-col gap-1.5">
              <span className="flex items-center justify-between text-[9px] font-bold uppercase tracking-[0.15em] text-zinc-500">
                <span>Genre</span>
                {selectedGenres.length > 0 && (
                  <span className="text-rose-400 font-extrabold">({selectedGenres.length})</span>
                )}
              </span>
              <button
                type="button"
                onClick={() => {
                  setIsStudioPickerOpen(false)
                  setIsGenrePickerOpen(!isGenrePickerOpen)
                }}
                className={`relative h-10 w-full appearance-none rounded-xl border px-3 pr-8 text-left text-xs font-semibold outline-none transition flex items-center justify-between ${
                  selectedGenres.length > 0
                    ? 'border-rose-400/50 bg-[#1d1320] text-rose-200 ring-1 ring-rose-500/20'
                    : 'border-white/[0.09] bg-[#0f0b15]/85 text-zinc-200 hover:border-white/20'
                }`}
              >
                <span className="truncate">
                  {selectedGenres.length === 0
                    ? 'All genres'
                    : selectedGenres.length <= 2
                    ? selectedGenres.join(', ')
                    : `${selectedGenres.slice(0, 2).join(', ')} (+${selectedGenres.length - 2})`}
                </span>
                <ChevronDown className={`pointer-events-none absolute right-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500 transition-transform ${isGenrePickerOpen ? 'rotate-180 text-rose-400' : ''}`} />
              </button>

              {/* Multi-select Dropdown Popover */}
              {isGenrePickerOpen && (
                <div className="glass-dropdown animate-pop-in absolute left-0 top-full z-50 mt-2 w-80 sm:w-96 rounded-2xl p-3.5">
                  <div className="flex items-center justify-between pb-2 border-b border-white/[0.07]">
                    <span className="text-xs font-bold text-white flex items-center gap-1.5">
                      <SlidersHorizontal className="h-3.5 w-3.5 text-rose-400" />
                      Filter Genres & Themes
                    </span>
                    {selectedGenres.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setSelectedGenres([])}
                        className="text-[10px] font-bold text-rose-400 hover:text-rose-300 transition-colors"
                      >
                        Clear ({selectedGenres.length})
                      </button>
                    )}
                  </div>

                  <div className="relative my-2.5">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
                    <input
                      value={genreSearch}
                      onChange={(e) => setGenreSearch(e.target.value)}
                      placeholder="Search genres or tags..."
                      className="h-8 w-full rounded-lg border border-white/[0.08] bg-[#0F0B15] pl-8 pr-3 text-xs text-zinc-200 placeholder:text-zinc-600 outline-none focus:border-rose-400/40"
                    />
                    {genreSearch && (
                      <button
                        type="button"
                        onClick={() => setGenreSearch('')}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-zinc-500 hover:text-white"
                      >
                        ×
                      </button>
                    )}
                  </div>

                  <div className="max-h-80 overflow-y-auto space-y-3 pr-1">
                    {/* Official Genres */}
                    {filteredOfficialGenres.length > 0 && (
                      <div>
                        <div className="mb-1.5 text-[10px] font-bold uppercase tracking-wider text-zinc-500">
                          Official Genres ({filteredOfficialGenres.length})
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {filteredOfficialGenres.map((g) => {
                            const isSelected = selectedGenres.includes(g)
                            return (
                              <button
                                key={g}
                                type="button"
                                onClick={() => toggleGenre(g)}
                                className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-all ${
                                  isSelected
                                    ? 'bg-[linear-gradient(135deg,#FF1E6D_0%,#A31246_100%)] text-white shadow-[0_4px_14px_rgba(255,30,109,0.35)]'
                                    : 'bg-white/[0.05] text-zinc-300 hover:bg-white/[0.1] hover:text-white'
                                }`}
                              >
                                {isSelected && <Check className="h-3 w-3" />}
                                <span>{g}</span>
                              </button>
                            )
                          })}
                        </div>
                      </div>
                    )}

                    {/* Demographics */}
                    {filteredDemographics.length > 0 && (
                      <div>
                        <div className="mb-1.5 text-[10px] font-bold uppercase tracking-wider text-zinc-500">
                          Demographics ({filteredDemographics.length})
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {filteredDemographics.map((t) => {
                            const isSelected = selectedGenres.includes(t)
                            return (
                              <button
                                key={t}
                                type="button"
                                onClick={() => toggleGenre(t)}
                                className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-all ${
                                  isSelected
                                    ? 'bg-violet-600 text-white shadow-md shadow-violet-950/40'
                                    : 'bg-white/[0.05] text-zinc-300 hover:bg-white/[0.1] hover:text-white'
                                }`}
                              >
                                {isSelected && <Check className="h-3 w-3" />}
                                <span>{t}</span>
                              </button>
                            )
                          })}
                        </div>
                      </div>
                    )}

                    {/* Settings & Worlds */}
                    {filteredSettings.length > 0 && (
                      <div>
                        <div className="mb-1.5 text-[10px] font-bold uppercase tracking-wider text-zinc-500">
                          Settings & Worlds ({filteredSettings.length})
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {filteredSettings.map((t) => {
                            const isSelected = selectedGenres.includes(t)
                            return (
                              <button
                                key={t}
                                type="button"
                                onClick={() => toggleGenre(t)}
                                className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-all ${
                                  isSelected
                                    ? 'bg-violet-600 text-white shadow-md shadow-violet-950/40'
                                    : 'bg-white/[0.05] text-zinc-300 hover:bg-white/[0.1] hover:text-white'
                                }`}
                              >
                                {isSelected && <Check className="h-3 w-3" />}
                                <span>{t}</span>
                              </button>
                            )
                          })}
                        </div>
                      </div>
                    )}

                    {/* Themes & Subgenres */}
                    {filteredThemes.length > 0 && (
                      <div>
                        <div className="mb-1.5 text-[10px] font-bold uppercase tracking-wider text-zinc-500">
                          Themes & Subgenres ({filteredThemes.length})
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {filteredThemes.map((t) => {
                            const isSelected = selectedGenres.includes(t)
                            return (
                              <button
                                key={t}
                                type="button"
                                onClick={() => toggleGenre(t)}
                                className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-all ${
                                  isSelected
                                    ? 'bg-violet-600 text-white shadow-md shadow-violet-950/40'
                                    : 'bg-white/[0.05] text-zinc-300 hover:bg-white/[0.1] hover:text-white'
                                }`}
                              >
                                {isSelected && <Check className="h-3 w-3" />}
                                <span>{t}</span>
                              </button>
                            )
                          })}
                        </div>
                      </div>
                    )}

                    {filteredOfficialGenres.length === 0 && filteredDemographics.length === 0 && filteredSettings.length === 0 && filteredThemes.length === 0 && (
                      <div className="py-6 text-center text-xs text-zinc-500">
                        No genres or themes match &ldquo;{genreSearch}&rdquo;
                      </div>
                    )}
                  </div>

                  <div className="mt-3 pt-2 border-t border-white/[0.07] flex items-center justify-between">
                    <span className="text-[10px] text-zinc-500">
                      Combine multiple genres to narrow down titles
                    </span>
                    <button
                      type="button"
                      onClick={() => setIsGenrePickerOpen(false)}
                      className="rounded-lg bg-white/[0.08] px-3 py-1 text-xs font-bold text-zinc-200 hover:bg-white/[0.15] hover:text-white transition-colors"
                    >
                      Done
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Single-select Studio Dropdown */}
            <div ref={studioDropdownRef} className="relative flex min-w-0 flex-col gap-1.5">
              <span className="flex items-center justify-between text-[9px] font-bold uppercase tracking-[0.15em] text-zinc-500">
                <span>Studio</span>
                {selectedStudio && (
                  <span className="text-rose-400 font-extrabold">(1)</span>
                )}
              </span>
              <button
                type="button"
                onClick={() => {
                  setIsGenrePickerOpen(false)
                  setIsStudioPickerOpen(!isStudioPickerOpen)
                }}
                className={`relative h-10 w-full appearance-none rounded-xl border px-3 pr-8 text-left text-xs font-semibold outline-none transition flex items-center justify-between ${
                  selectedStudio
                    ? 'border-rose-400/50 bg-[#1d1320] text-rose-200 ring-1 ring-rose-500/20'
                    : 'border-white/[0.09] bg-[#0f0b15]/85 text-zinc-200 hover:border-white/20'
                }`}
              >
                <span className="truncate">
                  {selectedStudio ? selectedStudio.name : 'All studios'}
                </span>
                <ChevronDown className={`pointer-events-none absolute right-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500 transition-transform ${isStudioPickerOpen ? 'rotate-180 text-rose-400' : ''}`} />
              </button>

              {isStudioPickerOpen && (
                <div className="glass-dropdown animate-pop-in absolute left-0 top-full z-50 mt-2 w-80 sm:w-96 rounded-2xl p-3.5">
                  <div className="flex items-center justify-between pb-2 border-b border-white/[0.07]">
                    <span className="text-xs font-bold text-white flex items-center gap-1.5">
                      <Building2 className="h-3.5 w-3.5 text-rose-400" />
                      Filter by Studio
                    </span>
                    {selectedStudio && (
                      <button
                        type="button"
                        onClick={() => selectStudio(null)}
                        className="text-[10px] font-bold text-rose-400 hover:text-rose-300 transition-colors"
                      >
                        Clear
                      </button>
                    )}
                  </div>

                  <div className="relative my-2.5">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
                    <input
                      value={studioSearch}
                      onChange={(e) => setStudioSearch(e.target.value)}
                      placeholder="Search studios..."
                      className="h-8 w-full rounded-lg border border-white/[0.08] bg-[#0F0B15] pl-8 pr-7 text-xs text-zinc-200 placeholder:text-zinc-600 outline-none focus:border-rose-400/40"
                    />
                    {studioSearch && (
                      <button
                        type="button"
                        onClick={() => setStudioSearch('')}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-zinc-500 hover:text-white"
                      >
                        ×
                      </button>
                    )}
                  </div>

                  <div className="max-h-80 overflow-y-auto space-y-3 pr-1">
                    <div>
                      <div className="mb-1.5 flex items-center justify-between text-[10px] font-bold uppercase tracking-wider text-zinc-500">
                        <span>
                          {studioSearch.trim().length >= 2
                            ? (studioSearching ? 'Searching studios…' : `Search Results (${studioOptions.length})`)
                            : `Popular Studios (${studioOptions.length})`}
                        </span>
                        {studioSearching && <LoaderCircle className="h-3 w-3 animate-spin text-rose-400" />}
                      </div>

                      {studioOptions.length > 0 ? (
                        <div className="flex flex-wrap gap-1.5">
                          {studioOptions.map((studio) => {
                            const isSelected = Boolean(
                              selectedStudio && (
                                (selectedStudio.id != null && studio.id != null && selectedStudio.id === studio.id) ||
                                selectedStudio.name.toLowerCase() === studio.name.toLowerCase()
                              )
                            )
                            return (
                              <button
                                key={studio.id != null ? `id-${studio.id}` : `name-${studio.name.toLowerCase()}`}
                                type="button"
                                onClick={() => selectStudio(studio)}
                                className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-all ${
                                  isSelected
                                    ? 'bg-[linear-gradient(135deg,#FF1E6D_0%,#A31246_100%)] text-white shadow-[0_4px_14px_rgba(255,30,109,0.35)]'
                                    : 'bg-white/[0.05] text-zinc-300 hover:bg-white/[0.1] hover:text-white'
                                }`}
                              >
                                {isSelected && <Check className="h-3 w-3" />}
                                <span>{studio.name}</span>
                              </button>
                            )
                          })}
                        </div>
                      ) : !studioSearching ? (
                        <div className="py-6 text-center text-xs text-zinc-500">
                          No studios match &ldquo;{studioSearch}&rdquo;
                        </div>
                      ) : null}
                    </div>
                  </div>

                  <div className="mt-3 pt-2 border-t border-white/[0.07] flex items-center justify-between">
                    <span className="text-[10px] text-zinc-500">
                      Select a studio to view its catalog
                    </span>
                    <button
                      type="button"
                      onClick={() => setIsStudioPickerOpen(false)}
                      className="rounded-lg bg-white/[0.08] px-3 py-1 text-xs font-bold text-zinc-200 hover:bg-white/[0.15] hover:text-white transition-colors"
                    >
                      Done
                    </button>
                  </div>
                </div>
              )}
            </div>

            <SelectField label="Format" value={format} onChange={setFormat}
              options={[{ value: '', label: 'All formats' }, ...FORMATS.map((entry) => ({ value: entry.value, label: entry.label }))]}
            />
            <SelectField label="Status" value={status} onChange={setStatus}
              options={[{ value: '', label: 'Any status' }, ...STATUSES.map((entry) => ({ value: entry.value, label: entry.label }))]}
            />
            <SelectField label="Minimum score" value={String(minScore)} onChange={(value) => setMinScore(Number(value))}
              options={[{ value: '0', label: 'Any score' }, ...[60, 70, 75, 80, 85, 90].map((value) => ({ value: String(value), label: `${value}+ / 100` }))]}
            />
            <SelectField label="Sort by" value={sort} onChange={(value) => {
              const nextSort = value as DiscoverSort
              setSort(nextSort)
              if (nextSort === 'RECENTLY_AIRED') {
                setSeasonFilterEnabled(false)
              }
            }}
              options={SORTS.filter((entry) => {
                if (entry.value === 'SEARCH_MATCH') return Boolean(debouncedQuery) && !selectedStudio
                if (entry.value === 'RECOMMENDATION' || entry.value === 'RECENTLY_AIRED') return !debouncedQuery
                return true
              }).map((entry) => ({ value: entry.value, label: entry.label }))}
            />
            <SelectField label="Age rating" value={ageRating} onChange={(value) => setAgeRating(value as DiscoverAgeRating)}
              options={[{ value: 'ALL', label: 'Any rating' }, ...['G', 'PG', 'PG-13', 'R-17+', 'R+', 'NR'].map((value) => ({
                value,
                label: value === 'G' ? 'G · All ages' : value === 'PG' ? 'PG · Parental guidance' : value === 'NR' ? 'NR · Not rated' : value,
              }))]}
            />
          </div>

          {/* Active Studio & Genre Chips */}
          {(selectedStudio || selectedGenres.length > 0) && (
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Active filters:</span>
              {selectedStudio && (
                <span className="inline-flex items-center gap-1.5 rounded-lg border border-violet-400/35 bg-violet-500/15 px-2.5 py-1 text-xs font-semibold text-violet-100">
                  <Building2 className="h-3 w-3 text-violet-300" />
                  <span>{selectedStudio.name}</span>
                  <button
                    type="button"
                    onClick={() => setSelectedStudio(null)}
                    className="rounded p-0.5 hover:bg-violet-500/30 hover:text-white transition-colors"
                    title={`Remove studio ${selectedStudio.name}`}
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              )}
              {selectedGenres.map((g) => (
                <span
                  key={g}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-rose-400/30 bg-rose-500/15 px-2.5 py-1 text-xs font-semibold text-rose-200"
                >
                  <span>{g}</span>
                  <button
                    type="button"
                    onClick={() => toggleGenre(g)}
                    className="rounded p-0.5 hover:bg-rose-500/30 hover:text-white transition-colors"
                    title={`Remove ${g}`}
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ))}
              <button
                type="button"
                onClick={() => {
                  setSelectedStudio(null)
                  setSelectedGenres([])
                }}
                className="ml-1 text-[11px] font-semibold text-zinc-400 hover:text-white transition-colors"
              >
                Clear all ({selectedGenres.length + (selectedStudio ? 1 : 0)})
              </button>
            </div>
          )}

          {(hasFilters || debouncedQuery || year !== current.year || season !== current.season) && (
            <div className="flex items-center justify-between border-t border-white/[0.06] pt-3">
              <span className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-600"><SlidersHorizontal className="h-3 w-3" />Filters active</span>
              <button type="button" onClick={resetAll} className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[10px] font-bold text-zinc-500 transition hover:bg-white/[0.05] hover:text-white"><RotateCcw className="h-3 w-3" />Reset all</button>
            </div>
          )}
        </div>
      </section>

      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-black text-white">
            {selectedStudio
              ? (debouncedQuery ? `“${debouncedQuery}” by ${selectedStudio.name}` : `${selectedStudio.name} anime`)
              : debouncedQuery
                ? `Results for “${debouncedQuery}”`
                : sort === 'RECOMMENDATION'
                  ? (seasonFilterEnabled ? `Recommended in ${selectedSeasonLabel}` : 'Recommended for you')
                  : sort === 'RECENTLY_AIRED'
                    ? (seasonFilterEnabled ? `Recently finished in ${selectedSeasonLabel}` : 'Recently finished')
                    : seasonFilterEnabled
                    ? `${selectedSeasonLabel} anime`
                    : sort === 'TRENDING_DESC'
                      ? 'Trending anime'
                      : sort === 'SCORE_DESC'
                        ? 'Top rated anime'
                        : sort === 'TITLE_ROMAJI'
                          ? 'All anime A–Z'
                          : 'Popular anime'}
          </h2>
          <p className="mt-1 text-xs text-zinc-500">{loading ? 'Loading catalog…' : `${visibleItems.length} titles loaded${hasNextPage ? ' · more available' : ''}`}</p>
        </div>
        {sort === 'RECOMMENDATION' && !debouncedQuery && userEntries && Object.keys(userEntries).length === 0 && (
          <span className="rounded-lg border border-violet-300/10 bg-violet-300/[0.04] px-3 py-2 text-[10px] text-zinc-500">Add titles to your list to improve recommendations.</span>
        )}
      </div>

      {error && items.length === 0 ? (
        <div className="rounded-2xl border border-rose-400/15 bg-rose-400/[0.04] px-6 py-14 text-center">
          <AlertCircle className="mx-auto h-7 w-7 text-rose-300" />
          <p className="mt-3 text-sm font-bold text-zinc-200">Couldn’t load this catalog</p>
          <p className="mx-auto mt-1 max-w-lg text-xs leading-relaxed text-zinc-500">{error}</p>
          <button type="button" onClick={() => setRefreshKey((value) => value + 1)} className="mt-4 rounded-xl bg-rose-500 px-4 py-2 text-xs font-bold text-white transition hover:bg-rose-400">Try again</button>
        </div>
      ) : loading ? (
        <div key="discover-skeleton" className="grid grid-cols-[repeat(auto-fill,minmax(180px,192px))] justify-between gap-x-4 gap-y-7">
          {Array.from({ length: 20 }, (_, index) => (
            <div key={index} aria-hidden="true">
              <div className="aspect-[2/3] rounded-2xl kaiko-shimmer" />
              <div className="mt-2 h-3 w-3/4 rounded-full kaiko-shimmer" />
            </div>
          ))}
        </div>
      ) : ageRating !== 'ALL' && ageRatingsPending && visibleItems.length === 0 ? (
        <div className="rounded-2xl border border-white/[0.08] bg-white/[0.025] py-14 text-center text-xs text-zinc-500">Checking age ratings…</div>
      ) : visibleItems.length === 0 ? (
        <div className="rounded-2xl border border-white/[0.08] bg-white/[0.025] py-20 text-center">
          <Compass className="mx-auto h-7 w-7 text-zinc-700" />
          <p className="mt-3 text-sm font-semibold text-zinc-300">{hasNextPage ? 'No matches on the loaded pages yet' : 'No anime found with these filters'}</p>
          <p className="mt-1 text-xs text-zinc-600">{hasNextPage ? 'More titles are available. Keep searching or adjust the filters.' : 'Try changing the season, search area, or filters.'}</p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-4">
            {hasNextPage && <button type="button" onClick={() => void loadMore()} disabled={loadingMore} className="inline-flex items-center gap-2 rounded-lg border border-white/[0.1] bg-white/[0.04] px-3 py-2 text-xs font-bold text-zinc-200 transition hover:border-rose-300/30 hover:bg-rose-500/10 disabled:cursor-wait disabled:opacity-60">{loadingMore ? <><LoaderCircle className="h-3.5 w-3.5 animate-spin" />Loading…</> : 'Search more titles'}</button>}
            {hasExtraStudioFilters && selectedStudio && (
              <button
                type="button"
                onClick={clearStudioExtraFilters}
                className="rounded-lg border border-rose-400/30 bg-rose-500/15 px-3 py-2 text-xs font-bold text-rose-200 transition hover:bg-rose-500/25 hover:text-white"
              >
                Show all {selectedStudio.name} anime
              </button>
            )}
            <button type="button" onClick={clearFilters} className="text-xs font-bold text-rose-300 transition hover:text-rose-200">Clear filters</button>
          </div>
        </div>
      ) : (
        <>
          <div key="discover-loaded" className="kaiko-reveal grid grid-cols-[repeat(auto-fill,minmax(180px,192px))] justify-between gap-x-4 gap-y-7">
            {visibleItems.map((item) => (
              <AnimeCard
                key={item.anilistId}
                item={item}
                showCatalogBadges
                ageRating={item.idMal != null ? ageRatings[item.idMal] : null}
                ageRatingLoaded={item.idMal == null || Object.prototype.hasOwnProperty.call(ageRatings, item.idMal)}
                badgeState={statusResolver.statusFor({ anilistId: item.anilistId, title: item.title, apiEpisodesCount: item.episodesCount ?? null })}
                titleLanguage={settings?.animeTitleLanguage}
                onClick={onSelectItem}
                onWatchTrailer={
                  onWatchTrailer
                    ? (cardItem) =>
                        onWatchTrailer({
                          title: cardItem.title,
                          anilistId: cardItem.anilistId,
                          idMal: cardItem.idMal,
                          trailer: cardItem.trailer ?? null,
                        })
                    : undefined
                }
              />
            ))}
          </div>
          {error && <div className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-400/15 bg-rose-400/[0.04] px-4 py-3 text-xs text-rose-200"><span>{error}</span><button type="button" onClick={() => void loadMore()} disabled={loadingMore} className="font-bold hover:text-white">Retry</button></div>}
          {hasNextPage && (
            <div ref={loadMoreSentinelRef} className="flex min-h-20 items-center justify-center py-6 text-xs text-zinc-500">
              {loadingMore ? (
                <span className="inline-flex items-center gap-2 rounded-xl border border-white/[0.08] bg-white/[0.03] px-4 py-2.5 font-semibold text-zinc-300 shadow-lg">
                  <LoaderCircle className="h-4 w-4 animate-spin text-rose-400" />
                  {ageRating !== 'ALL' ? 'Finding more matches…' : 'Loading more anime…'}
                </span>
              ) : (
                <span className="text-zinc-600">Scroll for more anime</span>
              )}
            </div>
          )}
        </>
      )}
    </div>
  )
}

// Memoized: the catalog grid can hold 100+ cards; App-level churn must not
// reconcile it.
export const DiscoverView = React.memo(DiscoverViewImpl);
