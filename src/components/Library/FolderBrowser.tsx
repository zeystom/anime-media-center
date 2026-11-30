import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, Film, Search, Star, X, ArrowDownToLine, CheckCircle2, FolderOpen, ArrowUpDown, Heart, Bell } from 'lucide-react';
import { AnimeFolder, PlaybackProgress, UserLibraryEntry, UserListStatus } from '../../types';
import type { FavouriteAnime, FollowedAnime, LibraryCollectionFilter } from '../../types/notifications';
import { cleanSeriesTitle, formatFileSize, isFolderMovie } from '../../utils/format';
import { GlassSelect } from '../common/GlassSelect';
import { FadeImage } from '../common/FadeImage';
import {
  AnimeHoverCardPortal,
  isPointerOverElement,
  isPrimaryPointerDown,
  preloadHoverBanner,
  registerHoverCardAnchor,
  registerPendingHoverCancel,
  scheduleScrollSettleHoverCheck,
  syncPointerPosition,
} from '../common/AnimeHoverCard';
import { isScrollActive } from '../../utils/scrollState';
import { resolveFolderMediaBadge } from '../../utils/mediaBadges';
import type { TrailerModalTarget } from '../common/TrailerModal';

interface FolderBrowserProps {
  libraryRoot?: string;
  folders: AnimeFolder[];
  history: Record<string, PlaybackProgress>;
  followedAnime: FollowedAnime[];
  favouriteAnime: FavouriteAnime[];
  userEntries?: Record<number, UserLibraryEntry>;
  loading: boolean;
  initialFilter?: LibraryCollectionFilter | null;
  onClearInitialFilter?: () => void;
  onChangeRoot?: () => void;
  onRefresh: () => void;
  /** Card click navigates to the unified title page — episodes live there. */
  onOpenFolderDetails: (folder: AnimeFolder, collectionOnly?: boolean) => void;
  onWatchTrailer?: (target: TrailerModalTarget) => void;
}

type LibraryAnimeFolder = AnimeFolder & { collectionOnly?: boolean };

type SortMode = 'recent' | 'title' | 'score' | 'episodes' | 'size';
type CollectionFilter = LibraryCollectionFilter;

const SORT_LABELS: Record<SortMode, string> = {
  recent: 'Recently watched',
  title: 'Title A-Z',
  score: 'Score',
  episodes: 'Episodes',
  size: 'Disk size',
};

interface FolderWatchStats {
  completed: number;
  total: number;
  /** 0..100 — completed episodes plus the deepest in-progress fraction. */
  percent: number;
  lastWatchedAt: number;
  sizeBytes: number;
  started: boolean;
  finished: boolean;
}

function folderWatchStats(folder: AnimeFolder, history: Record<string, PlaybackProgress>): FolderWatchStats {
  let completed = 0;
  let inProgress = 0;
  let deepestFraction = 0;
  let lastWatchedAt = 0;
  let sizeBytes = 0;
  for (const episode of folder.episodes) {
    sizeBytes += episode.size || 0;
    const progress = history[episode.filePath];
    if (!progress) continue;
    if (progress.completed) completed += 1;
    else if (progress.currentTime > 0) {
      inProgress += 1;
      const fraction = progress.duration > 0 ? Math.min(1, progress.currentTime / progress.duration) : 0;
      deepestFraction = Math.max(deepestFraction, fraction);
    }
    if (progress.lastWatchedAt) lastWatchedAt = Math.max(lastWatchedAt, progress.lastWatchedAt);
  }
  const total = folder.episodes.length || folder.totalEpisodes || 1;
  const percent = Math.min(100, Math.round(((completed + deepestFraction) / total) * 100));
  return {
    completed,
    total,
    percent,
    lastWatchedAt,
    sizeBytes,
    started: completed + inProgress > 0,
    finished: folder.episodes.length > 0 && completed >= folder.episodes.length,
  };
}

/** Library shelf: poster cards navigate straight to the title page — the
 *  episode grid lives there, so the library stays a compact overview even
 *  with dozens of titles. */
