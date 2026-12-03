import React, { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Check, CheckCircle2, Clock3, Download, Film, Pause, Play, Subtitles, Trash2, Wand2, X } from 'lucide-react'
import { DownloadFolderMenu } from '../common/DownloadFolderMenu'
import type { Episode, PlaybackProgress, TorrentJob } from '../../types'
import { formatRelativeAirDate, formatTime } from '../../utils/format'
import { resolveEpisodeSubtitleBadge } from '../../utils/mediaBadges'
import { parseReleaseCore } from '../../lib/releaseParser/regexEngine.ts'
import { DownloadActionButton } from '../common/DownloadActionButton'
import { FadeImage, isFadeImageLoaded } from '../common/FadeImage'
import { PLACEHOLDER_EPISODE_IMAGE } from '../../utils/assets'

export interface EpisodeRowProps {
  number: string
  /** Real episode title; when absent the card reads a single "Episode N". */
  title?: string | null
  /** Render a single movie as a wide feature rather than a lone episode tile. */
  isFeatureFilm?: boolean
  thumbnailUrl?: string | null
  fallbackThumbnailUrl?: string | null
  /** Poster-derived hex color from the parent anime for dynamic loading backdrops. */
  accentColor?: string | null
  /** Poster/artwork-derived hue (0..360) fallback when hex coverColor is absent. */
  accentHue?: number | null
  /** True while remote episode metadata/previews are still being searched. */
  metadataLoading?: boolean
  airDate?: string | null
  local?: Episode
  remoteOnly?: boolean
  /** Episode has not aired yet: download is unavailable, air date is shown. */
  unaired?: boolean
  /** Ongoing (airing) title: cards show relative air times ("in 6 days" / "2 days ago"). */
  ongoing?: boolean
  watched?: boolean
  isDownloading?: boolean
  downloadProgress?: number
  playbackProgress?: PlaybackProgress
  torrentJob?: TorrentJob
  queuedForSearch?: boolean
  onPlay?: () => void
  onWhisper?: () => void
  onDownload?: () => void
  onDownloadLongPress?: () => void
  downloadRoots?: string[]
  selectedDownloadRoot?: string | null
  onSelectDownloadRoot?: (root: string) => void
  onDelete?: () => void
}

function fileProgressForEpisode(job: TorrentJob | undefined, episodeNumber: number): number | undefined {
  if (!job) return undefined
  const matching = (job.filesProgress || []).find((file) => {
    const parsed = parseReleaseCore(file.name)
    return parsed.episodeNumbers.includes(episodeNumber) || parsed.episodeNumber === episodeNumber
  })
  if (matching) return matching.progress
  // A job-level percentage is only episode-specific when exactly one episode
  // was selected. For multi-episode batches it falsely showed the same nearly
  // complete bar on every card and made completed files look stuck.
  if ((job.episodes?.length === 1 && job.episodes[0] === episodeNumber) || (!job.episodes?.length && job.episode === episodeNumber)) return job.progress
  return undefined
}

