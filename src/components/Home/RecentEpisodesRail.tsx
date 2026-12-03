import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Play, Clock3 } from 'lucide-react'
import type { AnimeFolder, Episode, PlaybackProgress, RemoteEpisodesResult } from '../../types'
import { cleanEpisodeTitle, formatTime, isFolderMovie, resolveEpisodeBadgeLabel } from '../../utils/format'
import { parseReleaseCore } from '../../lib/releaseParser/regexEngine.ts'
import { HorizontalScroller } from '../common/HorizontalScroller'
import { FadeImage } from '../common/FadeImage'
import { PLACEHOLDER_EPISODE_IMAGE } from '../../utils/assets'

interface RecentEpisodesRailProps {
  folders: AnimeFolder[]
  history: Record<string, PlaybackProgress>
  onPlay: (episode: Episode, startAt?: number) => void
}

interface RecentEpisode {
  folder: AnimeFolder
  episode: Episode
  progress: PlaybackProgress
}

interface RemoteEpisodeMeta {
  title: string | null
  thumbnailUrl: string | null
}

function titleLooksLikeRelease(value: string): boolean {
  return /[\[\]]/.test(value) || /\b(?:2160p|1080p|720p|web[- ]?rip|web[- ]?dl|bluray|h\.?265|x265|hevc|e[- ]?ac[- ]?3|multi[- ]audio|dual[- ]audio|repack)\b/i.test(value)
}

