import React, { useState, useEffect, useRef, useMemo } from 'react';
import { X, Play, CheckCircle2, ListVideo, Film } from 'lucide-react';
import { Episode, PlaybackProgress } from '../../types';
import { formatTime, cleanEpisodeTitle, cleanSeriesTitle, formatEpisodeDisplayTitle, isFolderMovie, resolveEpisodeBadgeLabel } from '../../utils/format';
import { parseReleaseCore } from '../../lib/releaseParser/regexEngine';
import { PLACEHOLDER_EPISODE_IMAGE } from '../../utils/assets';

interface EpisodeDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  closeOnBackdrop: boolean;
  closeOnMouseLeave: boolean;
  episodes: Episode[];
  currentEpisode: Episode;
  history: Record<string, PlaybackProgress>;
  autoPlayNext: boolean;
  onToggleAutoPlayNext: () => void;
  onSelectEpisode: (episode: Episode) => void;
  animeTitle?: string;
  folderPath?: string;
  anilistId?: number | null;
  remoteEpisodes?: Map<number, { title: string | null; thumbnailUrl: string | null }>;
  isMovie?: boolean;
}

interface EpisodeItemProps {
  episode: Episode;
  isPlaying: boolean;
  progress?: PlaybackProgress;
  onSelect: () => void;
  isCurrentRef?: (el: HTMLDivElement | null) => void;
  remoteInfo?: { title: string | null; thumbnailUrl: string | null };
  isMovie?: boolean;
}

