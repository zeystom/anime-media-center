import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimeFolder, DiscoverMode, Episode, PlaybackProgress, UserLibraryEntry } from '../../types';
import type { FollowedAnime } from '../../types/notifications';
import { RailItem, useCatalogSection, useGenrePicks } from '../../hooks/useCatalog';
import { useLocalStatus } from '../../hooks/useLocalStatus';
import { type UpNextData } from './UpNextWidget';
import { TrendingHeroCarousel } from './TrendingHeroCarousel';
import { CatalogRail } from './CatalogRail';
import { HomeSchedulePreview } from './HomeSchedulePreview';
import { RecentEpisodesRail } from './RecentEpisodesRail';
import type { TrailerModalTarget } from '../common/TrailerModal';
import type { TitleLanguagePreference } from '../../utils/title';
import { buildHomeHeroSlides } from '../../utils/trendingHero';

const EMPTY_FOLDERS: AnimeFolder[] = [];
const EMPTY_RAIL_ITEMS: RailItem[] = [];
const EMPTY_HISTORY: Record<string, PlaybackProgress> = {};
const EMPTY_USER_ENTRIES: Record<number, UserLibraryEntry> = {};
const EMPTY_FOLLOWED: FollowedAnime[] = [];
const HOME_GENRE_TITLES = ['Action', 'Fantasy', 'Comedy', 'Drama', 'Sci-Fi'] as const;
const NO_STATUS = () => null;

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
  isHomeInteractive?: boolean;
  titleLanguage?: TitleLanguagePreference;
  devForceTrendingHero?: boolean;
  devSimulateEmptyHome?: boolean;
  devFastHeroIdle?: boolean;
  onPlayEpisode: (episode: Episode, startAt?: number) => void;
  onSelectCatalogItem: (item: RailItem) => void;
  onSelectLocalFolder: (folder: AnimeFolder) => void;
  onOpenSchedule: () => void;
  onOpenDiscover: (target?: DiscoverNavigationTarget) => void;
  onWatchTrailer?: (target: TrailerModalTarget) => void;
  onTrendingHeroActiveChange?: (slide: { anilistId: number | null; fallbackImage: string | null } | null) => void;
  onHeroPresenceChange?: (hasHero: boolean) => void;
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
  isHomeInteractive = true,
  titleLanguage = 'english',
  devForceTrendingHero = false,
  devSimulateEmptyHome = false,
  devFastHeroIdle = false,
  onPlayEpisode,
  onSelectCatalogItem,
  onSelectLocalFolder,
  onOpenSchedule,
  onOpenDiscover,
  onWatchTrailer,
  onTrendingHeroActiveChange,
  onHeroPresenceChange,
}) => {
  const effectiveFolders = devSimulateEmptyHome ? EMPTY_FOLDERS : folders;
  const effectiveHistory = devSimulateEmptyHome ? EMPTY_HISTORY : history;
  const effectiveUserEntries = devSimulateEmptyHome ? EMPTY_USER_ENTRIES : userEntries;
  const effectiveFollowedAnime = devSimulateEmptyHome ? EMPTY_FOLLOWED : followedAnime;
  const effectiveUpNext = (devForceTrendingHero || devSimulateEmptyHome) ? null : upNext;
  const shouldShowHero = Boolean(effectiveUpNext || libraryReady || devForceTrendingHero || devSimulateEmptyHome);

  const trendingRef = useRef<HTMLDivElement | null>(null);
  const genresRef = useRef<HTMLDivElement | null>(null);
  const allTimeRef = useRef<HTMLDivElement | null>(null);

  const trendingVisible = useRevealWhenNear(trendingRef, '500px 0px', libraryReady);
  const genresVisible = useRevealWhenNear(genresRef, '1200px 0px', libraryReady);
  const allTimeVisible = useRevealWhenNear(allTimeRef, '1200px 0px', libraryReady);

  const season = useCatalogSection('season', true);
  const justAired = useCatalogSection('justAired', libraryReady);
  const trending = useCatalogSection('trending', trendingVisible || shouldShowHero);
  const belowFoldReady = libraryReady && !season.loading && !trending.loading;
  const genrePicks = useGenrePicks(genresVisible || belowFoldReady);
  const allTime = useCatalogSection('allTime', allTimeVisible || belowFoldReady);

  const heroSlides = useMemo(
    () =>
      buildHomeHeroSlides(
        effectiveUpNext,
        trending.items,
        trending.loading ? EMPTY_RAIL_ITEMS : season.items,
      ),
    [effectiveUpNext, trending.items, trending.loading, season.items],
  );
  const hasHero = shouldShowHero && (trending.loading || heroSlides.length > 0);

  useEffect(() => {
    onHeroPresenceChange?.(hasHero);
  }, [hasHero, onHeroPresenceChange]);

  useEffect(() => {
    if (!hasHero) {
      onTrendingHeroActiveChange?.(null);
    }
  }, [hasHero, onTrendingHeroActiveChange]);

  const { statusFor } = useLocalStatus(effectiveFolders, effectiveHistory, effectiveUserEntries);
  const effectiveStatusFor = devSimulateEmptyHome ? NO_STATUS : statusFor;

  // Downloaded rail ordering: most recently watched folder first (max
  // lastWatchedAt across the folder's history entries), then name.
  // Computed here because the rail's contract carries no history prop.
  const sortedFolders = useMemo(() => {
    const recency = new Map<string, number>();
    for (const progress of Object.values(effectiveHistory)) {
      if (!progress || !progress.folderPath) continue;
      const current = recency.get(progress.folderPath) || 0;
      if (progress.lastWatchedAt > current) {
        recency.set(progress.folderPath, progress.lastWatchedAt);
      }
    }
    return [...effectiveFolders].sort((a, b) => {
      const ra = recency.get(a.folderPath) || 0;
      const rb = recency.get(b.folderPath) || 0;
      if (ra !== rb) return rb - ra;
      return a.folderName.localeCompare(b.folderName);
    });
  }, [effectiveFolders, effectiveHistory]);

  const excludedAnimeIds = useMemo(() => {
    const ids = new Set<number>();
    for (const id of Object.keys(effectiveUserEntries)) {
      const parsed = Number(id);
      if (Number.isFinite(parsed) && parsed > 0) ids.add(parsed);
    }
    for (const folder of effectiveFolders) {
      if (typeof folder.anilistId === 'number' && folder.anilistId > 0) ids.add(folder.anilistId);
    }
    // A play-history record means the title has already been started. Resolve
    // its folder back to AniList so it stays out of discovery rails as well.
    const foldersByPath = new Map(effectiveFolders.map((folder) => [folder.folderPath, folder]));
    for (const progress of Object.values(effectiveHistory)) {
      if (!progress?.folderPath) continue;
      const folder = foldersByPath.get(progress.folderPath);
      if (typeof folder?.anilistId === 'number' && folder.anilistId > 0) ids.add(folder.anilistId);
    }
    return ids;
  }, [effectiveFolders, effectiveHistory, effectiveUserEntries]);

  const visibleGenreRails = useMemo(() => genrePicks.rails.map((rail) => ({
    ...rail,
    items: rail.items.filter((item) => !excludedAnimeIds.has(item.anilistId)),
  })), [excludedAnimeIds, genrePicks.rails]);

  const handleOpenUpNextDetails = useCallback(() => {
    if (!effectiveUpNext) return;
    const folder = sortedFolders.find((item) =>
      item.folderPath === effectiveUpNext.progress.folderPath ||
      item.folderName === effectiveUpNext.seasonName ||
      item.canonicalTitle === effectiveUpNext.seasonName
    );
    if (folder) onSelectLocalFolder(folder);
  }, [effectiveUpNext, sortedFolders, onSelectLocalFolder]);

  const handleSeeSeason = useCallback(() => onOpenDiscover({ mode: 'season' }), [onOpenDiscover]);
  const handleSeeJustAired = useCallback(() => onOpenDiscover({ mode: 'justAired' }), [onOpenDiscover]);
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
      {shouldShowHero ? (
        <TrendingHeroCarousel
          slides={heroSlides}
          loading={trending.loading && heroSlides.length === 0}
          isActive={isActive}
          isHomeInteractive={isHomeInteractive}
          devFastIdle={devFastHeroIdle}
          titleLanguage={titleLanguage}
          statusFor={effectiveStatusFor}
          onSelectItem={onSelectCatalogItem}
          onPlayEpisode={onPlayEpisode}
          onOpenUpNextDetails={effectiveUpNext ? handleOpenUpNextDetails : undefined}
          onWatchTrailer={onWatchTrailer ? handleRailWatchTrailer : undefined}
          onActiveSlideChange={onTrendingHeroActiveChange}
        />
      ) : null}

      <div className={`w-full px-6 pb-10 2xl:px-8 ${hasHero ? 'pt-0' : 'pt-8'}`}>
        <RecentEpisodesRail folders={effectiveFolders} history={effectiveHistory} onPlay={onPlayEpisode} />

        <HomeSchedulePreview
          followedAnime={effectiveFollowedAnime}
          isActive={isActive}
          onSelect={onSelectCatalogItem}
          onOpenSchedule={onOpenSchedule}
        />

        <CatalogRail
          title="Popular This Season"
          items={season.items}
          loading={season.loading}
          priorityImages
          emptyHint="Nothing popular this season yet"
          onSelect={onSelectCatalogItem}
          onWatchTrailer={onWatchTrailer ? handleRailWatchTrailer : undefined}
          statusFor={effectiveStatusFor}
          onSeeMore={handleSeeSeason}
        />

        <CatalogRail
          title="Recently Finished"
          items={justAired.items}
          loading={justAired.loading}
          priorityImages
          emptyHint="No recently finished anime yet"
          onSelect={onSelectCatalogItem}
          onWatchTrailer={onWatchTrailer ? handleRailWatchTrailer : undefined}
          statusFor={effectiveStatusFor}
          onSeeMore={handleSeeJustAired}
        />

        <div ref={trendingRef}>
          <CatalogRail
            title="Trending Now"
            items={trending.items}
            loading={trending.loading}
            priorityImages
            emptyHint="Nothing trending right now"
            onSelect={onSelectCatalogItem}
            onWatchTrailer={onWatchTrailer ? handleRailWatchTrailer : undefined}
            statusFor={effectiveStatusFor}
            onSeeMore={handleSeeTrending}
          />
        </div>

        <div ref={genresRef}>
          {visibleGenreRails.length === 0 && (genrePicks.loading || (!genresVisible && !belowFoldReady)) ? (
            HOME_GENRE_TITLES.map((genre) => (
              <CatalogRail
                key={`genre-skeleton-${genre}`}
                title={genre}
                items={EMPTY_RAIL_ITEMS}
                loading
                onSelect={onSelectCatalogItem}
                statusFor={effectiveStatusFor}
              />
            ))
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
                statusFor={effectiveStatusFor}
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
            statusFor={effectiveStatusFor}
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