const RecentEpisodesRailImpl: React.FC<RecentEpisodesRailProps> = ({ folders, history, onPlay }) => {
  const recent = useMemo(() => {
    const episodesByPath = new Map<string, { folder: AnimeFolder; episode: Episode }>()
    for (const folder of folders) {
      for (const episode of folder.episodes) {
        episodesByPath.set(episode.filePath.toLowerCase(), { folder, episode })
      }
    }

    const seen = new Set<string>()
    return Object.values(history)
      .filter((progress) => progress && !progress.completed && progress.currentTime > 0 && progress.lastWatchedAt > 0)
      .sort((a, b) => b.lastWatchedAt - a.lastWatchedAt)
      .flatMap((progress): RecentEpisode[] => {
        const key = progress.filePath.toLowerCase()
        if (seen.has(key)) return []
        seen.add(key)
        const match = episodesByPath.get(key)
        if (!match || match.episode.isDownloading) return []
        return [{ ...match, progress }]
      })
      .slice(0, 20)
  }, [folders, history])

  // API enrichment: local titles/thumbnails are often missing (release-name
  // files, movies) — the remote episode list (cached pipeline) fills them.
  // Episode numbers are parsed from the file names ("S02E01" etc.) — the
  // stored episodeNumber field is a label, not always numeric.
  //
  // Cancellation is NOT used here: `history` identity churns on every
  // progress poll, which re-runs this effect — a cancelled-style restart
  // would cancel in-flight fetches before they ever complete (observed:
  // enrichment starved itself, tiles stuck on "Episode N"). Instead each id
  // is fetched once, results merge incrementally, and a content signature
  // skips no-op re-runs.
  const [remoteMeta, setRemoteMeta] = useState<Map<string, RemoteEpisodeMeta>>(new Map());
  const wantedRef = useRef<Map<number, Set<number>>>(new Map());
  const lastSignatureRef = useRef<string>('');
  const pendingIdsRef = useRef<Set<number>>(new Set());
  const enrichedIdsRef = useRef<Set<number>>(new Set());

  const applyRemoteEpisodes = useCallback((anilistId: number, result?: RemoteEpisodesResult | null) => {
    const numbers = wantedRef.current.get(anilistId);
    const episodes = result?.episodes ?? [];
    if (episodes.length > 0) {
      enrichedIdsRef.current.add(anilistId);
    }
    if (!numbers || episodes.length === 0) return;
    const hits = new Map<string, RemoteEpisodeMeta>();
    for (const ep of episodes) {
      if (!numbers.has(ep.number) || (!ep.title && !ep.thumbnailUrl)) continue;
      hits.set(`${anilistId}:${ep.number}`, { title: ep.title, thumbnailUrl: ep.thumbnailUrl });
    }
    if (hits.size > 0) {
      setRemoteMeta((prev) => {
        const merged = new Map(prev);
        for (const [key, value] of hits) {
          const existing = merged.get(key);
          merged.set(key, {
            title: value.title || existing?.title || null,
            thumbnailUrl: value.thumbnailUrl || existing?.thumbnailUrl || null,
          });
        }
        return merged;
      });
    }
  }, []);

  useEffect(() => {
    const wanted = new Map<number, Set<number>>();
    for (const { folder, episode } of recent) {
      if (folder.anilistId == null) continue;
      const num = parseReleaseCore(episode.fileName).episodeNumbers[0];
      if (!Number.isInteger(num) || num <= 0) continue;
      const numbers = wanted.get(folder.anilistId) ?? new Set<number>();
      numbers.add(num);
      wanted.set(folder.anilistId, numbers);
    }
    wantedRef.current = wanted;
    const signature = [...wanted.entries()]
      .map(([id, numbers]) => `${id}:${[...numbers].sort((a, b) => a - b).join(',')}`)
      .sort()
      .join('|');
    if (signature === lastSignatureRef.current) return;
    lastSignatureRef.current = signature;
    const api = window.electronAPI;
    if (!api?.getRemoteEpisodes || wanted.size === 0) return;
    const queue = Array.from(wanted.keys()).filter(
      (anilistId) => !enrichedIdsRef.current.has(anilistId) && !pendingIdsRef.current.has(anilistId),
    );
    if (queue.length === 0) return;
    const workerCount = Math.min(2, queue.length);
    const runWorker = async () => {
      while (queue.length > 0) {
        const anilistId = queue.shift();
        if (anilistId == null) break;
        if (enrichedIdsRef.current.has(anilistId) || pendingIdsRef.current.has(anilistId)) continue;
        pendingIdsRef.current.add(anilistId);
        try {
          const result = await api.getRemoteEpisodes(anilistId);
          applyRemoteEpisodes(anilistId, result);
        } catch {
        } finally {
          pendingIdsRef.current.delete(anilistId);
        }
      }
    };
    for (let i = 0; i < workerCount; i++) {
      void runWorker();
    }
  }, [recent, applyRemoteEpisodes]);
  // The episodes pipeline may answer the first request with a fast placeholder
  // (slow upstream) — when its background run lands, apply the payload directly.
  useEffect(() => {
    const api = window.electronAPI;
    if (!api?.onRemoteEpisodesUpdated) return;
    return api.onRemoteEpisodesUpdated((anilistId, result) => {
      if (!wantedRef.current.has(anilistId)) return;
      applyRemoteEpisodes(anilistId, result);
    });
  }, [applyRemoteEpisodes]);

  if (recent.length === 0) return null

  return (
    <section className="home-rail-section recent-episodes-section mb-9" aria-label="Recently watched episodes">
      <div className="recent-episodes-header mb-3 flex items-end justify-between gap-4">
        <div>
          <div className="flex items-center gap-2.5">
            <span className="h-2 w-2 rounded-full bg-rose-400 shadow-[0_0_12px_rgba(251,113,133,0.65)]" />
            <h2 className="recent-episodes-title text-lg font-black uppercase tracking-wide text-white">Recently watched</h2>
          </div>
          <p className="recent-episodes-subtitle mt-1 text-xs text-zinc-500">Pick up where you left off across your anime</p>
        </div>
        <span className="font-mono text-[10px] text-zinc-500">{recent.length} episodes</span>
      </div>

      <HorizontalScroller label="Recently watched episodes" className="-mt-2 flex gap-4 overflow-x-auto pb-3 pt-2">
        {recent.map(({ folder, episode, progress }) => {
          const isMovie = isFolderMovie(folder)
          const badgeLabel = resolveEpisodeBadgeLabel(episode.episodeNumber, isMovie, episode.fileName, episode.kitsuTitle, episode.episodeTitle, folder.canonicalTitle || folder.folderName)
          const episodeNum = parseReleaseCore(episode.fileName).episodeNumbers[0]
          const remote = folder.anilistId != null && Number.isInteger(episodeNum)
            ? remoteMeta.get(`${folder.anilistId}:${episodeNum}`)
            : undefined
          const rawTitle = episode.kitsuTitle || episode.episodeTitle || ''
          const parsedTitle = cleanEpisodeTitle(episode.fileName).displayTitle
          const episodeTitle = remote?.title && !titleLooksLikeRelease(remote.title)
            ? remote.title
            : rawTitle && !titleLooksLikeRelease(rawTitle)
              ? rawTitle
              : parsedTitle && !titleLooksLikeRelease(parsedTitle)
                ? parsedTitle
                : remote?.title || (isMovie && badgeLabel === 'Movie' ? 'Movie' : `Episode ${episode.episodeNumber || ''}`)
          const duration = progress.duration || episode.duration || 0
          const percent = duration > 0 ? Math.min(100, Math.round((progress.currentTime / duration) * 100)) : 0
          const seriesTitle = folder.canonicalTitle || folder.folderName
          // Same order as the title page: the official API still wins over the
          // local scanner capture.
          // Keep Home completely off the video files: episode.thumbnailUrl is
          // a local FFmpeg endpoint and can seek/decode a multi-GB MKV just to
          // paint a card. Use hosted stills and series artwork only here.
          const image = remote?.thumbnailUrl || episode.kitsuThumbnail || folder.bannerUrl || folder.posterUrl || PLACEHOLDER_EPISODE_IMAGE

          return (
            // Warm plum-gray card surface (#171320) — the old #151720 leaned
            // blue and read cold next to the rest of the Home palette.
            <button key={episode.filePath} onClick={() => onPlay(episode, progress.currentTime)} className="recent-episode-card group w-[250px] shrink-0 overflow-hidden rounded-2xl border border-white/[0.08] bg-[#171320]/90 text-left shadow-lg shadow-black/20 transition hover:-translate-y-1 hover:border-rose-300/30 hover:shadow-rose-950/20">
              <div className="relative aspect-video overflow-hidden bg-zinc-950">
                {image && <FadeImage src={image} alt="" draggable={false} loading="lazy" decoding="async" fetchPriority="low" fadeClassName="transition-[opacity,transform] duration-300 ease-out motion-reduce:transition-none" className="h-full w-full object-cover group-hover:scale-105" />}
                <div className="pointer-events-none absolute inset-x-0 bottom-0 h-1/2 bg-gradient-to-t from-black/70 to-transparent" />
                <div className="absolute inset-0 flex items-center justify-center bg-black/0 transition group-hover:bg-black/30">
                  <span className="flex h-11 w-11 scale-90 items-center justify-center rounded-full bg-[linear-gradient(135deg,#FF1E6D_0%,#A31246_100%)] text-white opacity-0 shadow-[0_0_24px_rgba(244,63,94,0.45)] transition group-hover:scale-100 group-hover:opacity-100"><Play className="ml-0.5 h-4 w-4 fill-current" /></span>
                </div>
                <div className="absolute inset-x-2.5 bottom-2.5 flex items-center justify-between gap-1.5">
                  <span className="kchip"><span className="kchip-dot text-rose-400" />{badgeLabel}</span>
                  {duration > 0 && <span className="kchip"><span className="kchip-num">{formatTime(progress.currentTime)} / {formatTime(duration)}</span></span>}
                </div>
                <div className="absolute inset-x-0 bottom-0 h-[3px] bg-white/10"><div className="h-full bg-gradient-to-r from-rose-600 to-pink-300" style={{ width: `${percent}%` }} /></div>
              </div>
              <div className="recent-episode-body px-3 py-2">
                <p className="ep-meta flex items-center gap-1.5 truncate"><span className="ep-kicker truncate !tracking-[0.12em]" title={seriesTitle}>{seriesTitle}</span></p>
                <p className="recent-episode-sub ep-title mt-0.5 truncate" title={episodeTitle}>{episodeTitle}</p>
              </div>
            </button>
          )
        })}
      </HorizontalScroller>
    </section>
  )
}

export const RecentEpisodesRail = React.memo(RecentEpisodesRailImpl)