/** 16:9 episode tile shared visually with Library, with local and torrent state. */
export const EpisodeRow: React.FC<EpisodeRowProps> = ({
  number, title, isFeatureFilm = false, thumbnailUrl, fallbackThumbnailUrl, accentColor = null, accentHue = null, metadataLoading = false, airDate, local, remoteOnly = false, unaired = false, watched = false,
  isDownloading = false, downloadProgress, playbackProgress, torrentJob, queuedForSearch = false,
  onPlay, onWhisper, onDownload, onDownloadLongPress, downloadRoots = [], selectedDownloadRoot, onSelectDownloadRoot, onDelete,
}) => {
  const initialThumb = thumbnailUrl || fallbackThumbnailUrl || null
  const [imgError, setImgError] = useState(false)
  const [activeThumbnail, setActiveThumbnail] = useState(initialThumb)
  const [stableThumb, setStableThumb] = useState<string | null>(() =>
    initialThumb && isFadeImageLoaded(initialThumb) ? initialThumb : null,
  )
  const stableThumbRef = useRef(stableThumb)
  stableThumbRef.current = stableThumb
  const prevNumberRef = useRef(number)
  const episodeNumber = Number(number)
  const torrentProgress = fileProgressForEpisode(torrentJob, episodeNumber) ?? downloadProgress
  const localReady = Boolean(local) && !isDownloading
  const torrentActive = !localReady && !!torrentJob && ['queued', 'connecting', 'downloading', 'paused'].includes(torrentJob.status)
  const torrentFailed = !localReady && torrentJob?.status === 'error'
  const downloadActive = !localReady && (torrentActive || torrentFailed || queuedForSearch || isDownloading)
  const downloaded = localReady || torrentJob?.status === 'completed' || torrentJob?.status === 'seeding'
  const fileReceived = !downloaded && torrentProgress != null && torrentProgress >= 99.99 && torrentJob?.status === 'downloading'
  const watchedPercent = playbackProgress && playbackProgress.duration > 0
    ? Math.min(100, Math.round(playbackProgress.currentTime / playbackProgress.duration * 100))
    : 0
  const filmDuration = playbackProgress?.duration || local?.duration || 0
  const filmCurrentTime = playbackProgress?.currentTime || 0
  const filmCanResume = filmCurrentTime > 0 && !playbackProgress?.completed

  useEffect(() => {
    const episodeChanged = prevNumberRef.current !== number
    prevNumberRef.current = number
    const nextPreferred = thumbnailUrl || fallbackThumbnailUrl || null
    if (episodeChanged) {
      setStableThumb(nextPreferred && isFadeImageLoaded(nextPreferred) ? nextPreferred : null)
      setActiveThumbnail(nextPreferred)
      setImgError(false)
      return
    }
    setImgError(false)
    setActiveThumbnail((prevActive) => nextPreferred || stableThumbRef.current || prevActive || null)
  }, [number, thumbnailUrl, fallbackThumbnailUrl])

  // Circular progress ring around the download button while a torrent runs.
  // Without a measurable percent (queued/connecting/finding a release) the
  // ring spins as an indeterminate arc instead.
  const ringGradientId = useId().replace(/:/g, '')
  const ringRadius = 31
  const ringCircumference = 2 * Math.PI * ringRadius
  const ringPercent = downloadActive && !torrentFailed && torrentProgress != null
    ? Math.max(0, Math.min(100, torrentProgress))
    : null

  // "Episode 3 — Let Them Eat Cake" when a real title exists, a single
  // "Episode 3" otherwise (no "Episode 3 — Episode 3" or "EP 12 / Episode 12" duplication).
  const cleanTitle = title?.trim() || ''
  const hasRealTitle = Boolean(cleanTitle && !/^(?:episode|ep\.?)\s*\d+$/i.test(cleanTitle))
  const displayTitle = isFeatureFilm ? 'Full movie' : hasRealTitle ? `Episode ${number} — ${cleanTitle}` : `Episode ${number}`

  const airDateLabel = useMemo(() => {
    if (!airDate) return null
    const time = Date.parse(airDate)
    if (!Number.isFinite(time)) return null
    return new Date(time).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
  }, [airDate])

  // Relative airing time ("in 6 days" / "23 hours ago"), the ongoing-title
  // equivalent of AniList's episode list. Falls back to the absolute date.
  const relativeAir = useMemo(() => formatRelativeAirDate(airDate), [airDate])
  const subBadge = useMemo(() => resolveEpisodeSubtitleBadge(local), [local])

  const dynamicBackdropStyle = useMemo<React.CSSProperties>(() => {
    const hue = typeof accentHue === 'number' && Number.isFinite(accentHue) ? accentHue : 340
    if (accentColor) {
      return {
        background: `radial-gradient(ellipse 92% 85% at 22% 18%, ${accentColor}48 0%, transparent 66%), radial-gradient(ellipse 80% 80% at 86% 90%, hsla(${hue}, 68%, 42%, 0.24) 0%, transparent 62%), linear-gradient(155deg, ${accentColor}24 0%, #0d0914 100%)`,
      }
    }
    return {
      background: `radial-gradient(ellipse 92% 85% at 22% 18%, hsla(${hue}, 74%, 52%, 0.30) 0%, transparent 66%), radial-gradient(ellipse 80% 80% at 86% 90%, hsla(${(hue + 28) % 360}, 64%, 38%, 0.22) 0%, transparent 62%), linear-gradient(155deg, hsla(${hue}, 42%, 18%, 0.92) 0%, #0d0914 100%)`,
    }
  }, [accentColor, accentHue])

  const thumbImgClass = `h-full w-full object-cover ${!downloaded || downloadActive ? 'scale-105 blur-sm brightness-50' : 'group-hover:scale-105'}`
  const handleThumbError = () => {
    if (activeThumbnail === thumbnailUrl && fallbackThumbnailUrl && fallbackThumbnailUrl !== thumbnailUrl) {
      setActiveThumbnail(fallbackThumbnailUrl)
    } else if (stableThumb && activeThumbnail !== stableThumb) {
      setActiveThumbnail(stableThumb)
    } else {
      setImgError(true)
    }
  }

  return (
    <article className={`episode-card group relative rounded-2xl border bg-elevated shadow-sm transition hover:-translate-y-0.5 hover:shadow-xl hover:shadow-black/30 ${isFeatureFilm ? 'overflow-visible grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_1.15fr]' : 'overflow-hidden'} ${downloadActive ? 'border-rose-400/30' : 'border-white/[0.08] hover:border-white/15'}`}>
      <div
        style={dynamicBackdropStyle}
        className={`relative aspect-video overflow-hidden ${isFeatureFilm ? 'rounded-t-2xl sm:rounded-l-2xl sm:rounded-tr-none sm:aspect-auto sm:min-h-[250px]' : ''}`}
      >
        {activeThumbnail && !imgError ? (
          <>
            {stableThumb && stableThumb !== activeThumbnail && (
              <img
                src={stableThumb}
                alt=""
                loading="eager"
                className={thumbImgClass}
              />
            )}
            <FadeImage
              key={activeThumbnail}
              src={activeThumbnail}
              alt=""
              loading="lazy"
              onImageReady={() => setStableThumb(activeThumbnail)}
              onError={handleThumbError}
              className={stableThumb && stableThumb !== activeThumbnail ? `absolute inset-0 ${thumbImgClass}` : thumbImgClass}
            />
          </>
        ) : stableThumb ? (
          <img
            src={stableThumb}
            alt=""
            loading="lazy"
            className={thumbImgClass}
          />
        ) : (!metadataLoading || imgError) ? (
          <div className="relative flex h-full w-full items-center justify-center overflow-hidden">
            <FadeImage
              src={PLACEHOLDER_EPISODE_IMAGE}
              alt=""
              loading="lazy"
              className={`h-full w-full object-cover ${downloadActive ? 'scale-105 blur-sm brightness-50' : 'group-hover:scale-105'}`}
            />
          </div>
        ) : null}

        {watched && downloaded && <span title="Watched" className="kchip kchip-icon absolute right-2.5 top-2.5 z-10 !text-emerald-300"><Check className="h-3 w-3" strokeWidth={3} /></span>}

        {downloaded && !downloadActive && onPlay && (
          <button type="button" onClick={onPlay} title="Play episode" className="absolute inset-0 flex items-center justify-center bg-black/20 opacity-0 transition hover:opacity-100 focus:opacity-100">
            <span className="flex h-12 w-12 items-center justify-center rounded-full bg-[linear-gradient(135deg,#FF1E6D_0%,#A31246_100%)] text-white shadow-glow-crimson"><Play className="ml-0.5 h-5 w-5 fill-current" /></span>
          </button>
        )}

        {!downloaded && !downloadActive && onDownload && !unaired && (
          <div className="absolute inset-0 flex items-center justify-center">
            <DownloadActionButton type="button" onClick={onDownload} onLongPress={onDownloadLongPress || onDownload} title="Queue episode download · hold for manual search" className="flex h-12 w-12 items-center justify-center rounded-full border border-white/15 bg-white/[0.08] text-zinc-100 shadow-lg shadow-black/40 backdrop-blur-md transition hover:scale-110 hover:bg-rose-500/25 hover:text-rose-100 hover:border-rose-300/40 focus:outline-none focus:ring-2 focus:ring-rose-300/60">
              <Download className="h-5 w-5" />
            </DownloadActionButton>
          </div>
        )}

        {downloadActive && !torrentFailed && (
          <div className="absolute inset-0 flex flex-col items-center justify-center">
            <div className="relative flex h-[76px] w-[76px] items-center justify-center">
              <svg viewBox="0 0 72 72" className={`absolute inset-0 h-full w-full ${ringPercent == null ? 'release-search-ring' : '-rotate-90'}`}>
                <defs>
                  <linearGradient id={`ep-ring-${ringGradientId}`} x1="0%" y1="0%" x2="100%" y2="100%">
                    <stop offset="0%" stopColor="#B81450" />
                    <stop offset="55%" stopColor="#FF1E6D" />
                    <stop offset="100%" stopColor="#FF9DBB" />
                  </linearGradient>
                </defs>
                <circle cx="36" cy="36" r={ringRadius} fill="none" stroke="black" strokeOpacity="0.45" strokeWidth="5" />
                {ringPercent == null ? (
                  <circle cx="36" cy="36" r={ringRadius} fill="none" stroke={`url(#ep-ring-${ringGradientId})`} strokeWidth="5" strokeLinecap="round" className="release-search-ring__arc" />
                ) : (
                  <circle cx="36" cy="36" r={ringRadius} fill="none" stroke={`url(#ep-ring-${ringGradientId})`} strokeWidth="5" strokeLinecap="round" strokeDasharray={ringCircumference} strokeDashoffset={ringCircumference * (1 - ringPercent / 100)} className="transition-[stroke-dashoffset] duration-500 ease-out" />
                )}
              </svg>
              <div className={`flex h-12 w-12 items-center justify-center rounded-full border shadow-lg shadow-black/40 backdrop-blur-[2px] ${torrentJob?.status === 'paused' ? 'border-amber-100/30 bg-amber-300/20 text-amber-100' : 'border-rose-100/30 bg-rose-500/20 text-rose-100'}`}>
                {torrentJob?.status === 'paused' ? <Pause className="h-5 w-5" /> : <Download className="h-5 w-5" />}
              </div>
            </div>
            {ringPercent != null && <span className="mt-1 text-[11px] font-bold text-rose-100 drop-shadow">{Math.round(ringPercent)}%</span>}
          </div>
        )}

        {torrentFailed && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/45 px-3 text-center">
            <X className="h-5 w-5 text-rose-300" />
            {torrentJob?.error && <span className="line-clamp-2 max-w-full text-[10px] text-rose-200">{torrentJob.error}</span>}
            {onDownload && <DownloadActionButton type="button" onClick={onDownload} onLongPress={onDownloadLongPress || onDownload} className="rounded-full border border-rose-300/30 bg-rose-500/20 px-3 py-1 text-[10px] font-bold text-rose-100 transition hover:bg-rose-500/35">Retry</DownloadActionButton>}
          </div>
        )}

        {playbackProgress && playbackProgress.currentTime > 0 && downloaded && !downloadActive && (
          <div className="absolute bottom-0 left-0 right-0 h-[3px] bg-black/50"><div className={`h-full ${playbackProgress.completed ? 'bg-emerald-400' : 'bg-gradient-to-r from-rose-600 to-pink-300'}`} style={{ width: `${watchedPercent}%` }} /></div>
        )}

        {!isFeatureFilm && (playbackProgress?.currentTime || local?.duration || subBadge) && (
          <div className="pointer-events-none absolute left-2.5 top-2.5 z-10 flex max-w-[calc(100%-3rem)]">
            <span className="kchip" title={subBadge?.tooltip}>
              {subBadge && (
                <>
                  <span className={`kchip-dot ${subBadge.dotClass}`} />
                  {subBadge.label}
                  {(playbackProgress?.currentTime || local?.duration) ? <span className="kchip-sep" /> : null}
                </>
              )}
              {playbackProgress?.currentTime ? (
                <span className="kchip-num">{formatTime(playbackProgress.currentTime)} / {formatTime(playbackProgress.duration || local?.duration || 0)}</span>
              ) : local?.duration ? (
                <span className="kchip-num">{formatTime(local.duration)}</span>
              ) : null}
            </span>
          </div>
        )}
      </div>

      {isFeatureFilm ? (
        <div className="flex flex-col justify-center p-5 sm:p-8 lg:p-10">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex h-6 items-center justify-center rounded-full border px-2.5 text-[10px] font-bold uppercase leading-none tracking-[0.06em]" style={{ color: 'var(--anime-accent)', borderColor: 'var(--anime-accent-soft)', backgroundColor: 'var(--anime-accent-soft)' }}>Feature film</span>
            <span className={`inline-flex h-6 items-center justify-center rounded-full border px-2.5 text-[10px] font-semibold leading-none ${downloaded ? 'border-emerald-300/20 bg-emerald-300/10 text-emerald-200' : downloadActive ? 'border-rose-300/20 bg-rose-300/10 text-rose-200' : 'border-white/10 bg-black/20 text-zinc-400'}`}>
              {watched ? 'Watched' : downloaded ? 'Ready to watch' : downloadActive ? 'Downloading' : unaired ? 'Not yet released' : remoteOnly ? 'Not downloaded' : 'Available'}
            </span>
          </div>
          <h3 className="mt-4 text-2xl font-black tracking-tight text-white sm:text-3xl" title={displayTitle}>Full movie</h3>
          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-zinc-400">
            {filmDuration > 0 && <span className="inline-flex items-center gap-1.5"><Clock3 className="h-3.5 w-3.5" />{formatTime(filmDuration)}</span>}
            {(local?.hasEmbeddedDubtitles || local?.hasEmbeddedSubtitles) && <span className="inline-flex items-center gap-1.5" title={subBadge?.tooltip}><Subtitles className="h-3.5 w-3.5" />{local.hasEmbeddedDubtitles ? 'Subtitles included (CC/SDH)' : 'Subtitles included'}</span>}
            {playbackProgress && filmCurrentTime > 0 && <span className="font-mono text-zinc-300">{formatTime(filmCurrentTime)} watched</span>}
          </div>

          {playbackProgress && filmDuration > 0 && filmCurrentTime > 0 && (
            <div className="mt-5 max-w-lg">
              <div className="mb-1.5 flex justify-between text-[10px] font-medium text-zinc-500"><span>{watchedPercent}% watched</span><span>{formatTime(Math.max(0, filmDuration - filmCurrentTime))} left</span></div>
              <div className="h-1.5 overflow-hidden rounded-full bg-black/50"><div className="h-full rounded-full" style={{ width: `${watchedPercent}%`, backgroundColor: 'var(--anime-accent)' }} /></div>
            </div>
          )}

          <div className="mt-6 flex flex-wrap items-center gap-2.5">
            {downloaded && onPlay && <button type="button" onClick={onPlay} className="btn-primary inline-flex items-center gap-2 rounded-xl px-5 py-3 text-sm font-bold text-white transition hover:-translate-y-0.5"><Play className="h-4 w-4 fill-current" />{filmCanResume ? 'Resume movie' : watched ? 'Watch again' : 'Play movie'}</button>}
            {!downloaded && onDownload && !unaired && <DownloadActionButton type="button" onClick={onDownload} onLongPress={onDownloadLongPress || onDownload} title="Download movie · hold for manual search" className="btn-glass inline-flex items-center gap-2 rounded-xl px-5 py-3 text-sm font-bold text-zinc-200 transition"><Download className="h-4 w-4" />Download movie</DownloadActionButton>}
            {onWhisper && <button type="button" onClick={onWhisper} title="Generate subtitles" className="btn-glass inline-flex items-center gap-2 rounded-xl px-4 py-3 text-xs font-semibold text-zinc-200 transition"><Wand2 className="h-4 w-4 text-rose-300/90" /><span>Subtitles</span></button>}
            {onDelete && <button type="button" onClick={onDelete} title="Delete downloaded movie" className="btn-glass inline-flex items-center gap-2 rounded-xl px-4 py-3 text-xs font-semibold text-zinc-300 transition hover:text-rose-200"><Trash2 className="h-4 w-4 transition-colors group-hover:text-rose-400" /><span>Delete file</span></button>}
            {!downloaded && onDownload && !unaired && downloadRoots.length > 1 && (
              <DownloadFolderMenu
                roots={downloadRoots}
                selectedRoot={selectedDownloadRoot || downloadRoots[0]}
                onSelect={(root) => onSelectDownloadRoot?.(root)}
                triggerVariant="standalone"
              />
            )}
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-2 px-3 py-2">
          <div className="min-w-0 flex-1">
            <div className="ep-meta flex items-center gap-1.5 truncate">
              {hasRealTitle ? (
                <span className="ep-kicker !tracking-[0.12em]">EP {String(number).padStart(2, '0')}</span>
              ) : unaired || relativeAir?.future ? (
                <span className="ep-kicker !tracking-[0.12em] !text-cyan-300/90">UPCOMING</span>
              ) : downloadActive ? (
                <span className="ep-kicker !tracking-[0.12em]">DOWNLOADING</span>
              ) : watched ? (
                <span className="ep-kicker !tracking-[0.12em] !text-emerald-300">WATCHED</span>
              ) : downloaded || local ? (
                <span className="ep-kicker !tracking-[0.12em]">DOWNLOADED</span>
              ) : remoteOnly ? (
                <span className="ep-kicker !tracking-[0.12em] !text-zinc-400">NOT DOWNLOADED</span>
              ) : (
                <span className="ep-kicker !tracking-[0.12em]">EPISODE</span>
              )}
              {relativeAir && (
                <span className={`truncate ${relativeAir.future ? '!text-cyan-200/80' : ''}`} title={airDateLabel || undefined}>
                  · {relativeAir.future ? `Airs ${relativeAir.label}` : relativeAir.label}
                </span>
              )}
              {!downloaded && !downloadActive && remoteOnly && !unaired && hasRealTitle && <span className="truncate opacity-60">· Not downloaded</span>}
              {unaired && !relativeAir && <span className="truncate" title={airDateLabel || undefined}>· Airs soon</span>}
            </div>
            <h3 className="ep-title mt-0.5 truncate" title={displayTitle}>{hasRealTitle ? cleanTitle : `Episode ${number}`}</h3>
          </div>
          {(onWhisper || onDelete) && (
            <div className="flex shrink-0 items-center opacity-60 transition group-hover:opacity-100">
              {onWhisper && <button type="button" onClick={onWhisper} title="Generate subtitles" className="flex h-7 w-7 items-center justify-center rounded-full text-zinc-300 transition hover:bg-indigo-400/15 hover:text-indigo-200"><Wand2 className="h-3.5 w-3.5" /></button>}
              {onDelete && <button type="button" onClick={onDelete} title="Delete downloaded episode" className="flex h-7 w-7 items-center justify-center rounded-full text-zinc-300 transition hover:bg-rose-400/15 hover:text-rose-300"><Trash2 className="h-3.5 w-3.5" /></button>}
            </div>
          )}
        </div>
      )}
    </article>
  )
}