const EpisodeDrawerItem: React.FC<EpisodeItemProps> = ({
  episode,
  isPlaying,
  progress,
  onSelect,
  isCurrentRef,
  remoteInfo,
  isMovie = false,
}) => {
  const primaryThumbnail = remoteInfo?.thumbnailUrl || episode.kitsuThumbnail || null;
  const fallbackThumbnail = episode.thumbnailUrl || null;

  const [imgError, setImgError] = useState(false);
  const [activeImgUrl, setActiveImgUrl] = useState<string | null>(primaryThumbnail || fallbackThumbnail);
  const [retryCount, setRetryCount] = useState(0);
  const parsed = useMemo(() => cleanEpisodeTitle(episode.fileName), [episode.fileName]);

  useEffect(() => {
    setActiveImgUrl(primaryThumbnail || fallbackThumbnail);
    setImgError(false);
    setRetryCount(0);
  }, [primaryThumbnail, fallbackThumbnail]);

  const handleImgError = () => {
    if (activeImgUrl === primaryThumbnail && fallbackThumbnail) {
      setActiveImgUrl(fallbackThumbnail);
    } else if (fallbackThumbnail && activeImgUrl?.startsWith(fallbackThumbnail) && retryCount < 3) {
      setTimeout(() => {
        setRetryCount((c) => c + 1);
        setActiveImgUrl(`${fallbackThumbnail}&retry=${Date.now()}`);
      }, 1000);
    } else {
      setImgError(true);
    }
  };

  const percentWatched =
    progress && progress.duration > 0
      ? Math.min(100, Math.round((progress.currentTime / progress.duration) * 100))
      : 0;

  const officialTitle = remoteInfo?.title || episode.kitsuTitle || episode.episodeTitle;
  const fullDisplayTitle = useMemo(
    () => formatEpisodeDisplayTitle(parsed.displayTitle, officialTitle),
    [parsed.displayTitle, officialTitle]
  );

  return (
    <div
      ref={isCurrentRef}
      onClick={onSelect}
      className={`group relative p-3 rounded-2xl cursor-pointer transition-all duration-200 border flex items-center space-x-3.5 ${
        isPlaying
          ? 'bg-rose-950/55 border-rose-400/55 shadow-[0_0_22px_rgba(255,30,109,0.18)]'
          : 'bg-black/35 border-white/[0.08] hover:bg-black/50 hover:border-white/20'
      }`}
    >
      {/* Thumbnail Card (16:9 aspect) */}
      <div className="relative w-32 sm:w-36 aspect-video rounded-xl overflow-hidden shrink-0 bg-zinc-950 border border-white/10 shadow-sm">
        {!imgError && activeImgUrl ? (
          <img
            src={activeImgUrl}
            alt={episode.fileName}
            onError={handleImgError}
            className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105"
            loading="lazy"
          />
        ) : (
          <div className="relative w-full h-full flex items-center justify-center bg-[#0e0915] overflow-hidden">
            <img
              src={PLACEHOLDER_EPISODE_IMAGE}
              alt=""
              className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105"
              loading="lazy"
            />
            <span className="absolute bottom-1 right-1 px-1 py-0.5 rounded text-[9px] font-bold bg-black/75 text-zinc-300 border border-white/10">
              {resolveEpisodeBadgeLabel(parsed.episodeLabel, isMovie, episode.fileName, episode.kitsuTitle, episode.episodeTitle)}
            </span>
          </div>
        )}

        {/* Active Now Playing Indicator / Hover Play Overlay */}
        {isPlaying ? (
          <div className="absolute inset-0 bg-rose-950/40 backdrop-blur-[1px] flex items-center justify-center">
            <div className="w-8 h-8 rounded-full bg-[linear-gradient(135deg,#FF1E6D_0%,#A31246_100%)] text-white flex items-center justify-center shadow-glow-crimson-sm ring-2 ring-white/20">
              <Play className="w-4 h-4 ml-0.5 fill-white" />
            </div>
            <div className="absolute bottom-1 right-1 px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider bg-rose-600 text-white flex items-center space-x-1 shadow-sm">
              <span className="w-1.5 h-1.5 rounded-full bg-white animate-pulse" />
              <span>Playing</span>
            </div>
          </div>
        ) : (
          <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center backdrop-blur-[1px]">
            <div className="w-8 h-8 rounded-full bg-[linear-gradient(135deg,#FF1E6D_0%,#A31246_100%)] text-white flex items-center justify-center shadow-md transform group-hover:scale-110 transition-transform">
              <Play className="w-4 h-4 ml-0.5 fill-white" />
            </div>
          </div>
        )}

        {/* Watch Progress Bar */}
        {progress && progress.currentTime > 0 && (
          <div className="absolute bottom-0 left-0 right-0 h-1 bg-zinc-900/80">
            <div
              className={`h-full ${progress.completed ? 'bg-emerald-500' : 'bg-red-600'}`}
              style={{ width: `${percentWatched}%` }}
            />
          </div>
        )}
      </div>

      {/* Episode Details */}
      <div className="flex-1 min-w-0 flex flex-col justify-center py-0.5">
        {/* Main Title Row */}
        <div className="flex items-center justify-between gap-1.5">
          <h4
            className={`text-xs sm:text-sm font-semibold line-clamp-2 leading-tight [text-shadow:0_1px_2px_rgba(0,0,0,0.65)] ${
              isPlaying ? 'text-rose-300 font-bold' : 'text-zinc-100 group-hover:text-white'
            }`}
            title={fullDisplayTitle}
          >
            {fullDisplayTitle}
          </h4>

          {progress?.completed && (
            <span title="Completed">
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            </span>
          )}
        </div>

        {/* Timestamp Footer */}
        <div className="mt-1.5 text-[11px] text-zinc-300/90 font-mono [text-shadow:0_1px_2px_rgba(0,0,0,0.65)]">
          {progress && progress.currentTime > 0 ? (
            <span>
              {formatTime(progress.currentTime)} / {formatTime(progress.duration || episode.duration || 0)}
            </span>
          ) : (
            <span className="text-zinc-300/75">
              {episode.duration && episode.duration > 0 ? formatTime(episode.duration) : 'Unwatched'}
            </span>
          )}
        </div>
      </div>
    </div>
  );
};

