import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimeFolder, DiscoverMode, Episode, PlaybackProgress, UserLibraryEntry } from '../../types';
import type { FollowedAnime } from '../../types/notifications';
import { RailItem, useCatalogSection, useGenrePicks } from '../../hooks/useCatalog';
import { useLocalStatus } from '../../hooks/useLocalStatus';
import { UpNextWidget, UpNextData } from './UpNextWidget';
import { CatalogRail } from './CatalogRail';
import { HomeSchedulePreview } from './HomeSchedulePreview';
import { RecentEpisodesRail } from './RecentEpisodesRail';
import type { TrailerModalTarget } from '../common/TrailerModal';

export interface DiscoverNavigationTarget {
  mode?: Exclude<DiscoverMode, 'search'>;
  genre?: string;
}

interface HomeViewProps {
  upNext: UpNextData | null;
  folders: AnimeFolder[];
  history: Record<string, PlaybackProgress>;
  userEntries: Record<number, UserLibraryEntry>;
  followedAnime?: FollowedAnime[];
  libraryReady?: boolean;
  isActive?: boolean;
  onPlayEpisode: (episode: Episode, startAt?: number) => void;
  onSelectCatalogItem: (item: RailItem) => void;
  onSelectLocalFolder: (folder: AnimeFolder) => void;
  onOpenSchedule: () => void;
  onOpenDiscover: (target?: DiscoverNavigationTarget) => void;
  onWatchTrailer?: (target: TrailerModalTarget) => void;
}

function useRevealWhenNear(ref: React.RefObject<HTMLDivElement | null>, rootMargin = '500px 0px', ready = true): boolean {
  const [revealed, setRevealed] = useState(false);

  useEffect(() => {
    if (!ready || revealed) return;
    const node = ref.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      setRevealed(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setRevealed(true);
          observer.disconnect();
        }
      },
      { root: null, rootMargin }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref, revealed, rootMargin, ready]);

  return revealed;
}