export const FolderBrowser: React.FC<FolderBrowserProps> = ({
  folders,
  history,
  followedAnime,
  favouriteAnime,
  userEntries,
  loading,
  initialFilter,
  onClearInitialFilter,
  onChangeRoot,
  onRefresh,
  onOpenFolderDetails,
}) => {
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [sortMode, setSortMode] = useState<SortMode>('recent');
  const [collectionFilter, setCollectionFilter] = useState<CollectionFilter>('all');
  const libraryWarmTimerRef = useRef<number | null>(null);
  const hoverOpenTimerRef = useRef<number | null>(null);
  const hoverCloseTimerRef = useRef<number | null>(null);
  const [hoveredFolderOpen, setHoveredFolderOpen] = useState(false);
  const [hoveredFolderState, setHoveredFolderState] = useState<{
    folder: LibraryAnimeFolder;
    displayTitle: string;
    posterSrc: string | null;
    displayScore: number | null;
    idMal: number | null;
    anchorEl: HTMLElement;
  } | null>(null);
  const hoveredFolderOpenRef = useRef(hoveredFolderOpen);
  hoveredFolderOpenRef.current = hoveredFolderOpen;
  const hoveredFolderStateRef = useRef(hoveredFolderState);
  hoveredFolderStateRef.current = hoveredFolderState;
  const [exitingFolderState, setExitingFolderState] = useState<typeof hoveredFolderState>(null);
  const handleExitingFolderExited = useCallback(() => setExitingFolderState(null), []);
  const shelfGridRef = useRef<HTMLDivElement | null>(null);
  const folderEntryLookupRef = useRef(
    new Map<
      string,
      {
        folder: LibraryAnimeFolder;
        displayTitle: string;
        posterSrc: string | null;
        displayScore: number | null;
        idMal: number | null;
      }
    >(),
  );

  const clearHoverTimers = useCallback(() => {
    if (hoverOpenTimerRef.current != null) {
      window.clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = null;
    }
    if (hoverCloseTimerRef.current != null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);

  const cancelHoverClose = useCallback(() => {
    if (hoverCloseTimerRef.current != null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);

  const scheduleHoverClose = useCallback(() => {
    if (hoverOpenTimerRef.current != null) {
      window.clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = null;
    }
    if (hoverCloseTimerRef.current != null) window.clearTimeout(hoverCloseTimerRef.current);
    hoverCloseTimerRef.current = window.setTimeout(() => {
      hoverCloseTimerRef.current = null;
      setHoveredFolderOpen(false);
    }, 140);
  }, []);

  const closeHoveredFolderAnimated = useCallback(() => {
    clearHoverTimers();
    setHoveredFolderOpen(false);
  }, [clearHoverTimers]);

  const closeHoveredFolderImmediate = useCallback(() => {
    if (libraryWarmTimerRef.current != null) {
      window.clearTimeout(libraryWarmTimerRef.current);
      libraryWarmTimerRef.current = null;
    }
    clearHoverTimers();
    setHoveredFolderOpen(false);
    setHoveredFolderState(null);
    setExitingFolderState(null);
  }, [clearHoverTimers]);

  const handleHoverFolderExited = useCallback(() => {
    setHoveredFolderState(null);
  }, []);

  const cancelPendingFolderOpen = useCallback(() => {
    if (hoverOpenTimerRef.current != null) {
      window.clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = null;
    }
    if (libraryWarmTimerRef.current != null) {
      window.clearTimeout(libraryWarmTimerRef.current);
      libraryWarmTimerRef.current = null;
    }
  }, []);

  useEffect(() => registerPendingHoverCancel(cancelPendingFolderOpen), [cancelPendingFolderOpen]);

  const armFolderHover = useCallback(
    (
      anchorEl: HTMLElement,
      entry: {
        folder: LibraryAnimeFolder;
        displayTitle: string;
        posterSrc: string | null;
        displayScore: number | null;
        idMal: number | null;
      },
      delayMs: number,
    ) => {
      cancelHoverClose();
      if (isPrimaryPointerDown()) return;
      if (isScrollActive()) {
        scheduleScrollSettleHoverCheck(160);
        return;
      }
      if (entry.folder.anilistId != null) {
        if (libraryWarmTimerRef.current != null) window.clearTimeout(libraryWarmTimerRef.current);
        const id = entry.folder.anilistId;
        libraryWarmTimerRef.current = window.setTimeout(() => {
          window.electronAPI?.warmRemoteEpisodes?.(id);
        }, 180);
      }
      if (hoveredFolderStateRef.current?.folder.folderPath === entry.folder.folderPath) {
        setHoveredFolderOpen(true);
        return;
      }
      preloadHoverBanner(entry.folder.bannerUrl);
      if (hoverOpenTimerRef.current != null) window.clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = window.setTimeout(() => {
        hoverOpenTimerRef.current = null;
        if (!isPrimaryPointerDown() && !isScrollActive() && isPointerOverElement(anchorEl)) {
          // Hand the previous preview to its own portal so it plays the exit
          // animation while the new one plays its enter animation.
          const previous = hoveredFolderStateRef.current;
          if (previous && previous.folder.folderPath !== entry.folder.folderPath && hoveredFolderOpenRef.current) {
            setExitingFolderState(previous);
          } else {
            setExitingFolderState((cur) => (cur?.folder.folderPath === entry.folder.folderPath ? null : cur));
          }
          setHoveredFolderState({ ...entry, anchorEl });
          setHoveredFolderOpen(true);
        }
      }, delayMs);
    },
    [cancelHoverClose],
  );

  useEffect(() => {
    if (!initialFilter) return;
    setCollectionFilter(initialFilter);
    setSearchQuery('');
    onClearInitialFilter?.();
  }, [initialFilter, onClearInitialFilter]);

  useEffect(() => () => {
    if (libraryWarmTimerRef.current != null) window.clearTimeout(libraryWarmTimerRef.current);
    clearHoverTimers();
  }, [clearHoverTimers]);

  const titleKey = (value: string) => value.toLocaleLowerCase().replace(/\b(season|s)\s*\d+\b/g, '').replace(/[^\p{L}\p{N}]+/gu, '');
  const matchesAnime = (folder: AnimeFolder, item: { anilistId: number | null; title: string; titleKey?: string }) =>
    (folder.anilistId != null && folder.anilistId === item.anilistId) ||
    (item.titleKey ? titleKey(folder.canonicalTitle || folder.folderName) === item.titleKey : titleKey(folder.canonicalTitle || folder.folderName) === titleKey(item.title));
  const isFavourite = (folder: AnimeFolder) => favouriteAnime.some((item) => matchesAnime(folder, item));
  const isFollowed = (folder: AnimeFolder) => followedAnime.some((item) => matchesAnime(folder, { ...item, titleKey: titleKey(item.title) }));

  // Build the visible collection from on-disk titles, saved collection entries,
  // and user-tracked list entries (watching/planning/completed/etc).
  const libraryFolders = useMemo<LibraryAnimeFolder[]>(() => {
    const savedOnly = new Map<string, LibraryAnimeFolder>();
    const hasLocalMatch = (item: { anilistId: number | null; title: string }) => folders.some((folder) =>
      (item.anilistId != null && folder.anilistId === item.anilistId) ||
      titleKey(folder.canonicalTitle || folder.folderName) === titleKey(item.title)
    );
    const addSaved = (item: { anilistId: number | null; title: string; posterUrl: string | null; episodesCount?: number | null }) => {
      if (!item.title.trim() || hasLocalMatch(item)) return;
      const normalizedTitle = titleKey(item.title);
      const existing = [...savedOnly.values()].find((folder) =>
        (item.anilistId != null && folder.anilistId === item.anilistId) ||
        titleKey(folder.canonicalTitle || folder.folderName) === normalizedTitle
      );
      if (existing) {
        if (!existing.anilistId && item.anilistId != null) existing.anilistId = item.anilistId;
        if (!existing.posterUrl && item.posterUrl) existing.posterUrl = item.posterUrl;
        existing.totalEpisodes = Math.max(existing.totalEpisodes || 0, item.episodesCount || 0);
        return;
      }
      const idKey = item.anilistId != null ? `id-${item.anilistId}` : `title-${normalizedTitle}`;
      savedOnly.set(idKey, {
        folderPath: `kaiko-collection:${idKey}`,
        folderName: item.title,
        canonicalTitle: item.title,
        anilistId: item.anilistId ?? undefined,
        posterUrl: item.posterUrl,
        bannerUrl: null,
        synopsis: null,
        genres: [],
        averageScore: null,
        episodes: [],
        totalEpisodes: item.episodesCount || 0,
        hasSubtitlesCount: 0,
        collectionOnly: true,
      });
    };

    favouriteAnime.forEach((item) => addSaved(item));
    followedAnime.forEach((item) => addSaved(item));
    if (userEntries) {
      Object.values(userEntries).forEach((entry) => {
        if (entry && entry.anilistId && entry.status) {
          addSaved({
            anilistId: entry.anilistId,
            title: entry.titleSnapshot || `Anime #${entry.anilistId}`,
            posterUrl: entry.posterUrl || null,
            episodesCount: entry.totalEpisodes || null,
          });
        }
      });
    }
    return [...folders, ...savedOnly.values()];
  }, [folders, favouriteAnime, followedAnime, userEntries]);

  // Collection-only cards (watching/planning/... with no on-disk folder) show
  // a placeholder when their list entry was saved without a poster, and their
  // pseudo-folders carry no averageScore — fetch both via catalog details
  // (cached 24 h on the main side). One fetch per unique anilistId.
  const [collectionPosters, setCollectionPosters] = useState<Map<number, string>>(new Map());
  const [collectionScores, setCollectionScores] = useState<Map<number, number>>(new Map());
  const collectionDetailsFetchedRef = useRef<Set<number>>(new Set());
  useEffect(() => {
    const wanted = [...new Set(libraryFolders
      .filter((folder) => folder.collectionOnly && folder.anilistId != null
        && ((!folder.posterUrl || folder.averageScore == null)
          && !collectionDetailsFetchedRef.current.has(folder.anilistId)))
      .map((folder) => folder.anilistId as number))];
    if (wanted.length === 0) return;
    for (const id of wanted) collectionDetailsFetchedRef.current.add(id);
    void (async () => {
      const api = window.electronAPI;
      if (!api?.getCatalogDetails) return;
      for (const anilistId of wanted) {
        try {
          const details = await api.getCatalogDetails(anilistId);
          if (!details) continue;
          if (details.posterUrl) {
            setCollectionPosters((prev) => {
              const next = new Map(prev);
              next.set(anilistId, details.posterUrl as string);
              return next;
            });
          }
          if (typeof details.averageScore === 'number' && details.averageScore > 0) {
            setCollectionScores((prev) => {
              const next = new Map(prev);
              next.set(anilistId, details.averageScore as number);
              return next;
            });
          }
        } catch {}
      }
    })();
  }, [libraryFolders]);

  const getUserEntry = (folder: AnimeFolder): UserLibraryEntry | undefined => {
    if (!userEntries) return undefined;
    if (folder.anilistId != null && userEntries[folder.anilistId]) {
      return userEntries[folder.anilistId];
    }
    const folderKey = titleKey(folder.canonicalTitle || folder.folderName);
    return Object.values(userEntries).find((entry) => titleKey(entry.titleSnapshot) === folderKey);
  };

  const isWatchingFolder = (folder: AnimeFolder, stat: FolderWatchStats): boolean => {
    const entry = getUserEntry(folder);
    if (entry?.status) return entry.status === 'watching';
    return stat.started && !stat.finished;
  };

  const isCompletedFolder = (folder: AnimeFolder, stat: FolderWatchStats): boolean => {
    const entry = getUserEntry(folder);
    if (entry?.status) return entry.status === 'completed';
    return stat.finished;
  };

  const isPlanningFolder = (folder: AnimeFolder): boolean => {
    const entry = getUserEntry(folder);
    return entry?.status === 'planning';
  };

  const isPausedFolder = (folder: AnimeFolder): boolean => {
    const entry = getUserEntry(folder);
    return entry?.status === 'paused';
  };

  const isDroppedFolder = (folder: AnimeFolder): boolean => {
    const entry = getUserEntry(folder);
    return entry?.status === 'dropped';
  };

  // Live real-time filter across folder titles, canonical API titles, and genres
  const filteredFolders = useMemo(() => {
    const q = searchQuery.toLowerCase().trim();
    return libraryFolders.filter((f) => {
      const stat = folderWatchStats(f, history);
      if (collectionFilter === 'favourites' && !isFavourite(f)) return false;
      if (collectionFilter === 'followed' && !isFollowed(f)) return false;
      if (collectionFilter === 'watching' && !isWatchingFolder(f, stat)) return false;
      if (collectionFilter === 'planning' && !isPlanningFolder(f)) return false;
      if (collectionFilter === 'completed' && !isCompletedFolder(f, stat)) return false;
      if (collectionFilter === 'paused' && !isPausedFolder(f)) return false;
      if (collectionFilter === 'dropped' && !isDroppedFolder(f)) return false;
      if (!q) return true;
      const canonical = (f.canonicalTitle || '').toLowerCase();
      const cleaned = cleanSeriesTitle(f.folderName).toLowerCase();
      const raw = f.folderName.toLowerCase();
      const genresMatch = (f.genres || []).some((g) => g.toLowerCase().includes(q));
      return canonical.includes(q) || cleaned.includes(q) || raw.includes(q) || genresMatch;
    });
  }, [libraryFolders, history, searchQuery, collectionFilter, favouriteAnime, followedAnime, userEntries]);

  const stats = useMemo(() => {
    let episodes = 0;
    let sizeBytes = 0;
    let finished = 0;
    let watching = 0;
    let planning = 0;
    let completed = 0;
    let paused = 0;
    let dropped = 0;
    let favourites = 0;
    let followed = 0;
    for (const folder of libraryFolders) {
      const stat = folderWatchStats(folder, history);
      episodes += folder.episodes.length;
      sizeBytes += stat.sizeBytes;
      if (isFavourite(folder)) favourites += 1;
      if (isFollowed(folder)) followed += 1;
      if (isWatchingFolder(folder, stat)) watching += 1;
      if (isPlanningFolder(folder)) planning += 1;
      if (isCompletedFolder(folder, stat)) completed += 1;
      if (isPausedFolder(folder)) paused += 1;
      if (isDroppedFolder(folder)) dropped += 1;
      if (stat.finished) finished += 1;
    }
    return { episodes, sizeBytes, finished, watching, planning, completed, paused, dropped, favourites, followed };
  }, [libraryFolders, history, favouriteAnime, followedAnime, userEntries]);

  const sortedFolders = useMemo(() => {
    const list = [...filteredFolders];
    switch (sortMode) {
      case 'recent':
        return list.sort((a, b) => folderWatchStats(b, history).lastWatchedAt - folderWatchStats(a, history).lastWatchedAt);
      case 'title':
        return list.sort((a, b) => (a.canonicalTitle || a.folderName).localeCompare(b.canonicalTitle || b.folderName));
      case 'score':
        return list.sort((a, b) => (b.averageScore ?? -1) - (a.averageScore ?? -1));
      case 'episodes':
        return list.sort((a, b) => b.episodes.length - a.episodes.length);
      case 'size':
        return list.sort((a, b) => folderWatchStats(b, history).sizeBytes - folderWatchStats(a, history).sizeBytes);
      default:
        return list;
    }
  }, [filteredFolders, sortMode, history]);

  useEffect(() => {
    const grid = shelfGridRef.current;
    if (!grid) return;
    const cleanups: Array<() => void> = [];
    grid.querySelectorAll<HTMLElement>('[data-hover-card-anchor]').forEach((el) => {
      const folderPath = el.dataset.folderPath;
      if (!folderPath) return;
      cleanups.push(
        registerHoverCardAnchor(el, () => {
          if (hoveredFolderOpenRef.current && hoveredFolderStateRef.current?.folder.folderPath === folderPath) {
            return;
          }
          const entry = folderEntryLookupRef.current.get(folderPath);
          if (entry) armFolderHover(el, entry, 60);
        }),
      );
    });
    return () => {
      cleanups.forEach((cleanup) => cleanup());
    };
  }, [sortedFolders, armFolderHover]);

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
          <div className="flex items-center gap-2 text-rose-300">
            <Film className="h-4 w-4" />
            <span className="text-[10px] font-bold uppercase tracking-[0.22em]">Kaiko / Library</span>
          </div>
          <h1 className="mt-2.5 text-3xl font-black leading-tight tracking-tight text-white md:text-4xl">Your anime library</h1>
          <p className="mt-2 max-w-3xl truncate text-sm leading-normal text-zinc-400">Browse your collection, track your progress, and pick up where you left off.</p>
        </div>
      </section>

      {folders.length === 0 ? (
        libraryFolders.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-2xl border border-zinc-800/80 bg-zinc-900/40 p-16 text-center shadow-lg">
            <FolderOpen className="w-12 h-12 text-zinc-600 mb-4" />
            <h3 className="text-lg font-bold text-zinc-200">No Anime Folders Found</h3>
            <p className="mt-2 max-w-md text-sm text-zinc-400">
              Download an anime from Discover or point the app at your existing library folder — your collection will show up here.
            </p>
            {onChangeRoot && (
              <button
                type="button"
                onClick={onChangeRoot}
                className="mt-5 px-4 py-2 rounded-xl border border-white/10 bg-zinc-800 text-xs font-semibold text-zinc-200 transition-colors hover:bg-zinc-700 hover:text-white"
              >
                Choose library folder
              </button>
            )}
          </div>
        ) : null
      ) : null}

      {(folders.length > 0 || libraryFolders.length > 0) && (
        <div className="space-y-4">
          {/* Header: collection title, stats chips, sort + live filter */}
          <div className="relative z-30 flex flex-wrap items-end justify-between gap-5 rounded-2xl border border-white/[0.08] bg-white/[0.025] p-6 shadow-[0_20px_60px_rgba(0,0,0,0.18)] backdrop-blur-xl">
            <div className="space-y-3">
              <div className="flex items-center space-x-3">
                <h3 className="flex items-center space-x-2 text-2xl font-bold tracking-tight text-zinc-100">
                  <Film className="h-5 w-5 text-violet-300" />
                  <span>Anime Collection</span>
                  <span className="rounded-full border border-violet-300/20 bg-violet-300/10 px-2.5 py-1 font-mono text-xs font-semibold text-violet-200">
                    {libraryFolders.length}
                  </span>
                </h3>
                <button
                  onClick={onRefresh}
                  disabled={loading}
                  className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 transition-colors disabled:opacity-50"
                  title="Refresh Library & Sync Metadata"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin text-red-400' : ''}`} />
                </button>
              </div>
              {/* Collection stats: fills the header with useful overview data */}
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="rounded-full border border-white/10 bg-black/30 px-3 py-1 font-mono text-zinc-300">{stats.episodes} episodes</span>
                <span className="rounded-full border border-white/10 bg-black/30 px-3 py-1 font-mono text-zinc-300">{formatFileSize(stats.sizeBytes)}</span>
                {stats.finished > 0 && (
                  <span className="rounded-full border border-emerald-400/25 bg-emerald-500/10 px-3 py-1 font-mono text-emerald-200">{stats.finished} finished</span>
                )}
                <span aria-hidden="true" className="mx-1 h-5 w-px bg-white/15" />
                <div role="group" aria-label="Filter anime collection" className="inline-flex flex-wrap items-center gap-1 rounded-xl border border-white/[0.08] bg-black/25 p-1">
                  {([
                    ['all', 'All', libraryFolders.length],
                    ['watching', 'Watching', stats.watching],
                    ['planning', 'Planning', stats.planning],
                    ['completed', 'Completed', stats.completed],
                    ...(stats.paused > 0 || collectionFilter === 'paused' ? [['paused', 'Paused', stats.paused] as [CollectionFilter, string, number]] : []),
                    ...(stats.dropped > 0 || collectionFilter === 'dropped' ? [['dropped', 'Dropped', stats.dropped] as [CollectionFilter, string, number]] : []),
                    ['favourites', 'Favourites', stats.favourites],
                    ['followed', 'Followed', stats.followed],
                  ] as [CollectionFilter, string, number][]).map(([value, label, count]) => (
                    <button
                      key={value}
                      type="button"
                      onClick={() => setCollectionFilter(value)}
                      aria-pressed={collectionFilter === value}
                      className={`rounded-lg px-2.5 py-1.5 font-semibold transition-colors ${collectionFilter === value ? 'border border-violet-300/25 bg-violet-400/15 text-violet-100 shadow-sm' : 'border border-transparent text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100'}`}
                    >
                      {label} <span className="ml-0.5 opacity-70">{count}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              {/* Sort control */}
              <div className="relative min-w-[190px]">
                <GlassSelect
                  value={sortMode}
                  onChange={(value) => setSortMode(value as SortMode)}
                  options={(Object.keys(SORT_LABELS) as SortMode[]).map((mode) => ({ value: mode, label: SORT_LABELS[mode] }))}
                  ariaLabel="Sort library"
                  title="Sort library"
                  leadingIcon={<ArrowUpDown className="h-4 w-4" />}
                  className="h-12 w-full py-3 text-sm"
                />
              </div>

              {/* Live Filter / Search Input */}
              <div className="relative min-w-[280px] sm:min-w-[360px]">
                <Search className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Filter by title or genre..."
                  className="w-full rounded-xl border border-white/[0.08] bg-[#0F0B15]/90 py-3 pl-11 pr-9 text-sm text-zinc-200 shadow-inner transition-all placeholder:text-zinc-500 focus:border-violet-400/50 focus:outline-none focus:ring-2 focus:ring-violet-500/20"
                />
                {searchQuery && (
                  <button
                    onClick={() => setSearchQuery('')}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-300 transition-colors"
                    title="Clear search"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Poster shelf: card click opens the unified title page */}
          {sortedFolders.length > 0 ? (
            <div ref={shelfGridRef} className="grid grid-cols-[repeat(auto-fill,minmax(148px,1fr))] gap-5 pt-2 pb-4 sm:grid-cols-[repeat(auto-fill,minmax(168px,1fr))] 2xl:grid-cols-[repeat(auto-fill,minmax(178px,1fr))]">
              {sortedFolders.map((folder) => {
                const stat = folderWatchStats(folder, history);
                const displayTitle = folder.canonicalTitle || cleanSeriesTitle(folder.folderName) || folder.folderName;
                const userEntry = getUserEntry(folder);

                // Primary: Official AniList 2:3 vertical poster (fetched on
                // demand for poster-less collection entries)!
                // Fallback: First episode's thumbnail/still capture!
                const posterSrc = folder.posterUrl
                  || (folder.anilistId != null ? collectionPosters.get(folder.anilistId) || null : null)
                  || folder.episodes[0]?.kitsuThumbnail
                  || folder.episodes[0]?.thumbnailUrl
                  || null;
                const collectionAverage = folder.anilistId != null ? collectionScores.get(folder.anilistId) : undefined;
                const displayScore = folder.averageScore ?? collectionAverage ?? null;
                const hoverEntry = {
                  folder,
                  displayTitle,
                  posterSrc,
                  displayScore,
                  idMal: userEntry?.idMal ?? null,
                };
                folderEntryLookupRef.current.set(folder.folderPath, hoverEntry);

                return (
                  <div
                    key={folder.folderPath}
                    data-hover-card-anchor="true"
                    data-folder-path={folder.folderPath}
                    onPointerDown={(e) => {
                      if (e.button !== 0) return;
                      closeHoveredFolderImmediate();
                    }}
                    onClick={() => {
                      closeHoveredFolderImmediate();
                      onOpenFolderDetails(folder, Boolean(folder.collectionOnly));
                    }}
                    onMouseEnter={(e) => {
                      syncPointerPosition(e.clientX, e.clientY);
                      armFolderHover(e.currentTarget, hoverEntry, 340);
                    }}
                    onMouseLeave={() => {
                      if (libraryWarmTimerRef.current != null) {
                        window.clearTimeout(libraryWarmTimerRef.current);
                        libraryWarmTimerRef.current = null;
                      }
                      scheduleHoverClose();
                    }}
                    className="group relative aspect-[2/3] min-w-0 cursor-pointer select-none transition-transform duration-300 ease-out hover:-translate-y-1 hover:scale-[1.015] active:scale-[0.99]"
                  >
                    {/* Inner Card Container with Guaranteed Chromium Border-Radius Clip */}
                    <div
                      className="relative w-full h-full rounded-2xl overflow-hidden bg-zinc-950 border-2 border-white/10 shadow-lg shadow-black/50 transition-colors duration-200 hover:border-white/30"
                      style={{
                        transform: 'translateZ(0)',
                        WebkitMaskImage: '-webkit-radial-gradient(white, black)',
                        backfaceVisibility: 'hidden',
                        isolation: 'isolate',
                      }}
                    >
                      {/* Poster Image with Smooth Hover Zoom */}
                      {posterSrc ? (
                        <FadeImage
                          src={posterSrc}
                          alt={displayTitle}
                          loadedClassName={folder.isDownloading ? 'opacity-60' : 'opacity-100'}
                          fadeClassName="transition-[opacity,transform] duration-300 ease-out motion-reduce:transition-none"
                          className={`w-full h-full object-cover rounded-2xl bg-zinc-950 group-hover:scale-105 ${
                            folder.isDownloading ? 'blur-md scale-105' : ''
                          }`}
                          style={{
                            transform: 'translateZ(0)',
                            backfaceVisibility: 'hidden',
                          }}
                          loading="lazy"
                        />
                      ) : (
                        <div className="w-full h-full bg-gradient-to-br from-zinc-800 to-zinc-950 flex flex-col items-center justify-center p-4 text-center rounded-2xl">
                          <Film className="w-10 h-10 text-zinc-600 mb-2" />
                          <span className="text-xs font-bold text-zinc-300 line-clamp-2">{displayTitle}</span>
                        </div>
                      )}

                      {/* Vignette Gradients */}
                      <div className="absolute inset-0 bg-gradient-to-t from-black/95 via-black/45 to-black/20 group-hover:via-black/25 transition-all pointer-events-none" />

                      {/* Top: one quiet chip on each side */}
                      {(() => {
                        const mediaBadge = resolveFolderMediaBadge(folder);
                        const statusDot: Record<string, string> = {
                          watching: 'text-emerald-300', planning: 'text-amber-300', completed: 'text-violet-300', paused: 'text-orange-300', dropped: 'text-rose-400',
                        };
                        return (
                          <div className="absolute top-2.5 left-2.5 right-2.5 flex items-start justify-between gap-2 pointer-events-none z-10">
                            {folder.collectionOnly ? (
                              <span className="kchip">
                                <span className={`kchip-dot ${statusDot[userEntry?.status || ''] || 'text-zinc-400'}`} />
                                {userEntry?.status ? userEntry.status.charAt(0).toUpperCase() + userEntry.status.slice(1) : 'Saved'}
                              </span>
                            ) : folder.isDownloading ? (
                              <span className="kchip !text-amber-200" title={folder.downloadProgress !== undefined ? `Downloading (${folder.downloadProgress}%)` : 'Downloading'}>
                                <ArrowDownToLine className="w-3 h-3 animate-pulse" />
                                {folder.downloadProgress !== undefined ? <span className="kchip-num">{folder.downloadProgress}%</span> : 'Downloading'}
                              </span>
                            ) : mediaBadge ? (
                              <span className="kchip" title={mediaBadge.tooltip}>
                                <span className={`kchip-dot ${mediaBadge.dotClass}`} />
                                {mediaBadge.label}
                              </span>
                            ) : <span />}
                            {(isFavourite(folder) || isFollowed(folder) || stat.finished) && (
                              <span className="kchip !gap-1.5 !px-1.5">
                                {stat.finished && <span title="Fully watched" className="text-emerald-300"><CheckCircle2 className="h-3 w-3" /></span>}
                                {isFavourite(folder) && <span title="Favourite" className="text-rose-300"><Heart className="h-3 w-3 fill-current" /></span>}
                                {isFollowed(folder) && <span title="Followed for new episode alerts" className="text-sky-200"><Bell className="h-3 w-3" /></span>}
                              </span>
                            )}
                          </div>
                        );
                      })()}

                      {/* Bottom: title, progress, single meta line */}
                      <div className="absolute bottom-0 left-0 right-0 p-3 pointer-events-none z-10 flex flex-col justify-end gap-1.5">
                        <h4
                          className="ep-title !text-[13px] sm:!text-sm !font-bold line-clamp-2 group-hover:!text-rose-300 transition-colors drop-shadow"
                          title={displayTitle}
                        >
                          {displayTitle}
                        </h4>
                        {stat.percent > 0 && !folder.isDownloading && (
                          <div className="h-[3px] w-full overflow-hidden rounded-full bg-white/15">
                            <div
                              className={`h-full rounded-full transition-all ${stat.finished ? 'bg-emerald-400' : 'bg-gradient-to-r from-rose-600 to-pink-300'}`}
                              style={{ width: `${Math.max(4, stat.percent)}%` }}
                            />
                          </div>
                        )}
                        <div className="ep-meta flex items-center gap-2">
                          <span className="truncate">
                            {folder.collectionOnly
                              ? 'Not downloaded'
                              : folder.isDownloading && folder.downloadProgress !== undefined
                                ? `Downloading ${folder.downloadProgress}%`
                                : isFolderMovie(folder)
                                  ? (stat.finished ? 'Movie · Watched' : 'Movie')
                                  : stat.finished
                                    ? `Watched · ${folder.episodes.length} ep`
                                    : stat.started
                                      ? `${stat.completed} / ${stat.total} watched`
                                      : `${folder.episodes.length} episodes`}
                          </span>
                          {(displayScore || userEntry?.score) ? (
                            <span className="ml-auto inline-flex shrink-0 items-center gap-1 !text-amber-300/90">
                              <Star className="w-2.5 h-2.5 fill-current" />
                              {displayScore ? (displayScore / 10).toFixed(1) : `${userEntry?.score}/10`}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            searchQuery.trim() && (
              <div className="flex flex-col items-center justify-center py-16 text-center rounded-2xl border border-zinc-800/80 bg-zinc-900/40 p-8 shadow-lg">
                <Search className="w-10 h-10 text-zinc-500 mb-3" />
                <h3 className="text-base font-semibold text-zinc-200">
                  No anime found matching <span className="text-red-400 font-bold">"{searchQuery}"</span>
                </h3>
                <p className="text-xs text-zinc-400 max-w-sm mt-1">
                  Try another filter or search, or clear the current selection.
                </p>
                <button
                  type="button"
                  onClick={() => { setSearchQuery(''); setCollectionFilter('all'); }}
                  className="mt-4 px-4 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 hover:text-white text-xs font-semibold border border-white/10 transition-colors shadow-sm"
                >
                  Clear Search
                </button>
              </div>
            )
          )}
        </div>
      )}

      {[exitingFolderState, hoveredFolderState].map((hs, slot) => hs && (
        <AnimeHoverCardPortal key={hs.folder.folderPath}
          anchorEl={hs.anchorEl}
          open={slot === 1 && hoveredFolderOpen}
          data={{
            anilistId: hs.folder.anilistId ?? null,
            idMal: hs.idMal,
            title: hs.displayTitle,
            posterUrl: hs.posterSrc,
            bannerUrl: hs.folder.bannerUrl ?? null,
            description: hs.folder.synopsis ?? null,
            format: isFolderMovie(hs.folder) ? 'MOVIE' : 'TV',
            episodesCount: hs.folder.totalEpisodes || hs.folder.episodes.length || null,
            localEpisodesCount: hs.folder.collectionOnly ? null : hs.folder.episodes.length,
            averageScore: hs.displayScore,
            genres: hs.folder.genres,
            isLocal: !hs.folder.collectionOnly,
            hasDubAudio: hs.folder.hasDubAudio,
            mediaBadge: hs.folder.collectionOnly ? null : resolveFolderMediaBadge(hs.folder),
          }}
          onPrimaryClick={() => {
            const targetFolder = hs.folder;
            closeHoveredFolderImmediate();
            onOpenFolderDetails(targetFolder, Boolean(targetFolder.collectionOnly));
          }}
          onClose={closeHoveredFolderAnimated}
          onExited={slot === 1 ? handleHoverFolderExited : handleExitingFolderExited}
          onPointerEnterCard={cancelHoverClose}
          onPointerLeaveCard={scheduleHoverClose}
        />
      ))}
    </div>
  );
};