export const EpisodeDrawer: React.FC<EpisodeDrawerProps> = ({
  isOpen,
  onClose,
  closeOnBackdrop,
  closeOnMouseLeave,
  episodes,
  currentEpisode,
  history,
  autoPlayNext,
  onToggleAutoPlayNext,
  onSelectEpisode,
  animeTitle,
  folderPath,
  anilistId,
  remoteEpisodes,
  isMovie,
}) => {
  const activeElementRef = useRef<HTMLDivElement | null>(null);
  const resolvedIsMovie = isMovie ?? isFolderMovie({ folderName: animeTitle || '', episodes });

  // Close drawer on Escape key when open
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  // Auto-scroll to current episode on drawer open
  useEffect(() => {
    if (isOpen && activeElementRef.current) {
      const timer = setTimeout(() => {
        activeElementRef.current?.scrollIntoView({
          behavior: 'smooth',
          block: 'nearest',
        });
      }, 150);
      return () => clearTimeout(timer);
    }
  }, [isOpen]);

  // Remote episodes enrichment when anilistId is available
  const [internalRemoteEpisodes, setInternalRemoteEpisodes] = useState<Map<number, { title: string | null; thumbnailUrl: string | null }>>(new Map());

  useEffect(() => {
    if (remoteEpisodes && remoteEpisodes.size > 0) return;
    if (!anilistId) return;
    const api = window.electronAPI;
    if (!api?.getRemoteEpisodes) return;

    let cancelled = false;
    api.getRemoteEpisodes(anilistId).then((res) => {
      if (cancelled || !res?.episodes) return;
      const map = new Map<number, { title: string | null; thumbnailUrl: string | null }>();
      for (const ep of res.episodes) {
        if (typeof ep.number === 'number' && (ep.title || ep.thumbnailUrl)) {
          map.set(ep.number, { title: ep.title, thumbnailUrl: ep.thumbnailUrl });
        }
      }
      setInternalRemoteEpisodes(map);
    }).catch(() => {});

    const unsub = api.onRemoteEpisodesUpdated?.((id, res) => {
      if (cancelled || id !== anilistId || !res?.episodes) return;
      const map = new Map<number, { title: string | null; thumbnailUrl: string | null }>();
      for (const ep of res.episodes) {
        if (typeof ep.number === 'number' && (ep.title || ep.thumbnailUrl)) {
          map.set(ep.number, { title: ep.title, thumbnailUrl: ep.thumbnailUrl });
        }
      }
      setInternalRemoteEpisodes(map);
    });

    return () => {
      cancelled = true;
      unsub?.();
    };
  }, [anilistId, remoteEpisodes]);

  const effectiveRemoteEpisodes = (remoteEpisodes && remoteEpisodes.size > 0) ? remoteEpisodes : internalRemoteEpisodes;

  // Series Title for Header (API / Cache anime title first, then parsed series title)
  const seriesName = useMemo(() => {
    if (animeTitle && animeTitle.trim()) {
      return animeTitle.trim();
    }
    const sampleFile = episodes[0]?.fileName || currentEpisode.fileName || '';
    const parsedEp = cleanEpisodeTitle(sampleFile);
    if (parsedEp.seriesTitle && parsedEp.seriesTitle.trim()) {
      return parsedEp.seriesTitle.trim();
    }
    if (folderPath) {
      const fromFolder = cleanSeriesTitle(folderPath.split(/[/\\]/).filter(Boolean).pop() || '');
      if (fromFolder && fromFolder.trim()) {
        return fromFolder.trim();
      }
    }
    return '';
  }, [animeTitle, episodes, currentEpisode, folderPath]);

  return (
    <div
      className={`fixed inset-0 z-50 flex justify-end select-none overflow-hidden ${
        isOpen ? 'pointer-events-auto' : 'pointer-events-none'
      }`}
    >
      <div
        className={`absolute inset-0 bg-black/35 transition-opacity duration-300 ease-out ${
          isOpen ? 'opacity-100' : 'opacity-0'
        }`}
        onClick={closeOnBackdrop ? onClose : undefined}
      />
      <div
        className={`relative z-10 w-full sm:max-w-md md:max-w-[480px] h-full bg-[#09070f]/80 backdrop-blur-2xl border-l border-white/[0.1] p-6 flex flex-col transition-[transform,box-shadow] duration-400 ease-[cubic-bezier(0.16,1,0.3,1)] transform ${
          isOpen
            ? 'translate-x-0 shadow-[-25px_0_60px_rgba(0,0,0,0.85)]'
            : 'translate-x-full shadow-none'
        }`}
        style={{
          backdropFilter: 'blur(40px) saturate(135%) brightness(0.75)',
          WebkitBackdropFilter: 'blur(40px) saturate(135%) brightness(0.75)',
        }}
        onClick={(e) => e.stopPropagation()}
        onPointerLeave={closeOnMouseLeave ? onClose : undefined}
      >
        {/* Header */}
        <div className="flex items-center justify-between pb-4 border-b border-white/[0.08]">
          <div className="flex items-center space-x-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-red-600/20 border border-red-500/35 flex items-center justify-center shrink-0">
              <ListVideo className="w-5 h-5 text-red-400" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center space-x-2">
                <h3 className="text-base font-bold text-white tracking-tight [text-shadow:0_1px_2px_rgba(0,0,0,0.65)]">Episodes</h3>
                <span className="px-2 py-0.5 rounded-full text-xs bg-black/40 text-zinc-200 font-semibold border border-white/10">
                  {episodes.length}
                </span>
              </div>
              {seriesName && (
                <p className="text-xs text-zinc-300/85 truncate mt-0.5 [text-shadow:0_1px_2px_rgba(0,0,0,0.65)]" title={seriesName}>
                  {seriesName}
                </p>
              )}
            </div>
          </div>

          <button
            onClick={onClose}
            className="p-2 rounded-xl text-zinc-300 hover:text-white hover:bg-white/10 transition-colors"
            aria-label="Close Episodes Drawer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Auto Play Next Toggle */}
        <div className="py-2.5 px-3.5 my-3 rounded-xl bg-black/30 border border-white/[0.08] flex items-center justify-between">
          <span className="text-xs font-medium text-zinc-100 [text-shadow:0_1px_2px_rgba(0,0,0,0.65)]">Auto-play Next Episode</span>
          <button
            onClick={onToggleAutoPlayNext}
            className={`w-10 h-5 rounded-full p-0.5 transition-colors duration-200 ${
              autoPlayNext ? 'bg-[linear-gradient(135deg,#FF1E6D_0%,#A31246_100%)] shadow-glow-crimson-sm' : 'bg-white/15'
            }`}
            aria-label="Toggle Auto-play Next Episode"
          >
            <div
              className={`w-4 h-4 rounded-full bg-white shadow-md transition-transform duration-200 ${
                autoPlayNext ? 'translate-x-5' : 'translate-x-0'
              }`}
            />
          </button>
        </div>

        {/* Episode List */}
        <div className="flex-1 overflow-y-auto space-y-2.5 pr-1.5 scrollbar-thin scrollbar-thumb-zinc-700">
          {episodes.map((ep) => {
            const isPlaying = ep.filePath === currentEpisode.filePath;
            const progress = history[ep.filePath];
            const parsedCore = parseReleaseCore(ep.fileName);
            const epNum = parsedCore.episodeNumber ?? parsedCore.episodeNumbers[0] ?? (ep.episodeNumber ? parseInt(ep.episodeNumber.replace(/\D/g, ''), 10) : null);
            const remoteInfo = epNum !== null && Number.isFinite(epNum) ? effectiveRemoteEpisodes.get(epNum) : undefined;

            return (
              <EpisodeDrawerItem
                key={ep.filePath}
                episode={ep}
                isPlaying={isPlaying}
                progress={progress}
                remoteInfo={remoteInfo}
                isMovie={resolvedIsMovie}
                onSelect={() => {
                  onSelectEpisode(ep);
                  onClose();
                }}
                isCurrentRef={isPlaying ? (el) => (activeElementRef.current = el) : undefined}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
};