const HomeViewImpl: React.FC<HomeViewProps> = ({
  upNext,
  folders,
  history,
  userEntries,
  followedAnime,
  libraryReady = true,
  isActive = true,
  onPlayEpisode,
  onSelectCatalogItem,
  onSelectLocalFolder,
  onOpenSchedule,
  onOpenDiscover,
  onWatchTrailer,
}) => {
  const trendingRef = useRef<HTMLDivElement | null>(null);
  const genresRef = useRef<HTMLDivElement | null>(null);
  const allTimeRef = useRef<HTMLDivElement | null>(null);

  const trendingVisible = useRevealWhenNear(trendingRef, '500px 0px', libraryReady);
  const genresVisible = useRevealWhenNear(genresRef, '500px 0px', libraryReady);
  const allTimeVisible = useRevealWhenNear(allTimeRef, '500px 0px', libraryReady);

  const season = useCatalogSection('season', true);
  const trending = useCatalogSection('trending', trendingVisible);
  const genrePicks = useGenrePicks(genresVisible);
  const allTime = useCatalogSection('allTime', allTimeVisible);

  const { statusFor } = useLocalStatus(folders, history, userEntries);

  // Downloaded rail ordering: most recently watched folder first (max
  // lastWatchedAt across the folder's history entries), then name.
  // Computed here because the rail's contract carries no history prop.
  const sortedFolders = useMemo(() => {
    const recency = new Map<string, number>();
    for (const progress of Object.values(history)) {
      if (!progress || !progress.folderPath) continue;
      const current = recency.get(progress.folderPath) || 0;
      if (progress.lastWatchedAt > current) {
        recency.set(progress.folderPath, progress.lastWatchedAt);
      }
    }
    return [...folders].sort((a, b) => {
      const ra = recency.get(a.folderPath) || 0;
      const rb = recency.get(b.folderPath) || 0;
      if (ra !== rb) return rb - ra;
      return a.folderName.localeCompare(b.folderName);
    });
  }, [folders, history]);

  const excludedAnimeIds = useMemo(() => {
    const ids = new Set<number>();
    for (const id of Object.keys(userEntries)) {
      const parsed = Number(id);
      if (Number.isFinite(parsed) && parsed > 0) ids.add(parsed);
    }
    for (const folder of folders) {
      if (typeof folder.anilistId === 'number' && folder.anilistId > 0) ids.add(folder.anilistId);
    }
    // A play-history record means the title has already been started. Resolve
    // its folder back to AniList so it stays out of discovery rails as well.
    const foldersByPath = new Map(folders.map((folder) => [folder.folderPath, folder]));
    for (const progress of Object.values(history)) {
      if (!progress?.folderPath) continue;
      const folder = foldersByPath.get(progress.folderPath);
      if (typeof folder?.anilistId === 'number' && folder.anilistId > 0) ids.add(folder.anilistId);
    }
    return ids;
  }, [folders, history, userEntries]);

  const visibleGenreRails = useMemo(() => genrePicks.rails.map((rail) => ({
    ...rail,
    items: rail.items.filter((item) => !excludedAnimeIds.has(item.anilistId)),
  })), [excludedAnimeIds, genrePicks.rails]);

  const handleOpenUpNextDetails = useCallback(() => {
    if (!upNext) return;
    const folder = sortedFolders.find((item) =>
      item.folderPath === upNext.progress.folderPath ||
      item.folderName === upNext.seasonName ||
      item.canonicalTitle === upNext.seasonName
    );
    if (folder) onSelectLocalFolder(folder);
  }, [upNext, sortedFolders, onSelectLocalFolder]);

  const handleSeeSeason = useCallback(() => onOpenDiscover({ mode: 'season' }), [onOpenDiscover]);
  const handleSeeTrending = useCallback(() => onOpenDiscover({ mode: 'trending' }), [onOpenDiscover]);
  const handleSeeAllTime = useCallback(() => onOpenDiscover({ mode: 'popular' }), [onOpenDiscover]);
  const genreSeeMoreCallbacks = useMemo(
    () => new Map(genrePicks.rails.map((rail) => [rail.genre, () => onOpenDiscover({ genre: rail.genre })])),
    [genrePicks.rails, onOpenDiscover],
  );

  const handleRailWatchTrailer = useCallback(
    (item: RailItem) => {
      onWatchTrailer?.({
        title: item.title,
        anilistId: item.anilistId,
        idMal: item.idMal,
        trailer: item.trailer ?? null,
      });
    },
    [onWatchTrailer],
  );

  return (
    <div className="w-full">
      {upNext && (
        <UpNextWidget
          data={upNext}
          isActive={isActive}
          onPlay={onPlayEpisode}
          onOpenDetails={handleOpenUpNextDetails}
          onWatchTrailer={
            onWatchTrailer
              ? () =>
                  onWatchTrailer({
                    title: upNext.seasonName,
                    anilistId: upNext.anilistId ?? null,
                  })
              : undefined
          }
        />
      )}

      <div className={`w-full px-6 pb-10 2xl:px-8 ${upNext ? 'pt-0' : 'pt-8'}`}>
        <RecentEpisodesRail folders={folders} history={history} onPlay={onPlayEpisode} />

        <HomeSchedulePreview
          followedAnime={followedAnime}
          isActive={isActive}
          onSelect={onSelectCatalogItem}
          onOpenSchedule={onOpenSchedule}
        />

        <CatalogRail
          title="Popular This Season"
          items={season.items}
          loading={season.loading}
          emptyHint="Nothing popular this season yet"
          onSelect={onSelectCatalogItem}
          onWatchTrailer={onWatchTrailer ? handleRailWatchTrailer : undefined}
          statusFor={statusFor}
          onSeeMore={handleSeeSeason}
        />

        <div ref={trendingRef}>
          <CatalogRail
            title="Trending Now"
            items={trending.items}
            loading={trending.loading}
            emptyHint="Nothing trending right now"
            onSelect={onSelectCatalogItem}
            onWatchTrailer={onWatchTrailer ? handleRailWatchTrailer : undefined}
            statusFor={statusFor}
            onSeeMore={handleSeeTrending}
          />
        </div>

        <div ref={genresRef}>
          {(!genresVisible || (genrePicks.loading && visibleGenreRails.length === 0)) ? (
            <div className="mb-10 h-[340px]" aria-hidden="true" />
          ) : (
            visibleGenreRails.map((rail) => (genrePicks.loading || rail.items.length > 0) && (
              <CatalogRail
                key={rail.genre}
                title={rail.genre}
                items={rail.items}
                loading={genrePicks.loading}
                emptyHint={`No ${rail.genre.toLowerCase()} anime to show`}
                onSelect={onSelectCatalogItem}
                onWatchTrailer={onWatchTrailer ? handleRailWatchTrailer : undefined}
                statusFor={statusFor}
                onSeeMore={genreSeeMoreCallbacks.get(rail.genre)}
              />
            ))
          )}
        </div>

        <div ref={allTimeRef}>
          <CatalogRail
            title="All Time Popular"
            items={allTime.items}
            loading={allTime.loading}
            emptyHint="Nothing to show yet"
            onSelect={onSelectCatalogItem}
            onWatchTrailer={onWatchTrailer ? handleRailWatchTrailer : undefined}
            statusFor={statusFor}
            onSeeMore={handleSeeAllTime}
          />
        </div>
      </div>
    </div>
  );
};

// Memoized: Home keeps every visited rail mounted; App-level churn (scroll
// progress, P2P bursts) must not re-render the whole card tree.
export const HomeView = React.memo(HomeViewImpl);
