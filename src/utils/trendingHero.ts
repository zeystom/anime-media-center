import type { RailItem } from '../hooks/useCatalog';

export const TRENDING_HERO_LIMIT = 6;
export const HERO_IDLE_TIMEOUT_MS = 120_000;
export const HERO_FAST_DEV_IDLE_TIMEOUT_MS = 5_000;
export const HERO_POINTER_MOVE_THRESHOLD_PX = 12;

export interface SelectTrendingHeroOptions {
  excludeAnilistId?: number | null;
  excludeTitle?: string | null;
}

export interface MinimalUpNextSlideInput {
  anilistId?: number | null;
  seasonName: string;
  episode: { filePath: string };
  isUpNext: boolean;
}

export type HeroSlide<TUpNext extends MinimalUpNextSlideInput = MinimalUpNextSlideInput> =
  | {
      kind: 'upNext';
      key: string;
      anilistId: number | null;
      data: TUpNext;
    }
  | {
      kind: 'trending';
      key: string;
      anilistId: number;
      item: RailItem;
      trendingRank: number;
    };

const FORMAT_LABELS: Record<string, string> = {
  TV: 'TV',
  TV_SHORT: 'TV Short',
  MOVIE: 'Movie',
  OVA: 'OVA',
  ONA: 'ONA',
  SPECIAL: 'Special',
  MUSIC: 'Music',
};

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function normalizeComparableTitle(value?: string | null): string {
  if (typeof value !== 'string') return '';
  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function itemMatchesTitle(item: RailItem, normalizedTarget: string): boolean {
  if (!normalizedTarget) return false;
  const candidates = [
    item.title,
    item.rawTitle?.english,
    item.rawTitle?.romaji,
    item.rawTitle?.native,
    ...(Array.isArray(item.synonyms) ? item.synonyms : []),
  ];
  return candidates.some((candidate) => normalizeComparableTitle(candidate) === normalizedTarget);
}

function sanitizeSlides(items: RailItem[] | null | undefined): RailItem[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const seen = new Set<number>();
  const valid: RailItem[] = [];
  for (const item of items) {
    if (!item || typeof item.anilistId !== 'number' || !Number.isInteger(item.anilistId) || item.anilistId <= 0) {
      continue;
    }
    if (item.isAdult) continue;
    if (seen.has(item.anilistId)) continue;
    seen.add(item.anilistId);
    valid.push(item);
  }
  return valid;
}

/**
 * Picks up to `limit` (default 6) featured trending slides for the Home hero
 * carousel. Preserves trending rank order while prioritizing titles with banner
 * art, topping up with poster-backed entries and falling back to seasonal picks.
 * Optionally excludes an active Up Next title by AniList ID (or normalized title
 * when local-only) so the unified 7-slide carousel contains no duplicates.
 */
export function selectTrendingHeroSlides(
  trendingItems: RailItem[],
  fallbackSeasonItems?: RailItem[],
  limit = TRENDING_HERO_LIMIT,
  options?: SelectTrendingHeroOptions,
): RailItem[] {
  const cap = Math.max(1, Math.trunc(Number(limit) || TRENDING_HERO_LIMIT));
  const primary = sanitizeSlides(trendingItems);
  const rawSource = primary.length > 0 ? primary : sanitizeSlides(fallbackSeasonItems);
  if (rawSource.length === 0) return [];

  const excludeId =
    typeof options?.excludeAnilistId === 'number' &&
    Number.isInteger(options.excludeAnilistId) &&
    options.excludeAnilistId > 0
      ? options.excludeAnilistId
      : null;
  const excludeNormalizedTitle =
    excludeId == null ? normalizeComparableTitle(options?.excludeTitle) : '';

  const source =
    excludeId != null
      ? rawSource.filter((item) => item.anilistId !== excludeId)
      : excludeNormalizedTitle
        ? rawSource.filter((item) => !itemMatchesTitle(item, excludeNormalizedTitle))
        : rawSource;

  if (source.length === 0) return [];

  const poolSize = Math.max(cap * 3, 18);
  const pool = source.slice(0, poolSize);

  const selected: RailItem[] = [];
  const selectedIds = new Set<number>();

  const takeMatching = (predicate: (item: RailItem) => boolean) => {
    for (const item of pool) {
      if (selected.length >= cap) break;
      if (selectedIds.has(item.anilistId)) continue;
      if (!predicate(item)) continue;
      selectedIds.add(item.anilistId);
      selected.push(item);
    }
  };

  takeMatching((item) => isNonEmptyString(item.bannerUrl));
  takeMatching((item) => isNonEmptyString(item.posterUrl));
  takeMatching(() => true);

  return selected;
}

/**
 * Builds the unified Home hero slide list:
 * - When `upNext` is present: Slide #0 is always `upNext`, followed by up to 6
 *   deduplicated trending slides (7 slides total).
 * - When `upNext` is null: returns up to 6 trending slides.
 */
export function buildHomeHeroSlides<TUpNext extends MinimalUpNextSlideInput>(
  upNext: TUpNext | null | undefined,
  trendingItems: RailItem[],
  fallbackSeasonItems?: RailItem[],
  trendingLimit = TRENDING_HERO_LIMIT,
): HeroSlide<TUpNext>[] {
  const trendingSlides = selectTrendingHeroSlides(
    trendingItems,
    fallbackSeasonItems,
    trendingLimit,
    upNext
      ? {
          excludeAnilistId: upNext.anilistId ?? null,
          excludeTitle: upNext.seasonName,
        }
      : undefined,
  );

  const mappedTrending: HeroSlide<TUpNext>[] = trendingSlides.map((item, idx) => ({
    kind: 'trending',
    key: `trending:${item.anilistId}`,
    anilistId: item.anilistId,
    item,
    trendingRank: idx + 1,
  }));

  if (!upNext) {
    return mappedTrending;
  }

  const normalizedId =
    typeof upNext.anilistId === 'number' && Number.isInteger(upNext.anilistId) && upNext.anilistId > 0
      ? upNext.anilistId
      : null;

  const upNextSlide: HeroSlide<TUpNext> = {
    kind: 'upNext',
    key: `upnext:${normalizedId ?? 'local'}:${upNext.episode.filePath}`,
    anilistId: normalizedId,
    data: upNext,
  };

  return [upNextSlide, ...mappedTrending];
}

/**
 * Filters out tiny optical-sensor pointer micro-jitter so resting cursor vibration
 * does not falsely count as active user input for the idle auto-play gate.
 */
export function hasSignificantPointerMove(
  prev: { x: number; y: number } | null,
  next: { x: number; y: number },
  thresholdPx = HERO_POINTER_MOVE_THRESHOLD_PX,
): boolean {
  if (!prev) return false;
  return Math.hypot(next.x - prev.x, next.y - prev.y) >= thresholdPx;
}

/** Strips HTML markup and trailing `(Source: ...)` attributions from AniList synopses. */
export function cleanHeroSynopsis(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s*\(Source:[^)]+\)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || null;
}

/** Formats AniList media format enum codes into concise display labels. */
export function formatHeroMediaFormat(format?: string | null): string | null {
  if (typeof format !== 'string') return null;
  const normalized = format.trim().toUpperCase();
  if (!normalized) return null;
  return FORMAT_LABELS[normalized] ?? normalized;
}
