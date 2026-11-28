import React, { createContext, useCallback, useContext, useMemo } from 'react';
import type { CatalogTrailer, UserLibraryEntry, UserListStatus } from '../types';
import type { FavouriteAnime, FollowedAnime } from '../types/notifications';
import type { TrailerModalTarget } from '../components/common/TrailerModal';

export interface CardQuickActionItem {
  anilistId?: number | null;
  idMal?: number | null;
  title: string;
  posterUrl?: string | null;
  status?: string | null;
  episodesCount?: number | null;
  trailer?: CatalogTrailer | null;
}

export interface SaveWatchlistPayload {
  anilistId: number;
  idMal?: number | null;
  title: string;
  posterUrl?: string | null;
  episodesCount?: number | null;
}

export interface CardActionsContextValue {
  isFollowed: (anilistId?: number | null) => boolean;
  isFavourite: (anilistId?: number | null, title?: string | null) => boolean;
  getWatchlistStatus: (anilistId?: number | null) => UserListStatus | null;
  toggleFollow: (item: CardQuickActionItem) => void;
  toggleFavourite: (item: CardQuickActionItem) => void;
  toggleSave: (item: CardQuickActionItem) => Promise<void>;
  watchTrailer: (target: TrailerModalTarget) => void;
}

function normalizeTitleKey(value: string): string {
  return value
    .toLocaleLowerCase()
    .replace(/\b(season|s)\s*\d+\b/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

const DEFAULT_CONTEXT: CardActionsContextValue = {
  isFollowed: () => false,
  isFavourite: () => false,
  getWatchlistStatus: () => null,
  toggleFollow: () => {},
  toggleFavourite: () => {},
  toggleSave: async () => {},
  watchTrailer: () => {},
};

const CardActionsContext = createContext<CardActionsContextValue>(DEFAULT_CONTEXT);

export interface CardActionsProviderProps {
  followedAnime: FollowedAnime[];
  favouriteAnime: FavouriteAnime[];
  userEntries: Record<number, UserLibraryEntry>;
  onToggleFollow: (anime: FollowedAnime, follow: boolean) => void;
  onToggleFavourite: (anime: FavouriteAnime, favourite: boolean) => void;
  onToggleSave: (item: SaveWatchlistPayload) => Promise<void>;
  onWatchTrailer: (target: TrailerModalTarget) => void;
  children: React.ReactNode;
}

export const CardActionsProvider: React.FC<CardActionsProviderProps> = ({
  followedAnime,
  favouriteAnime,
  userEntries,
  onToggleFollow,
  onToggleFavourite,
  onToggleSave,
  onWatchTrailer,
  children,
}) => {
  const followedSet = useMemo(() => {
    const ids = new Set<number>();
    for (const item of followedAnime) {
      ids.add(item.anilistId);
    }
    return ids;
  }, [followedAnime]);

  const favouriteIds = useMemo(() => {
    const ids = new Set<number>();
    for (const item of favouriteAnime) {
      if (item.anilistId != null) ids.add(item.anilistId);
    }
    return ids;
  }, [favouriteAnime]);

  const favouriteKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const item of favouriteAnime) {
      if (item.titleKey) keys.add(item.titleKey);
    }
    return keys;
  }, [favouriteAnime]);

  const isFollowed = useCallback(
    (anilistId?: number | null) => anilistId != null && followedSet.has(anilistId),
    [followedSet],
  );

  const isFavourite = useCallback(
    (anilistId?: number | null, title?: string | null) => {
      if (anilistId != null && favouriteIds.has(anilistId)) return true;
      if (title) {
        const key = normalizeTitleKey(title);
        if (key && favouriteKeys.has(key)) return true;
      }
      return false;
    },
    [favouriteIds, favouriteKeys],
  );

  const getWatchlistStatus = useCallback(
    (anilistId?: number | null): UserListStatus | null => {
      if (anilistId == null) return null;
      return userEntries[anilistId]?.status ?? null;
    },
    [userEntries],
  );

  const toggleFollow = useCallback(
    (item: CardQuickActionItem) => {
      if (item.anilistId == null) return;
      const currentlyFollowed = followedSet.has(item.anilistId);
      onToggleFollow(
        {
          anilistId: item.anilistId,
          title: item.title,
          posterUrl: item.posterUrl ?? null,
          status: item.status || 'FINISHED',
          episodesCount: item.episodesCount ?? null,
        },
        !currentlyFollowed,
      );
    },
    [followedSet, onToggleFollow],
  );

  const toggleFavourite = useCallback(
    (item: CardQuickActionItem) => {
      const titleKey = normalizeTitleKey(item.title) || `anilist-${item.anilistId ?? 'local'}`;
      const currentlyFavourite = isFavourite(item.anilistId, item.title);
      onToggleFavourite(
        {
          anilistId: item.anilistId ?? null,
          titleKey,
          title: item.title,
          posterUrl: item.posterUrl ?? null,
        },
        !currentlyFavourite,
      );
    },
    [isFavourite, onToggleFavourite],
  );

  const toggleSave = useCallback(
    async (item: CardQuickActionItem) => {
      if (item.anilistId == null) return;
      await onToggleSave({
        anilistId: item.anilistId,
        idMal: item.idMal ?? null,
        title: item.title,
        posterUrl: item.posterUrl ?? null,
        episodesCount: item.episodesCount ?? null,
      });
    },
    [onToggleSave],
  );

  const value = useMemo<CardActionsContextValue>(
    () => ({
      isFollowed,
      isFavourite,
      getWatchlistStatus,
      toggleFollow,
      toggleFavourite,
      toggleSave,
      watchTrailer: onWatchTrailer,
    }),
    [isFollowed, isFavourite, getWatchlistStatus, toggleFollow, toggleFavourite, toggleSave, onWatchTrailer],
  );

  return <CardActionsContext.Provider value={value}>{children}</CardActionsContext.Provider>;
};

export function useCardActions(): CardActionsContextValue {
  return useContext(CardActionsContext);
}
