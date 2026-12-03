import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Film, Star } from 'lucide-react'
import type { RailItem } from '../../hooks/useCatalog'
import type { LocalBadgeState } from '../../hooks/useLocalStatus'
import { StatusBadges } from './StatusBadges'
import {
  AnimeHoverCardPortal,
  isPointerOverElement,
  isPrimaryPointerDown,
  preloadHoverBanner,
  registerHoverCardAnchor,
  registerPendingHoverCancel,
  scheduleScrollSettleHoverCheck,
  syncPointerPosition,
  type HoverCardData,
} from './AnimeHoverCard'
import { normalizeAgeRating } from '../../utils/ageRating'
import { resolveAnimeTitle, type TitleLanguagePreference } from '../../utils/title'
import { isScrollActive } from '../../utils/scrollState'
import { FadeImage } from './FadeImage'

export interface AnimeCardProps {
  item: RailItem
  badgeState?: LocalBadgeState | null
  /** Show AniList release state, format, and airing episode progress. */
  showCatalogBadges?: boolean
  eagerImage?: boolean
  ageRating?: string | null
  ageRatingLoaded?: boolean
  titleLanguage?: TitleLanguagePreference
  onClick: (item: RailItem) => void
  onWatchTrailer?: (item: RailItem) => void
}

function formatAgeRating(value: string | null): { label: string; description: string } {
  return {
    label: normalizeAgeRating(value),
    description: value || 'No MyAnimeList age rating available',
  }
}

/**
 * Compact poster card for catalog rails: fixed-width poster (2:3), score
 * chip, optional local-status badges over a subtle bottom gradient, and a
 * two-line clamped title underneath.
 */
const AnimeCardImpl: React.FC<AnimeCardProps> = ({ item, badgeState = null, showCatalogBadges = false, eagerImage = false, ageRating = null, ageRatingLoaded = false, titleLanguage = 'english', onClick }) => {
  const [imgError, setImgError] = useState(false)
  const [hoverOpen, setHoverOpen] = useState(false)
  const [hoverMounted, setHoverMounted] = useState(false)
  const hoverOpenRef = useRef(hoverOpen)
  hoverOpenRef.current = hoverOpen
  const hoverMountedRef = useRef(hoverMounted)
  hoverMountedRef.current = hoverMounted
  const cardRef = useRef<HTMLDivElement | null>(null)
  // Hover prefetch + Hayase-style preview card timers: arm on enter and cancel
  // on leave, so rapid cursor sweeps across a rail neither prefetch nor pop cards.
  const warmTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hoverOpenTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hoverCloseTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const cancelWarm = useCallback(() => {
    if (warmTimer.current) {
      clearTimeout(warmTimer.current)
      warmTimer.current = null
    }
  }, [])

  const clearHoverTimers = useCallback(() => {
    if (hoverOpenTimer.current) {
      clearTimeout(hoverOpenTimer.current)
      hoverOpenTimer.current = null
    }
    if (hoverCloseTimer.current) {
      clearTimeout(hoverCloseTimer.current)
      hoverCloseTimer.current = null
    }
  }, [])

  const cancelHoverClose = useCallback(() => {
    if (hoverCloseTimer.current) {
      clearTimeout(hoverCloseTimer.current)
      hoverCloseTimer.current = null
    }
  }, [])

  const closeHoverAnimated = useCallback(() => {
    clearHoverTimers()
    setHoverOpen(false)
  }, [clearHoverTimers])

  const scheduleHoverClose = useCallback(() => {
    if (hoverOpenTimer.current) {
      clearTimeout(hoverOpenTimer.current)
      hoverOpenTimer.current = null
    }
    if (hoverCloseTimer.current) clearTimeout(hoverCloseTimer.current)
    hoverCloseTimer.current = setTimeout(() => {
      hoverCloseTimer.current = null
      setHoverOpen(false)
    }, 140)
  }, [])

  const closeHoverImmediate = useCallback(() => {
    cancelWarm()
    clearHoverTimers()
    setHoverOpen(false)
    setHoverMounted(false)
  }, [cancelWarm, clearHoverTimers])

  const handleHoverExited = useCallback(() => {
    setHoverMounted(false)
  }, [])

  const cancelPendingHoverOpen = useCallback(() => {
    if (hoverOpenTimer.current) {
      clearTimeout(hoverOpenTimer.current)
      hoverOpenTimer.current = null
    }
    if (warmTimer.current) {
      clearTimeout(warmTimer.current)
      warmTimer.current = null
    }
  }, [])

  useEffect(() => registerPendingHoverCancel(cancelPendingHoverOpen), [cancelPendingHoverOpen])

  const armCardHover = useCallback(
    (delayMs: number) => {
      cancelHoverClose()
      if (isPrimaryPointerDown()) return
      if (isScrollActive()) {
        scheduleScrollSettleHoverCheck(160)
        return
      }
      if (item.anilistId != null && !warmTimer.current) {
        warmTimer.current = setTimeout(() => {
          warmTimer.current = null
          preloadHoverBanner(item.bannerUrl || item.trailer?.thumbnail)
        }, 200)
      }
      if (hoverMountedRef.current) {
        setHoverOpen(true)
        return
      }
      if (!hoverOpenRef.current && !hoverOpenTimer.current) {
        hoverOpenTimer.current = setTimeout(() => {
          hoverOpenTimer.current = null
          if (!isPrimaryPointerDown() && !isScrollActive() && isPointerOverElement(cardRef.current)) {
            preloadHoverBanner(item.bannerUrl || item.trailer?.thumbnail)
            setHoverMounted(true)
            setHoverOpen(true)
          }
        }, delayMs)
      }
    },
    [cancelHoverClose, item.anilistId, item.bannerUrl, item.trailer?.thumbnail],
  )

  useEffect(() => {
    return registerHoverCardAnchor(cardRef.current, () => {
      if (!hoverOpenRef.current) {
        armCardHover(60)
      }
    })
  }, [armCardHover])

  useEffect(() => {
    return () => {
      cancelWarm()
      clearHoverTimers()
    }
  }, [cancelWarm, clearHoverTimers])


  useEffect(() => {
    setImgError(false)
  }, [item.posterUrl])

  const showImage = !!item.posterUrl && !imgError
  const normalizedAgeRating = formatAgeRating(ageRating)
  const ageRatingTone = normalizedAgeRating.label === 'NR'
    ? 'text-zinc-200'
    : ['R-17+', 'R+', 'Rx'].includes(normalizedAgeRating.label)
      ? 'text-amber-200'
      : 'text-plum-200'
  const hasBadges =
    !!badgeState &&
    (badgeState.isDownloading ||
      badgeState.isOnPc ||
      badgeState.isWatched ||
      Boolean(badgeState.mediaBadge || badgeState.hasDubAudio) ||
      (badgeState.releaseBadges?.length ?? 0) > 0)
  const releaseLabel = item.status === 'RELEASING'
    ? 'Ongoing'
    : item.status === 'NOT_YET_RELEASED'
      ? 'Not released'
      : item.status === 'FINISHED'
        ? 'Finished'
        : item.status === 'HIATUS'
          ? 'On hiatus'
          : item.status === 'CANCELLED'
            ? 'Cancelled'
            : null
  const releaseClass = item.status === 'RELEASING'
    ? 'text-emerald-200'
    : item.status === 'NOT_YET_RELEASED'
      ? 'text-plum-200'
      : item.status === 'HIATUS' || item.status === 'CANCELLED'
        ? 'text-amber-200'
        : 'text-zinc-100'
  const formatLabel = item.format === 'TV'
    ? 'Series'
    : item.format === 'TV_SHORT'
      ? 'Short series'
      : item.format === 'MOVIE'
        ? 'Film'
        : item.format === 'OVA' || item.format === 'ONA' || item.format === 'SPECIAL' || item.format === 'MUSIC'
          ? item.format
          : null
  const airedEpisodes = item.airingEpisode != null ? Math.max(0, item.airingEpisode - 1) : null

  const displayTitle = item.rawTitle ? resolveAnimeTitle(item.rawTitle, item.synonyms, titleLanguage) : item.title

  const hoverData = useMemo<HoverCardData | null>(() => {
    if (!hoverMounted) return null
    return {
      anilistId: item.anilistId,
      idMal: item.idMal ?? null,
      title: displayTitle,
      posterUrl: item.posterUrl,
      bannerUrl: item.bannerUrl ?? null,
      trailer: item.trailer ?? null,
      description: item.description ?? null,
      format: item.format ?? null,
      status: item.status ?? null,
      episodesCount: item.episodesCount ?? null,
      airedEpisodes,
      season: item.season ?? null,
      seasonYear: item.seasonYear ?? null,
      averageScore: item.averageScore ?? null,
      genres: item.genres,
      badgeState,
    }
  }, [hoverMounted, item, displayTitle, airedEpisodes, badgeState])

  return (
    <div
      ref={cardRef}
      data-hover-card-anchor="true"
      onPointerDown={(e) => {
        if (e.button !== 0) return
        closeHoverImmediate()
      }}
      onClick={() => {
        closeHoverImmediate()
        onClick(item)
      }}
      onMouseEnter={(e) => {
        syncPointerPosition(e.clientX, e.clientY)
        armCardHover(320)
      }}
      onMouseLeave={() => {
        cancelWarm()
        scheduleHoverClose()
      }}
      className="anime-card group w-[180px] shrink-0 cursor-pointer transition-transform duration-150 hover:-translate-y-0.5 xl:w-[192px]"
    >
      <div
        className="relative aspect-[2/3] overflow-hidden rounded-2xl border border-white/[0.09] bg-zinc-900 shadow-md shadow-black/25 transition-colors group-hover:border-rose-300/40"
        style={{
          background: item.coverColor
            ? `linear-gradient(160deg, ${item.coverColor}30 0%, rgba(18, 13, 26, 0.92) 100%)`
            : 'linear-gradient(160deg, rgba(255, 255, 255, 0.045) 0%, rgba(16, 12, 24, 0.94) 100%)',
        }}
      >
        {showImage ? (
          <FadeImage
            src={item.posterUrl || ''}
            alt={displayTitle}
            draggable={false}
            loading={eagerImage ? 'eager' : 'lazy'}
            decoding="async"
            onError={() => setImgError(true)}
            className="w-full h-full object-cover group-hover:scale-105"
          />
        ) : (
          <div className="w-full h-full flex items-center justify-center bg-gradient-to-br from-zinc-900 to-zinc-950">
            <Film className="w-7 h-7 text-zinc-700" />
          </div>
        )}

        {showCatalogBadges && (
          <div className="absolute left-1.5 right-9 top-1.5 flex flex-wrap items-start gap-1">
            {item.seasonYear != null && (
              <span className="glass-pill inline-flex h-[18px] items-center justify-center rounded-md px-1.5 text-[9px] font-bold leading-none text-zinc-100">
                {item.seasonYear}
              </span>
            )}
            {releaseLabel && (
              <span className={`glass-pill inline-flex h-[18px] items-center justify-center rounded-md px-1.5 text-[9px] font-bold leading-none ${releaseClass}`}>
                {releaseLabel}
                {item.status === 'RELEASING' && item.episodesCount != null && airedEpisodes != null && (
                  <span className="ml-1 font-extrabold text-white">{airedEpisodes}/{item.episodesCount}</span>
                )}
                {item.status === 'RELEASING' && item.episodesCount != null && airedEpisodes == null && (
                  <span className="ml-1 font-semibold text-white/85">{item.episodesCount} eps</span>
                )}
              </span>
            )}
            {formatLabel && (
              <span className="glass-pill inline-flex h-[18px] items-center justify-center rounded-md px-1.5 text-[9px] font-bold leading-none text-zinc-100">
                {formatLabel}
              </span>
            )}
            <span
              title={ageRatingLoaded ? normalizedAgeRating.description : 'Loading MyAnimeList age rating…'}
              className={`glass-pill inline-flex h-[18px] items-center justify-center rounded-md px-1.5 text-[9px] font-bold leading-none ${ageRatingTone}`}
            >
              {item.idMal == null ? 'NR' : ageRatingLoaded ? normalizedAgeRating.label : '…'}
            </span>
          </div>
        )}

        {item.averageScore != null && (
          <div className="glass-pill absolute top-1.5 right-1.5 inline-flex h-[18px] items-center justify-center gap-1 rounded-md pl-1 pr-1.5 text-[10px] font-bold leading-none tabular-nums text-white">
            <Star className="w-2.5 h-2.5 shrink-0 fill-amber-400 text-amber-400" />
            <span>{Math.round(item.averageScore)}</span>
          </div>
        )}

        {hasBadges && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 via-black/55 to-transparent px-2 pb-2 pt-6">
            <StatusBadges state={badgeState} size="sm" />
          </div>
        )}
      </div>

      <h4 className="mt-1.5 text-xs leading-snug text-zinc-200 line-clamp-2" title={displayTitle}>
        {displayTitle}
      </h4>

      {hoverMounted && hoverData && cardRef.current && (
        <AnimeHoverCardPortal
          anchorEl={cardRef.current}
          open={hoverOpen}
          data={hoverData}
          onPrimaryClick={() => {
            closeHoverImmediate()
            onClick(item)
          }}
          onClose={closeHoverAnimated}
          onExited={handleHoverExited}
          onPointerEnterCard={cancelHoverClose}
          onPointerLeaveCard={scheduleHoverClose}
        />
      )}
    </div>
  )
}

// Memoized: rails and grids re-render often (ratings loading in, page merges);
// per-card props stay stable so each card skips reconciliation.
export const AnimeCard = React.memo(AnimeCardImpl)
