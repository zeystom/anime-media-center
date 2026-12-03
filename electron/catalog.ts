/**
 * Catalog & metadata service: trending / seasonal / all-time popular listings,
 * airing schedule, recommendations, search and per-title details.
 *
 * Every service function is backed by the AniList GraphQL client (anilist.ts)
 * through a 3-layer cache mirroring kitsu.ts patterns: in-memory entries with
 * per-function TTL, disk JSON persisted as catalog_<name>.json inside
 * storage.getMetadataCacheDir(), and in-flight request deduplication.
 * All functions degrade gracefully: on network failure they return stale
 * cached data when present, otherwise an empty array / null — they never
 * throw to the caller.
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { storage } from './storage.ts';
import {
  queryTrending,
  queryPopularSeason,
  queryAllTimePopular,
  queryAiringSchedule,
  queryRecentlyFinished,
  queryRecommendations,
  querySearch,
  queryDetails,
  queryFranchise,
  queryFranchiseGraphBatch,
  queryFranchiseMedia,
  queryDiscoverCatalog,
  queryGenreCandidates,
  queryStudioMedia,
  queryStudiosSearch,
  type AniListAiringScheduleEntry,
  type AniListFranchiseNode,
  type AniListMedia,
  type AniListSeason,
  type AniListTag,
} from './anilist.ts';
import type { CatalogStudio, DiscoverCatalogParams } from './types.ts';

// --- Public types -----------------------------------------------------------

export interface CatalogNextAiringEpisode {
  episode: number;
  airingAt: number;
  timeUntilAiring: number;
}

export interface CatalogTrailer {
  id: string;
  site: 'youtube' | 'dailymotion';
  thumbnail: string | null;
}

export interface CatalogTag {
  name: string;
  rank: number | null;
  isSpoiler: boolean;
  category: string | null;
}

export interface CatalogItem {
  anilistId: number;
  idMal: number | null;
  countryOfOrigin: string | null;
  title: { romaji: string | null; english: string | null; native: string | null };
  synonyms: string[];
  posterUrl: string | null;
  coverColor?: string | null;
  bannerUrl: string | null;
  trailer: CatalogTrailer | null;
  description: string | null;
  genres: string[];
  tags: string[];
  tagDetails?: CatalogTag[];
  averageScore: number | null;
  popularity: number | null;
  trending: number | null;
  episodesCount: number | null;
  durationMinutes: number | null;
  format: string | null;
  status: string | null;
  isAdult: boolean;
  season: string | null;
  seasonYear: number | null;
  startDate: { year: number | null; month: number | null; day: number | null } | null;
  nextAiringEpisode: CatalogNextAiringEpisode | null;
  studios: string[];
  studioDetails?: CatalogStudio[];
  /** Non-original voice actor language codes when fetched via DETAILS_QUERY, or null on list items. */
  dubLanguages: string[] | null;
}

export interface CatalogRelatedTitle extends CatalogItem {
  relationType: string;
}

export interface AiringEntry {
  anilistId: number;
  idMal: number | null;
  /** English title, falling back to romaji. */
  title: string;
  posterUrl: string | null;
  coverColor?: string | null;
  bannerUrl?: string | null;
  episode: number | null;
  airingAt: number;
}

// --- Cache plumbing ---------------------------------------------------------

interface CacheEntry<T> {
  data: T;
  fetchedAt: number;
}

export interface DiscoverCatalogPage {
  items: CatalogItem[];
  page: number;
  hasNextPage: boolean;
}

export interface GenrePickRail {
  genre: string;
  items: CatalogItem[];
}

const memoryCache = new Map<string, CacheEntry<unknown>>();
const inFlightRequests = new Map<string, Promise<unknown>>();
const staleRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();

export type CatalogUpdateSection = 'trending' | 'season' | 'justAired' | 'allTime' | 'genrePicks' | 'schedule';

export interface CatalogUpdateEvent {
  section: CatalogUpdateSection;
  weekOffset?: number;
}

let catalogUpdatedListener: ((event: CatalogUpdateEvent) => void) | null = null;

export function setCatalogUpdatedListener(listener: ((event: CatalogUpdateEvent) => void) | null): void {
  catalogUpdatedListener = listener;
}

/**
 * Clears in-memory and disk catalog caches and notifies active sections so
 * Home & Discover views re-fetch fresh AniList metadata.
 */
export function clearCatalogCache(): { clearedFiles: number } {
  memoryCache.clear();
  for (const timer of staleRefreshTimers.values()) {
    clearTimeout(timer);
  }
  staleRefreshTimers.clear();

  let clearedFiles = 0;
  try {
    const dir = storage.getMetadataCacheDir();
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir)) {
        if (name.startsWith('catalog_') && name.endsWith('.json')) {
          try {
            fs.unlinkSync(path.join(dir, name));
            clearedFiles++;
          } catch {}
        }
      }
    }
  } catch {}

  const sections: CatalogUpdateSection[] = ['trending', 'season', 'justAired', 'allTime', 'genrePicks', 'schedule'];
  for (const section of sections) {
    try {
      catalogUpdatedListener?.({ section });
    } catch {}
  }
  return { clearedFiles };
}

const TTL_TRENDING_MS = 30 * 60 * 1000; // 30 minutes
const TTL_JUST_AIRED_MS = 30 * 60 * 1000; // 30 minutes
const TTL_POPULAR_SEASON_MS = 6 * 60 * 60 * 1000; // 6 hours
const TTL_ALL_TIME_POPULAR_MS = 24 * 60 * 60 * 1000; // 24 hours
const TTL_AIRING_SCHEDULE_MS = 10 * 60 * 1000; // 10 minutes — also used by the ongoing-episode watcher
const TTL_RECOMMENDATIONS_MS = 6 * 60 * 60 * 1000; // 6 hours
const TTL_SEARCH_MS = 5 * 60 * 1000; // 5 minutes (memory only)
const TTL_DETAILS_MS = 24 * 60 * 60 * 1000; // 24 hours
const TTL_GENRE_PICKS_MS = 3 * 24 * 60 * 60 * 1000; // refresh every three days

const DEFAULT_LIST_PER_PAGE = 36;

/**
 * Reads a disk cache entry (catalog_<name>.json). Returns null on any
 * problem; never throws.
 */
function readDiskCache(cacheName: string): CacheEntry<unknown> | null {
  try {
    const cacheFile = path.join(storage.getMetadataCacheDir(), `catalog_${cacheName}.json`);
    if (!fs.existsSync(cacheFile)) return null;
    const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf-8'));
    if (!parsed || typeof parsed !== 'object' || typeof parsed.fetchedAt !== 'number' || !('data' in parsed)) {
      return null;
    }
    return { data: parsed.data, fetchedAt: parsed.fetchedAt };
  } catch (err: any) {
    console.error(`Failed to read catalog cache ${cacheName}:`, err?.message || err);
    return null;
  }
}

function hasNonEmptyCacheData(data: unknown): boolean {
  if (Array.isArray(data)) return data.length > 0;
  return data !== null && data !== undefined;
}

/**
 * Persists a cache entry to disk (best effort; never throws).
 */
function writeDiskCache(cacheName: string, entry: CacheEntry<unknown>): void {
  try {
    const cacheFile = path.join(storage.getMetadataCacheDir(), `catalog_${cacheName}.json`);
    fs.writeFileSync(cacheFile, JSON.stringify(entry), 'utf-8');
  } catch (err: any) {
    console.error(`Failed to write catalog cache ${cacheName}:`, err?.message || err);
  }
}

async function writeDiskCacheAsync(cacheName: string, entry: CacheEntry<unknown>): Promise<void> {
  try {
    const cacheFile = path.join(storage.getMetadataCacheDir(), `catalog_${cacheName}.json`);
    await fs.promises.mkdir(path.dirname(cacheFile), { recursive: true });
    await fs.promises.writeFile(cacheFile, JSON.stringify(entry), 'utf-8');
  } catch (err: any) {
    console.error(`Failed to write catalog cache ${cacheName}:`, err?.message || err);
  }
}

/**
 * Shared cached-service plumbing: memory layer -> disk layer -> in-flight
 * dedup -> network fetch with stale-on-error fallback. The returned promise
 * never rejects.
 */
async function cachedServiceCall<T>(
  cacheName: string,
  ttlMs: number,
  fetcher: () => Promise<T>,
  options: {
    emptyValue: T;
    useDiskCache?: boolean;
    throwOnError?: boolean;
    staleWhileRevalidate?: boolean;
    isFresh?: (entry: CacheEntry<T>) => boolean;
    isUsable?: (entry: CacheEntry<T>) => boolean;
    notifyUpdate?: CatalogUpdateEvent;
  }
): Promise<T> {
  const useDiskCache = options.useDiskCache !== false;
  const usableCheck = (entry: CacheEntry<T>) => (options.isUsable ? options.isUsable(entry) : true);
  const freshCheck = (entry: CacheEntry<T>) =>
    usableCheck(entry) &&
    Date.now() - entry.fetchedAt < ttlMs &&
    (options.isFresh ? options.isFresh(entry) : true);

  // 1. In-memory cache
  const mem = memoryCache.get(cacheName);
  if (mem && freshCheck(mem as CacheEntry<T>)) {
    return mem.data as T;
  }

  // 2. Disk cache
  let disk: CacheEntry<unknown> | null = null;
  if (useDiskCache) {
    disk = readDiskCache(cacheName);
    if (disk && freshCheck(disk as CacheEntry<T>)) {
      memoryCache.set(cacheName, disk);
      return disk.data as T;
    }
  }

  // 3. Stale-while-revalidate for listing sections: serve non-empty usable cached data
  //    immediately and schedule one deduped background refresh after cold boot.
  const usableDisk = disk && usableCheck(disk as CacheEntry<T>) ? disk : null;
  const usableMem = mem && usableCheck(mem as CacheEntry<T>) ? mem : null;
  const staleEntry = usableDisk ?? usableMem;
  if (options.staleWhileRevalidate && staleEntry && hasNonEmptyCacheData(staleEntry.data)) {
    memoryCache.set(cacheName, staleEntry);
    if (!inFlightRequests.has(cacheName) && !staleRefreshTimers.has(cacheName)) {
      const timer = setTimeout(() => {
        staleRefreshTimers.delete(cacheName);
        if (inFlightRequests.has(cacheName)) return;
        const refresh = (async () => {
          try {
            const data = await fetcher();
            const entry: CacheEntry<T> = { data, fetchedAt: Date.now() };
            if (!hasNonEmptyCacheData(data) || (options.isUsable && !usableCheck(entry))) {
              return staleEntry.data as T;
            }
            memoryCache.set(cacheName, entry);
            if (useDiskCache) {
              await writeDiskCacheAsync(cacheName, entry);
            }
            if (options.notifyUpdate) {
              try {
                catalogUpdatedListener?.(options.notifyUpdate);
              } catch {}
            }
            return data;
          } catch (err: any) {
            console.warn(`Background catalog refresh failed for ${cacheName}:`, err?.message || err);
            return staleEntry.data as T;
          } finally {
            inFlightRequests.delete(cacheName);
          }
        })();
        inFlightRequests.set(cacheName, refresh);
      }, 4000);
      timer.unref?.();
      staleRefreshTimers.set(cacheName, timer);
    }
    return staleEntry.data as T;
  }

  // 4. In-flight deduplication
  const pending = inFlightRequests.get(cacheName);
  if (pending) {
    return pending as Promise<T>;
  }

  const request = (async () => {
    try {
      const data = await fetcher();
      const entry: CacheEntry<T> = { data, fetchedAt: Date.now() };
      const shouldCache = !options.isUsable || usableCheck(entry);
      if (shouldCache) {
        memoryCache.set(cacheName, entry);
        if (useDiskCache) {
          await writeDiskCacheAsync(cacheName, entry);
        }
      }
      if (options.notifyUpdate && hasNonEmptyCacheData(data) && shouldCache) {
        try {
          catalogUpdatedListener?.(options.notifyUpdate);
        } catch {}
      }
      return data;
    } catch (err: any) {
      // Degrade gracefully: stale usable cache beats an empty result
      console.error(`Catalog refresh failed for ${cacheName}, serving stale data if available:`, err?.message || err);
      if (usableDisk) {
        return usableDisk.data as T;
      }
      if (usableMem) {
        return usableMem.data as T;
      }
      if (options.throwOnError) throw err;
      return options.emptyValue;
    } finally {
      inFlightRequests.delete(cacheName);
    }
  })();

  inFlightRequests.set(cacheName, request);
  return request;
}

// --- Normalization ----------------------------------------------------------

export function pickEnglishSynonym(synonyms?: string[] | null): string | null {
  if (!Array.isArray(synonyms) || synonyms.length === 0) return null;
  const isEnglish = (s: string) => typeof s === 'string' && s.trim().length >= 2 && !/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u.test(s) && /[a-zA-Z]/.test(s);
  const candidates = synonyms.filter(isEnglish);
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.length - a.length);
  return candidates[0];
}

export function normalizeTrailer(
  rawTrailer: { id?: string | null; site?: string | null; thumbnail?: string | null } | null | undefined
): CatalogTrailer | null {
  const id = typeof rawTrailer?.id === 'string' ? rawTrailer.id.trim() : '';
  if (!id || !/^[A-Za-z0-9_-]{5,32}$/.test(id)) return null;
  const siteRaw = typeof rawTrailer?.site === 'string' ? rawTrailer.site.trim().toLowerCase() : 'youtube';
  if (siteRaw === 'youtube' || siteRaw === 'yt') {
    return {
      id,
      site: 'youtube',
      thumbnail: typeof rawTrailer?.thumbnail === 'string' && rawTrailer.thumbnail ? rawTrailer.thumbnail : `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    };
  }
  if (siteRaw === 'dailymotion') {
    return {
      id,
      site: 'dailymotion',
      thumbnail: typeof rawTrailer?.thumbnail === 'string' && rawTrailer.thumbnail ? rawTrailer.thumbnail : null,
    };
  }
  return null;
}

function normalizeAniListVoiceLanguage(rawLang: string | null | undefined): string | null {
  if (typeof rawLang !== 'string') return null;
  const cleaned = rawLang.trim().toLowerCase();
  if (!cleaned) return null;
  if (cleaned.startsWith('english')) return 'en';
  if (cleaned.startsWith('japanese')) return 'ja';
  if (cleaned.startsWith('russian')) return 'ru';
  if (cleaned.startsWith('spanish')) return 'es';
  if (cleaned.startsWith('german')) return 'de';
  if (cleaned.startsWith('french')) return 'fr';
  if (cleaned.startsWith('portuguese')) return 'pt';
  if (cleaned.startsWith('italian')) return 'it';
  if (cleaned.startsWith('korean')) return 'ko';
  if (cleaned.startsWith('chinese') || cleaned.startsWith('mandarin') || cleaned.startsWith('cantonese')) return 'zh';
  return cleaned.slice(0, 2);
}

function extractDubLanguages(raw: AniListMedia): string[] | null {
  if (!raw?.characters || !Array.isArray(raw.characters.edges)) return null;
  const origin = String(raw.countryOfOrigin || 'JP').toUpperCase();
  const nativeLang = origin === 'CN' || origin === 'TW' || origin === 'HK' ? 'zh' : origin === 'KR' ? 'ko' : 'ja';
  const langs = new Set<string>();
  for (const edge of raw.characters.edges) {
    if (!edge || !Array.isArray(edge.voiceActors)) continue;
    for (const va of edge.voiceActors) {
      const code = normalizeAniListVoiceLanguage(va?.languageV2);
      if (code && code !== nativeLang) langs.add(code);
    }
  }
  return Array.from(langs);
}

export function normalizeCoverColor(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(trimmed) ? trimmed : null;
}

/**
 * Converts a raw AniList media object into the normalized CatalogItem shape.
 * HTML tags are stripped from the description (same approach as kitsu.ts).
 */
export function normalizeMedia(raw: AniListMedia): CatalogItem {
  const rawDescription = typeof raw?.description === 'string' ? raw.description : '';
  const cleanedDescription = rawDescription.replace(/<[^>]+>/g, '').trim();

  const primaryStudioNodes = Array.isArray(raw?.studios?.nodes) ? raw.studios.nodes : [];
  const fallbackStudioNodes =
    primaryStudioNodes.length === 0 && Array.isArray(raw?.allStudios?.nodes)
      ? raw.allStudios.nodes.filter((n) => n?.isAnimationStudio === true)
      : [];
  const sourceStudioNodes = primaryStudioNodes.length > 0 ? primaryStudioNodes : fallbackStudioNodes;
  const seenStudioNames = new Set<string>();
  const studios: string[] = [];
  const studioDetails: CatalogStudio[] = [];
  for (const node of sourceStudioNodes) {
    const name = typeof node?.name === 'string' ? node.name.trim() : '';
    if (!name) continue;
    const key = name.toLowerCase();
    if (seenStudioNames.has(key)) continue;
    seenStudioNames.add(key);
    studios.push(name);
    if (typeof node?.id === 'number' && Number.isFinite(node.id) && node.id > 0) {
      studioDetails.push({
        id: Math.trunc(node.id),
        name,
        ...(typeof node.isAnimationStudio === 'boolean' ? { isAnimationStudio: node.isAnimationStudio } : {}),
      });
    }
  }

  return {
    anilistId: raw?.id,
    idMal: typeof raw?.idMal === 'number' ? raw.idMal : null,
    countryOfOrigin: raw?.countryOfOrigin || null,
    title: {
      romaji: raw?.title?.romaji || null,
      english: raw?.title?.english || null,
      native: raw?.title?.native || null,
    },
    synonyms: Array.isArray(raw?.synonyms) ? raw.synonyms.filter((s) => typeof s === 'string' && s.length > 0) : [],
    posterUrl: raw?.coverImage?.extraLarge || raw?.coverImage?.large || null,
    coverColor: normalizeCoverColor(raw?.coverImage?.color),
    bannerUrl: raw?.bannerImage || null,
    trailer: normalizeTrailer(raw?.trailer),
    description: cleanedDescription ? cleanedDescription : null,
    genres: Array.isArray(raw?.genres) ? raw.genres : [],
    // Names only; tag rank (agreement %) is fetched but intentionally not
    // surfaced to keep the IPC payload lean.
    tags: Array.isArray(raw?.tags) ? raw.tags.map((t) => t?.name).filter((n): n is string => !!n) : [],
    tagDetails: Array.isArray(raw?.tags)
      ? raw.tags
          .filter((t): t is AniListTag => Boolean(t && typeof t.name === 'string' && t.name.trim()))
          .map((t) => ({
            name: t.name.trim(),
            rank: typeof t.rank === 'number' ? t.rank : null,
            isSpoiler: Boolean(t.isMediaSpoiler || t.isGeneralSpoiler),
            category: typeof t.category === 'string' && t.category.trim() ? t.category.trim() : null,
          }))
          .sort((a, b) => (b.rank ?? -1) - (a.rank ?? -1))
      : [],
    averageScore: typeof raw?.averageScore === 'number' ? raw.averageScore : null,
    popularity: typeof raw?.popularity === 'number' ? raw.popularity : null,
    trending: typeof raw?.trending === 'number' ? raw.trending : null,
    episodesCount: typeof raw?.episodes === 'number' ? raw.episodes : null,
    durationMinutes: typeof raw?.duration === 'number' ? raw.duration : null,
    format: raw?.format || null,
    status: raw?.status || null,
    isAdult: raw?.isAdult === true || (Array.isArray(raw?.genres) && raw.genres.some((g) => g?.toLowerCase() === 'hentai')),
    season: raw?.season || null,
    seasonYear: typeof raw?.seasonYear === 'number' ? raw.seasonYear : null,
    startDate:
      raw?.startDate && (typeof raw.startDate.year === 'number' || typeof raw.startDate.month === 'number' || typeof raw.startDate.day === 'number')
        ? {
            year: typeof raw.startDate.year === 'number' ? raw.startDate.year : null,
            month: typeof raw.startDate.month === 'number' ? raw.startDate.month : null,
            day: typeof raw.startDate.day === 'number' ? raw.startDate.day : null,
          }
        : null,
    nextAiringEpisode: raw?.nextAiringEpisode
      ? {
          episode: raw.nextAiringEpisode.episode,
          airingAt: raw.nextAiringEpisode.airingAt,
          timeUntilAiring: raw.nextAiringEpisode.timeUntilAiring,
        }
      : null,
    studios,
    studioDetails,
    dubLanguages: extractDubLanguages(raw),
  };
}

// --- Season & week helpers --------------------------------------------------

/**
 * Earliest premieres of a new anime season in Japan typically begin airing
 * around the 5th of Jan/Apr/Jul/Oct, so Home and Discover stay on the active
 * previous season until then (aligned with DiscoverView's 4-day delay).
 */
const SEASON_ROLLOVER_DELAY_DAYS = 4;

export function getCurrentAniListSeason(date: Date = new Date()): { season: AniListSeason; year: number } {
  const shifted = new Date(date.getFullYear(), date.getMonth(), date.getDate() - SEASON_ROLLOVER_DELAY_DAYS);
  const month = shifted.getMonth();
  const year = shifted.getFullYear();
  if (month < 3) {
    return { season: 'WINTER', year };
  }
  if (month < 6) {
    return { season: 'SPRING', year };
  }
  if (month < 9) {
    return { season: 'SUMMER', year };
  }
  return { season: 'FALL', year };
}

/**
 * Computes the [from, to] unix range (seconds) of the calendar week (Monday
 * 00:00 local time) that `weekOffset` points at, relative to the current week
 * (weekOffset = 0). The range is 7 days long, `to` exclusive.
 */
export function getAiringWeekRange(weekOffset = 0): { from: number; to: number } {
  const now = new Date();
  const weekStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const daysSinceMonday = (weekStart.getDay() + 6) % 7; // 0 = Monday
  weekStart.setDate(weekStart.getDate() - daysSinceMonday + weekOffset * 7);
  const from = Math.floor(weekStart.getTime() / 1000);
  return { from, to: from + 7 * 24 * 60 * 60 };
}

// --- Cached service functions -----------------------------------------------

/**
 * Currently trending anime. TTL 30 min.
 */
export async function getTrending(perPage = DEFAULT_LIST_PER_PAGE): Promise<CatalogItem[]> {
  return cachedServiceCall('trending_jp', TTL_TRENDING_MS, async () => {
    const media = await queryTrending(perPage);
    return media.map(normalizeMedia);
  }, { emptyValue: [], staleWhileRevalidate: true, notifyUpdate: { section: 'trending' } });
}

/**
 * Most popular anime of the current season (derived from the current month
 * using AniList conventions). TTL 6 h.
 */
export async function getPopularSeason(perPage = DEFAULT_LIST_PER_PAGE): Promise<CatalogItem[]> {
  const { season, year } = getCurrentAniListSeason();
  return cachedServiceCall(`popular_season_jp_${season}_${year}`, TTL_POPULAR_SEASON_MS, async () => {
    const media = await queryPopularSeason(season, year, perPage);
    return media.map(normalizeMedia);
  }, { emptyValue: [], staleWhileRevalidate: true, notifyUpdate: { section: 'season' } });
}

/**
 * Deduplicates, filters out music videos/shorts/chibi/unrated/obscure filler,
 * and ranks recently completed (`status: FINISHED`) anime by balancing finish
 * week recency with popularity, trending, rating quality, and format.
 */
export function rankRecentlyFinishedMedia(
  mediaList: AniListMedia[],
  nowMs = Date.now(),
): CatalogItem[] {
  const uniqueById = new Map<number, AniListMedia>();
  for (const media of mediaList) {
    if (!media || typeof media.id !== 'number' || media.id <= 0) continue;
    if (!uniqueById.has(media.id)) {
      uniqueById.set(media.id, media);
    }
  }

  const scored: Array<{
    item: CatalogItem;
    isLowPriority: boolean;
    weekBucket: number;
    priorityScore: number;
    endMs: number;
    popularity: number;
  }> = [];

  for (const media of uniqueById.values()) {
    if (String(media.status || '').toUpperCase() !== 'FINISHED') continue;
    if (media.countryOfOrigin !== 'JP') continue;
    const format = String(media.format || '').toUpperCase();
    if (format === 'MUSIC') continue;
    if (media.isAdult === true) continue;
    const hasHentaiGenre = Array.isArray(media.genres) && media.genres.some((g) => g?.toLowerCase() === 'hentai');
    const hasHentaiTag = Array.isArray(media.tags) && media.tags.some((t) => t?.name?.toLowerCase().includes('hentai'));
    if (hasHentaiGenre || hasHentaiTag) continue;

    const endYear = media.endDate?.year;
    const endMonth = media.endDate?.month;
    if (typeof endYear !== 'number' || typeof endMonth !== 'number' || endYear <= 0 || endMonth < 1 || endMonth > 12) {
      continue;
    }
    const endDay = typeof media.endDate?.day === 'number' && media.endDate.day >= 1 && media.endDate.day <= 31
      ? media.endDate.day
      : 1;
    const endMs = Date.UTC(endYear, endMonth - 1, endDay);
    if (endMs > nowMs + 86_400_000) continue;

    const popularity = typeof media.popularity === 'number' ? media.popularity : 0;
    const trending = typeof media.trending === 'number' ? media.trending : 0;
    const avgScore = typeof media.averageScore === 'number' ? media.averageScore : null;
    const duration = typeof media.duration === 'number' ? media.duration : null;
    const isShortFormat = format === 'TV_SHORT' || format === 'OVA' || format === 'SPECIAL';

    if ((avgScore == null || avgScore <= 0) && popularity < 20_000) {
      continue;
    }
    if (duration != null && duration > 0 && duration <= 10 && !(popularity >= 25_000 && (avgScore ?? 0) >= 72)) {
      continue;
    }
    if (isShortFormat && (popularity < 10_000 || (avgScore ?? 0) < 65)) {
      continue;
    }
    if (format === 'MOVIE' && (popularity < 10_000 || (avgScore ?? 0) < 65)) {
      continue;
    }
    const hasChibiTag = Array.isArray(media.tags) && media.tags.some((t) => t?.name?.toLowerCase() === 'chibi');
    const hasKidsGenre = Array.isArray(media.genres) && media.genres.some((g) => g?.toLowerCase() === 'kids');
    if (hasChibiTag && (isShortFormat || (duration != null && duration <= 12)) && popularity < 20_000) {
      continue;
    }
    if (hasKidsGenre && popularity < 20_000) {
      continue;
    }

    const isLowPriority =
      (popularity < 5_000 && (avgScore ?? 0) < 72) ||
      ((avgScore ?? 0) < 58 && popularity < 15_000);

    const daysAgo = Math.max(0, Math.floor((nowMs - endMs) / 86_400_000));
    const weekBucket = Math.floor(daysAgo / 7);
    const withinWeekRecency = Math.max(0, 4 - (daysAgo % 7) * 0.6);
    const popScore = Math.min(45, Math.log10(Math.max(10, popularity)) * 10 - 15);
    const trendBoost = Math.min(15, Math.log10(Math.max(1, trending + 1)) * 7.5);
    const qualityAdj =
      avgScore != null && avgScore > 0
        ? avgScore >= 70
          ? (avgScore - 65) * 0.6
          : avgScore < 60
            ? -(60 - avgScore) * 1.1
            : (avgScore - 65) * 0.4
        : -6;
    const formatAdj =
      format === 'TV' || (format === 'ONA' && (duration == null || duration >= 15))
        ? 8
        : format === 'MOVIE'
          ? 2
          : isShortFormat
            ? -10
            : 0;

    scored.push({
      item: normalizeMedia(media),
      isLowPriority,
      weekBucket,
      priorityScore: popScore + trendBoost + qualityAdj + formatAdj + withinWeekRecency,
      endMs,
      popularity,
    });
  }

  scored.sort(
    (a, b) =>
      Number(a.isLowPriority) - Number(b.isLowPriority) ||
      a.weekBucket - b.weekBucket ||
      b.priorityScore - a.priorityScore ||
      b.endMs - a.endMs ||
      b.popularity - a.popularity,
  );
  return scored.map((entry) => entry.item);
}

/**
 * Recently finished anime whose full run has completed (status: FINISHED),
 * prioritized by completion week recency + popularity + score. TTL 30 min.
 */
export async function getJustAired(perPage = DEFAULT_LIST_PER_PAGE): Promise<CatalogItem[]> {
  const cap = Math.max(1, Math.min(100, Math.floor(perPage)));
  const all = await cachedServiceCall('recently_finished_jp_v1', TTL_JUST_AIRED_MS, async () => {
    const now = new Date();
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const endDateLesser =
      tomorrow.getFullYear() * 10000 + (tomorrow.getMonth() + 1) * 100 + tomorrow.getDate();
    const media = await queryRecentlyFinished(endDateLesser, 50);
    return rankRecentlyFinishedMedia(media, now.getTime()).slice(0, 100);
  }, { emptyValue: [], staleWhileRevalidate: true, notifyUpdate: { section: 'justAired' } });
  return all.slice(0, cap);
}

const DISCOVER_PAGE_SIZE = 30;
const DISCOVER_FILTERED_PAGE_SIZE = 50;
const DISCOVER_FILTERED_PAGE_COUNT = 5;
const DISCOVER_STUDIO_FILTERED_PAGE_COUNT = 4;

function matchesStudio(item: CatalogItem, studioId?: number, studioName?: string): boolean {
  if (studioId && Array.isArray(item.studioDetails) && item.studioDetails.some((s) => s.id === studioId)) {
    return true;
  }
  if (studioName) {
    const lower = studioName.toLowerCase();
    if (Array.isArray(item.studios) && item.studios.some((s) => s.toLowerCase() === lower)) {
      return true;
    }
    if (Array.isArray(item.studioDetails) && item.studioDetails.some((s) => s.name.toLowerCase() === lower)) {
      return true;
    }
  }
  return false;
}

/** Filtered, paginated catalog query used by the Discover page. */
export async function getDiscoverCatalog(
  params: DiscoverCatalogParams,
  recommendationSeeds: number[] = []
): Promise<DiscoverCatalogPage> {
  const mode = params.mode;
  const page = Math.max(1, Math.min(500, Math.floor(Number(params.page) || 1)));
  const search = typeof params.search === 'string' ? params.search.trim().slice(0, 100) : '';
  const studioId = typeof params.studioId === 'number' && Number.isFinite(params.studioId) && params.studioId > 0
    ? Math.floor(params.studioId)
    : undefined;
  const studioName = typeof params.studioName === 'string' ? params.studioName.trim().slice(0, 100) : '';
  const useSelectedSeason =
    (mode === 'season' && params.seasonFilterEnabled !== false) ||
    ((mode === 'recommended' || mode === 'justAired') && params.seasonFilterEnabled === true) ||
    (mode === 'search' && params.searchScope === 'season');
  const { season: currentSeason, year: currentYear } = getCurrentAniListSeason();
  const season = useSelectedSeason ? (params.season || currentSeason) : undefined;
  const seasonYear = useSelectedSeason
    ? Math.max(1970, Math.min(currentYear + 1, Math.floor(Number(params.year) || currentYear)))
    : undefined;
  const countryOfOrigin = mode === 'search' && search && params.searchScope === 'all' ? undefined : 'JP';
  const sort = params.sort || (mode === 'trending' ? 'TRENDING_DESC' : mode === 'recommended' ? 'RECOMMENDATION' : mode === 'justAired' ? 'RECENTLY_AIRED' : 'POPULARITY_DESC');
  const inputGenres = Array.isArray(params.genres) && params.genres.length > 0
    ? params.genres
    : (params.genre ? [params.genre] : []);
  const filters = {
    genres: inputGenres.length > 0 ? inputGenres : undefined,
    genre: inputGenres[0] || undefined,
    format: params.format || undefined,
    status: params.status || undefined,
    minScore: params.minScore && params.minScore > 0 ? Math.max(0, Math.min(100, Math.floor(params.minScore))) : undefined,
  };

  if (mode === 'recommended' || mode === 'justAired') {
    const sourceItems = mode === 'recommended'
      ? (recommendationSeeds.length > 0 ? await getRecommendations(recommendationSeeds, 100) : [])
      : await getJustAired(100);
    const filtered = sourceItems.filter((item) => {
      if (item.isAdult || item.genres.some((g) => g.toLowerCase() === 'hentai')) return false;
      if ((studioId || studioName) && !matchesStudio(item, studioId, studioName)) return false;
      if (season && item.season !== season) return false;
      if (seasonYear && (item.seasonYear ?? item.startDate?.year) !== seasonYear) return false;
      if (inputGenres.length > 0) {
        const matchesAll = inputGenres.every((sel) => {
          const lower = sel.toLowerCase();
          return item.genres.some((value) => value.toLowerCase() === lower) ||
            item.tags.some((value) => value.toLowerCase() === lower);
        });
        if (!matchesAll) return false;
      }
      if (filters.format && item.format !== filters.format) return false;
      if (filters.status && item.status !== filters.status) return false;
      if (filters.minScore && (item.averageScore == null || item.averageScore < filters.minScore)) return false;
      return true;
    });
    filtered.sort((a, b) => {
      if (sort === 'TITLE_ROMAJI') return (a.title.english || a.title.romaji || '').localeCompare(b.title.english || b.title.romaji || '');
      if (sort === 'SCORE_DESC') return (b.averageScore || 0) - (a.averageScore || 0);
      if (sort === 'POPULARITY_DESC') return (b.popularity || 0) - (a.popularity || 0);
      if (sort === 'TRENDING_DESC') return (b.trending || 0) - (a.trending || 0);
      return 0; // preserve personalized recommendation or recent-aired priority ranking
    });
    const start = (page - 1) * DISCOVER_PAGE_SIZE;
    return { items: filtered.slice(start, start + DISCOVER_PAGE_SIZE), page, hasNextPage: filtered.length > start + DISCOVER_PAGE_SIZE };
  }

  if (studioId || studioName) {
    const hasExtraStudioFilters = Boolean(
      search ||
      season ||
      seasonYear ||
      inputGenres.length > 0 ||
      filters.format ||
      filters.status ||
      filters.minScore ||
      (params.ageRating && params.ageRating !== 'ALL')
    );
    const perPage = hasExtraStudioFilters ? DISCOVER_FILTERED_PAGE_SIZE : DISCOVER_PAGE_SIZE;
    const pageCount = hasExtraStudioFilters ? DISCOVER_STUDIO_FILTERED_PAGE_COUNT : 1;
    const studioSort = sort === 'TRENDING_DESC' || sort === 'SCORE_DESC' || sort === 'TITLE_ROMAJI' ? sort : 'POPULARITY_DESC';
    const cacheName = `discover_studio_${crypto.createHash('md5').update(JSON.stringify({ studioId, studioName: studioName.toLowerCase(), sort: studioSort, page, perPage, pageCount })).digest('hex')}`;
    const batch = await cachedServiceCall(cacheName, 10 * 60 * 1000, async () => {
      const result = await queryStudioMedia({
        studioId,
        studioName: studioId ? undefined : studioName,
        page,
        perPage,
        pageCount,
        sort: studioSort,
      });
      return { items: result.items.map(normalizeMedia), page: page + pageCount - 1, hasNextPage: result.hasNextPage };
    }, { emptyValue: { items: [], page, hasNextPage: false }, throwOnError: true });

    const filtered = batch.items.filter((item) => {
      if (item.isAdult || item.genres.some((g) => g.toLowerCase() === 'hentai') || item.tags.some((t) => t.toLowerCase().includes('hentai'))) {
        return false;
      }
      if (search) {
        const q = search.toLowerCase();
        const candidates = [
          item.title.english,
          item.title.romaji,
          item.title.native,
          ...(Array.isArray(item.synonyms) ? item.synonyms : []),
        ];
        if (!candidates.some((value) => typeof value === 'string' && value.toLowerCase().includes(q))) {
          return false;
        }
      }
      if (season && item.season !== season) return false;
      if (seasonYear && (item.seasonYear ?? item.startDate?.year) !== seasonYear) return false;
      if (inputGenres.length > 0) {
        const matchesAll = inputGenres.every((sel) => {
          const lower = sel.toLowerCase();
          return item.genres.some((value) => value.toLowerCase() === lower) ||
            item.tags.some((value) => value.toLowerCase() === lower);
        });
        if (!matchesAll) return false;
      }
      if (filters.format && item.format !== filters.format) return false;
      if (filters.status && item.status !== filters.status) return false;
      if (filters.minScore && (item.averageScore == null || item.averageScore < filters.minScore)) return false;
      return true;
    });

    return { items: filtered, page: batch.page, hasNextPage: batch.hasNextPage };
  }

  const perPage = params.ageRating && params.ageRating !== 'ALL' ? DISCOVER_FILTERED_PAGE_SIZE : DISCOVER_PAGE_SIZE;
  const pageCount = perPage === DISCOVER_FILTERED_PAGE_SIZE ? DISCOVER_FILTERED_PAGE_COUNT : 1;
  const cacheName = `discover_${crypto.createHash('md5').update(JSON.stringify({ mode, search, scope: params.searchScope, season, seasonYear, filters, sort, page, perPage, pageCount, countryOfOrigin })).digest('hex')}`;
  return cachedServiceCall(cacheName, 5 * 60 * 1000, async () => {
    const result = await queryDiscoverCatalog({
      page,
      perPage,
      pageCount,
      search: mode === 'search' ? search : undefined,
      season,
      seasonYear,
      ...filters,
      isAdult: false,
      sort,
      countryOfOrigin,
    });
    return { items: result.items.map(normalizeMedia), page: page + pageCount - 1, hasNextPage: result.hasNextPage };
  }, { emptyValue: { items: [], page, hasNextPage: false }, throwOnError: true });
}

/**
 * All-time popular anime. TTL 24 h.
 */
export async function getAllTimePopular(perPage = DEFAULT_LIST_PER_PAGE): Promise<CatalogItem[]> {
  return cachedServiceCall('all_time_popular_jp', TTL_ALL_TIME_POPULAR_MS, async () => {
    const media = await queryAllTimePopular(perPage);
    return media.map(normalizeMedia);
  }, { emptyValue: [], staleWhileRevalidate: true, notifyUpdate: { section: 'allTime' } });
}

const HOME_PICK_GENRES = ['Action', 'Fantasy', 'Comedy', 'Drama', 'Sci-Fi'];

/**
 * Returns a persisted, three-day snapshot of randomized home genre rails.
 * Each rail favors scores >=65 and reserves up to two slots for lower-scored
 * titles, while excluding adult entries and duplicate titles across rails.
 */
const HOME_GENRE_RAIL_SIZE = 24;

export async function getGenrePicks(): Promise<GenrePickRail[]> {
  return cachedServiceCall('home_genre_picks_v2', TTL_GENRE_PICKS_MS, async () => {
    const candidates = await queryGenreCandidates(
      HOME_PICK_GENRES.map((genre) => ({ genre, page: 1 + Math.floor(Math.random() * 16) })),
      50
    );
    const used = new Set<number>();

    return HOME_PICK_GENRES.map((genre) => {
      const pool = (candidates[genre] || [])
        .filter((media) => media.countryOfOrigin === 'JP' && media.isAdult !== true && !used.has(media.id));
      const randomizedScore = new Map(pool.map((media) => [media.id, (media.averageScore ?? 0) + Math.random() * 24]));
      const randomScoreOrder = (a: AniListMedia, b: AniListMedia) =>
        (randomizedScore.get(b.id) ?? 0) - (randomizedScore.get(a.id) ?? 0);
      const wellRated = pool.filter((media) => typeof media.averageScore === 'number' && media.averageScore >= 65)
        .sort(randomScoreOrder);
      const hiddenGems = pool.filter((media) => typeof media.averageScore === 'number' && media.averageScore >= 40 && media.averageScore < 65)
        .sort(() => Math.random() - 0.5);
      const selected = [...wellRated.slice(0, 20), ...hiddenGems.slice(0, 4)];

      // Fill short rails with other rated titles first, then remaining pool titles so
      // wide screens still get rich horizontal scrolling.
      if (selected.length < HOME_GENRE_RAIL_SIZE) {
        const selectedIds = new Set(selected.map((media) => media.id));
        const ratedFill = pool
          .filter((media) => typeof media.averageScore === 'number' && !selectedIds.has(media.id))
          .sort(randomScoreOrder)
          .slice(0, HOME_GENRE_RAIL_SIZE - selected.length);
        selected.push(...ratedFill);
        ratedFill.forEach((media) => selectedIds.add(media.id));

        if (selected.length < HOME_GENRE_RAIL_SIZE) {
          const fallbackFill = pool
            .filter((media) => !selectedIds.has(media.id))
            .slice(0, HOME_GENRE_RAIL_SIZE - selected.length);
          selected.push(...fallbackFill);
        }
      }

      selected.forEach((media) => used.add(media.id));
      return { genre, items: selected.map(normalizeMedia) };
    });
  }, { emptyValue: [], staleWhileRevalidate: true, notifyUpdate: { section: 'genrePicks' } });
}

/**
 * Airing schedule entries for the calendar week (Monday-Sunday, local time)
 * `weekOffset` weeks from the current one, sorted by airingAt. TTL 30 min.
 */
export async function getAiringSchedule(weekOffset = 0): Promise<AiringEntry[]> {
  const offset = Math.trunc(Number(weekOffset) || 0);
  const { from, to } = getAiringWeekRange(offset);
  return cachedServiceCall(`schedule_jp_${offset}`, TTL_AIRING_SCHEDULE_MS, async () => {
    const entries = await queryAiringSchedule(from, to, 50);
    const items: AiringEntry[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      const media = entry.media;
      if (!media || media.countryOfOrigin !== 'JP') continue;
      const airingAt = typeof entry.airingAt === 'number' ? entry.airingAt : 0;
      if (airingAt < from || airingAt >= to) continue; // paranoia against server drift
      const dedupeKey = `${media.id}:${entry.episode ?? '?'}:${airingAt}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      items.push({
        anilistId: media.id,
        idMal: typeof media.idMal === 'number' ? media.idMal : null,
        title: media.title?.english || media.title?.romaji || `Anime #${media.id}`,
        posterUrl: media.coverImage?.extraLarge || media.coverImage?.large || null,
        coverColor: normalizeCoverColor(media.coverImage?.color),
        bannerUrl: media.bannerImage || null,
        episode:
          typeof entry.episode === 'number'
            ? entry.episode
            : typeof media.nextAiringEpisode?.episode === 'number'
            ? media.nextAiringEpisode.episode
            : null,
        airingAt,
      });
    }
    items.sort((a, b) => a.airingAt - b.airingAt || a.anilistId - b.anilistId || (a.episode ?? 0) - (b.episode ?? 0));
    return items;
  }, {
    emptyValue: [],
    staleWhileRevalidate: true,
    notifyUpdate: { section: 'schedule', weekOffset: offset },
    isUsable: (entry) =>
      Array.isArray(entry.data) &&
      entry.data.length > 0 &&
      entry.data.every(
        (item) => item && typeof item.airingAt === 'number' && item.airingAt >= from && item.airingAt < to
      ),
  });
}

/**
 * Anime recommended for the given seed AniList IDs. Recommendations that
 * appear for more seeds rank first, then by average score; the seeds
 * themselves are always excluded. Cache key is a hash of the sorted seed
 * list. TTL 6 h.
 */
export async function getRecommendations(seedAnilistIds: number[], limit = 24): Promise<CatalogItem[]> {
  const seeds = Array.from(
    new Set(
      (Array.isArray(seedAnilistIds) ? seedAnilistIds : [])
        .map((id) => Math.trunc(Number(id)))
        .filter((id) => Number.isFinite(id) && id > 0)
    )
  );
  if (seeds.length === 0) return [];
  seeds.sort((a, b) => a - b);

  const seedKey = crypto.createHash('md5').update(seeds.join(',')).digest('hex');
  const cacheName = `recs_jp_${seedKey}_${Math.max(1, Math.floor(limit))}`;

  return cachedServiceCall(cacheName, TTL_RECOMMENDATIONS_MS, async () => {
    const recommended = await queryRecommendations(seeds);
    const seedSet = new Set(seeds);
    const counts = new Map<number, number>();
    const firstSeen = new Map<number, AniListMedia>();
    for (const media of recommended) {
      if (!media || media.countryOfOrigin !== 'JP' || seedSet.has(media.id)) continue;
      counts.set(media.id, (counts.get(media.id) || 0) + 1);
      if (!firstSeen.has(media.id)) {
        firstSeen.set(media.id, media);
      }
    }
    const ranked = Array.from(firstSeen.values())
      .sort((a, b) => {
        const ca = counts.get(a.id) || 0;
        const cb = counts.get(b.id) || 0;
        if (cb !== ca) return cb - ca;
        const sa = typeof a.averageScore === 'number' ? a.averageScore : 0;
        const sb = typeof b.averageScore === 'number' ? b.averageScore : 0;
        if (sb !== sa) return sb - sa;
        return a.id - b.id;
      })
      .slice(0, Math.max(1, limit));
    return ranked.map(normalizeMedia);
  }, { emptyValue: [] });
}

/**
 * Catalog search by title (memory cache only, 5 min TTL — searches are too
 * user-specific to be worth persisting to disk).
 */
export async function searchCatalog(query: string): Promise<CatalogItem[]> {
  const q = (query || '').trim();
  if (!q) return [];
  const cacheName = `search_${crypto.createHash('md5').update(q.toLowerCase()).digest('hex')}`;
  return cachedServiceCall(cacheName, TTL_SEARCH_MS, async () => {
    const media = await querySearch(q, DEFAULT_LIST_PER_PAGE);
    return media.map(normalizeMedia);
  }, { emptyValue: [], useDiskCache: false });
}

/**
 * Searches AniList studios by name for the Discover studio picker. TTL 30 min.
 */
export async function searchStudios(query: string): Promise<CatalogStudio[]> {
  const clean = (typeof query === 'string' ? query : '').trim().slice(0, 80);
  if (!clean) return [];
  const cacheName = `studio_search_${crypto.createHash('md5').update(clean.toLowerCase()).digest('hex')}`;
  return cachedServiceCall(cacheName, 30 * 60 * 1000, async () => {
    const studios = await queryStudiosSearch(clean, 15);
    return studios.map((studio) => ({
      id: studio.id,
      name: studio.name,
      isAnimationStudio: studio.isAnimationStudio,
    }));
  }, { emptyValue: [] });
}

function isCatalogDetailsEntryFresh(entry: CacheEntry<CatalogItem | null>): boolean {
  if (entry.data && (!('trailer' in entry.data) || !('dubLanguages' in entry.data) || !('tagDetails' in entry.data) || !('studioDetails' in entry.data))) {
    return false;
  }
  if (entry.data?.status === 'FINISHED') return true;
  const nextAt = entry.data?.nextAiringEpisode?.airingAt;
  if (typeof nextAt === 'number' && Number.isFinite(nextAt) && nextAt > 0) {
    return Date.now() < nextAt * 1000 + 60_000;
  }
  return true;
}

/**
 * Returns true if catalog details for `anilistId` are already fresh in memory
 * or on disk so speculative hover warming can exit with zero work.
 */
export function isCatalogDetailsCached(anilistId: number): boolean {
  const id = Math.trunc(Number(anilistId));
  if (!Number.isFinite(id) || id <= 0) return false;
  const cacheName = `details_${id}`;
  const isFresh = (entry: CacheEntry<unknown> | null): boolean =>
    Boolean(
      entry &&
      Date.now() - entry.fetchedAt < TTL_DETAILS_MS &&
      isCatalogDetailsEntryFresh(entry as CacheEntry<CatalogItem | null>),
    );
  const mem = memoryCache.get(cacheName);
  if (isFresh(mem ?? null)) return true;
  const disk = readDiskCache(cacheName);
  if (disk && isFresh(disk)) {
    memoryCache.set(cacheName, disk);
    return true;
  }
  return false;
}

/**
 * Full catalog details for a single AniList ID (null if the title does not
 * exist — successful misses are negatively cached for the TTL window).
 * TTL 24 h.
 */
export async function getCatalogDetails(
  anilistId: number,
  options?: { priority?: 'high' | 'normal' | 'low' },
): Promise<CatalogItem | null> {
  const id = Math.trunc(Number(anilistId));
  if (!Number.isFinite(id) || id <= 0) return null;
  return cachedServiceCall(`details_${id}`, TTL_DETAILS_MS, async () => {
    const media = await queryDetails(id, options);
    return media ? normalizeMedia(media) : null;
  }, {
    emptyValue: null,
    isFresh: isCatalogDetailsEntryFresh,
  });
}

const TTL_TRAILER_HIT_MS = 7 * 24 * 60 * 60 * 1000;
const trailerNegativeMem = new Map<string, number>();

async function fetchJsonWithTimeout(url: string, headers: Record<string, string>, timeoutMs = 5500): Promise<any | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolves a playable official trailer (YouTube / Dailymotion) for an anime:
 * checks AniList `trailer` first, then falls back to Jikan v4 (by idMal) and
 * Kitsu (by title). Positive hits cache on disk for 7 days; misses backoff 1h.
 */
export async function getAnimeTrailer(params: {
  anilistId?: number | null;
  idMal?: number | null;
  title?: string | null;
}): Promise<CatalogTrailer | null> {
  const anilistId = typeof params?.anilistId === 'number' && params.anilistId > 0 ? Math.trunc(params.anilistId) : null;
  let idMal = typeof params?.idMal === 'number' && params.idMal > 0 ? Math.trunc(params.idMal) : null;
  let lookupTitle = typeof params?.title === 'string' ? params.title.trim() : '';

  const cacheKey = anilistId
    ? `trailer_v1_${anilistId}`
    : idMal
      ? `trailer_v1_mal_${idMal}`
      : `trailer_v1_q_${crypto.createHash('md5').update(lookupTitle.toLowerCase()).digest('hex')}`;

  const mem = memoryCache.get(cacheKey);
  if (mem && Date.now() - mem.fetchedAt < TTL_TRAILER_HIT_MS && mem.data) {
    return mem.data as CatalogTrailer;
  }
  const disk = readDiskCache(cacheKey);
  if (disk && Date.now() - disk.fetchedAt < TTL_TRAILER_HIT_MS && disk.data) {
    memoryCache.set(cacheKey, disk);
    return disk.data as CatalogTrailer;
  }
  const missAt = trailerNegativeMem.get(cacheKey);
  if (missAt && Date.now() - missAt < 60 * 60 * 1000) {
    return null;
  }

  let resolved: CatalogTrailer | null = null;
  if (anilistId) {
    const details = await getCatalogDetails(anilistId).catch(() => null);
    if (details?.trailer) {
      resolved = details.trailer;
    }
    if (!idMal && details?.idMal) idMal = details.idMal;
    if (!lookupTitle && details) {
      lookupTitle = details.title.english || details.title.romaji || '';
    }
  }

  // Fallback 1: Jikan v4 (MyAnimeList) when idMal is known
  if (!resolved && idMal) {
    const jikan = await fetchJsonWithTimeout(`https://api.jikan.moe/v4/anime/${idMal}`, {
      Accept: 'application/json',
    });
    const rawYt = jikan?.data?.trailer?.youtube_id || null;
    const embedUrl = typeof jikan?.data?.trailer?.embed_url === 'string' ? jikan.data.trailer.embed_url : '';
    const embedIdMatch = /\/embed\/([A-Za-z0-9_-]{5,32})/.exec(embedUrl);
    const ytId = rawYt || embedIdMatch?.[1] || null;
    if (ytId) {
      resolved = normalizeTrailer({ id: ytId, site: 'youtube', thumbnail: jikan?.data?.trailer?.images?.maximum_image_url || null });
    }
  }

  // Fallback 2: Kitsu text lookup by anime title
  if (!resolved && lookupTitle) {
    const kitsu = await fetchJsonWithTimeout(
      `https://kitsu.io/api/edge/anime?filter[text]=${encodeURIComponent(lookupTitle)}&page[limit]=3`,
      { Accept: 'application/vnd.api+json' }
    );
    const list = Array.isArray(kitsu?.data) ? kitsu.data : [];
    for (const item of list) {
      const ytId = item?.attributes?.youtubeVideoId;
      const normalized = normalizeTrailer({ id: ytId, site: 'youtube' });
      if (normalized) {
        resolved = normalized;
        break;
      }
    }
  }

  if (resolved) {
    const entry: CacheEntry<CatalogTrailer> = { data: resolved, fetchedAt: Date.now() };
    memoryCache.set(cacheKey, entry);
    writeDiskCache(cacheKey, entry);
    return resolved;
  }

  trailerNegativeMem.set(cacheKey, Date.now());
  return null;
}

const MAX_FRANCHISE_ANIME = 150;
const MAX_FRANCHISE_BFS_ROUNDS = 8;
const MAX_FRANCHISE_MANGA_BRIDGES = 25;
const TWO_HOP_FRONTIER_THRESHOLD = 25;
const TWO_HOP_CHUNK_SIZE = 20;
const FRANCHISE_INDEX_CACHE_NAME = 'franchise_index_v3';
const FRANCHISE_COMPONENT_CACHE_PREFIX = 'franchise_comp_v3_';
const FRANCHISE_ANIME_RELATIONS = new Set([
  'PREQUEL',
  'SEQUEL',
  'PARENT',
  'SIDE_STORY',
  'SPIN_OFF',
  'SUMMARY',
  'ALTERNATIVE',
]);

interface CachedFranchiseComponent {
  items: CatalogItem[];
  directEdges: Record<string, Record<string, string>>;
}

let franchiseMemberIndex: Map<number, string> | null = null;
const franchiseComponentInFlight = new Map<number, Promise<CachedFranchiseComponent | null>>();

function compareCatalogChronological(a: CatalogItem, b: CatalogItem): number {
  // Chronological by first-air date. AniList's relation graph has no
  // ordering of its own, so the release date (startDate, falling back to
  // seasonYear) is the practical proxy. Titles with no date at all sink
  // to the end, tie-broken by ID for stability.
  const yearA = a.startDate?.year ?? a.seasonYear ?? Number.MAX_SAFE_INTEGER;
  const yearB = b.startDate?.year ?? b.seasonYear ?? Number.MAX_SAFE_INTEGER;
  if (yearA !== yearB) return yearA - yearB;
  const monthA = a.startDate?.month ?? 0;
  const monthB = b.startDate?.month ?? 0;
  if (monthA !== monthB) return monthA - monthB;
  const dayA = a.startDate?.day ?? 0;
  const dayB = b.startDate?.day ?? 0;
  if (dayA !== dayB) return dayA - dayB;
  return a.anilistId - b.anilistId;
}

function loadFranchiseMemberIndex(): Map<number, string> {
  if (franchiseMemberIndex) return franchiseMemberIndex;
  const map = new Map<number, string>();
  const disk = readDiskCache(FRANCHISE_INDEX_CACHE_NAME);
  if (disk?.data && typeof disk.data === 'object' && !Array.isArray(disk.data)) {
    for (const [rawId, cacheName] of Object.entries(disk.data as Record<string, unknown>)) {
      const memberId = Number(rawId);
      if (Number.isInteger(memberId) && memberId > 0 && typeof cacheName === 'string' && cacheName.length > 0) {
        map.set(memberId, cacheName);
      }
    }
  }
  franchiseMemberIndex = map;
  return map;
}

async function saveFranchiseMemberIndex(memberIds: Iterable<number>, componentCacheName: string): Promise<void> {
  const index = loadFranchiseMemberIndex();
  let changed = false;
  for (const rawId of memberIds) {
    const memberId = Math.trunc(Number(rawId));
    if (!Number.isInteger(memberId) || memberId <= 0) continue;
    if (index.get(memberId) !== componentCacheName) {
      index.set(memberId, componentCacheName);
      changed = true;
    }
  }
  if (!changed) return;
  const serialized = Object.fromEntries(
    Array.from(index.entries(), ([memberId, name]) => [String(memberId), name]),
  );
  await writeDiskCacheAsync(FRANCHISE_INDEX_CACHE_NAME, { data: serialized, fetchedAt: Date.now() });
}

function isValidFranchiseComponent(data: unknown, cacheName: string, targetId: number): data is CachedFranchiseComponent {
  if (!data || typeof data !== 'object') return false;
  const candidate = data as Partial<CachedFranchiseComponent>;
  if (!Array.isArray(candidate.items) || !candidate.directEdges || typeof candidate.directEdges !== 'object') {
    return false;
  }
  if (candidate.items.length === 0) {
    return cacheName === `${FRANCHISE_COMPONENT_CACHE_PREFIX}${targetId}`;
  }
  return candidate.items.some((item) => item && item.anilistId === targetId);
}

function projectFranchiseForId(component: CachedFranchiseComponent, id: number): CatalogRelatedTitle[] {
  const direct = component.directEdges[String(id)] || {};
  return component.items
    .filter((item) => item.anilistId !== id)
    .map((item) => ({
      ...item,
      relationType: direct[String(item.anilistId)] || 'RELATED',
    }));
}

function seedDetailsMemoryCache(items: CatalogItem[], fetchedAt: number): void {
  for (const item of items) {
    if (!Number.isInteger(item.anilistId) || item.anilistId <= 0) continue;
    const detailsKey = `details_${item.anilistId}`;
    const existing = memoryCache.get(detailsKey);
    if (!existing || existing.fetchedAt < fetchedAt) {
      memoryCache.set(detailsKey, { data: item, fetchedAt });
    }
  }
}

async function saveFranchiseComponent(
  cacheName: string,
  component: CachedFranchiseComponent,
  memberIds: Iterable<number>,
  fetchedAt = Date.now(),
): Promise<void> {
  const entry: CacheEntry<CachedFranchiseComponent> = { data: component, fetchedAt };
  memoryCache.set(cacheName, entry);
  await Promise.all([
    writeDiskCacheAsync(cacheName, entry),
    saveFranchiseMemberIndex(memberIds, cacheName),
  ]);
}

function readCachedFranchiseComponent(
  cacheName: string,
  id: number,
): { component: CachedFranchiseComponent; fresh: boolean; fetchedAt: number } | null {
  for (const [isMemory, entry] of [
    [true, memoryCache.get(cacheName)],
    [false, readDiskCache(cacheName)],
  ] as const) {
    if (!entry || !isValidFranchiseComponent(entry.data, cacheName, id)) continue;
    const fresh = Date.now() - entry.fetchedAt < TTL_DETAILS_MS;
    if (fresh && !isMemory) memoryCache.set(cacheName, entry);
    return { component: entry.data, fresh, fetchedAt: entry.fetchedAt };
  }
  return null;
}

interface FranchiseCrawlResult {
  animeIds: Set<number>;
  directEdges: Record<string, Record<string, string>>;
  rootFormat: string | null;
  capped: boolean;
  incomplete: boolean;
  notFound: boolean;
}

async function crawlFranchiseGraph(id: number): Promise<FranchiseCrawlResult> {
  const root = await queryFranchise(id);
  if (!root) {
    return { animeIds: new Set([id]), directEdges: {}, rootFormat: null, capped: false, incomplete: false, notFound: true };
  }

  const rootFormat = typeof root.format === 'string' ? root.format : null;
  const allowMusic = String(rootFormat || '').toUpperCase() === 'MUSIC';
  const isExcludedFormat = (format?: string | null) => !allowMusic && String(format || '').toUpperCase() === 'MUSIC';

  const expanded = new Set<number>();
  const animeIds = new Set<number>([id]);
  const directEdges: Record<string, Record<string, string>> = {};
  const mangaQueued = new Set<number>();
  let capped = false;
  let incomplete = false;

  const trackAnimeId = (animeId: number): boolean => {
    if (animeIds.has(animeId)) return true;
    if (animeIds.size >= MAX_FRANCHISE_ANIME) {
      capped = true;
      return false;
    }
    animeIds.add(animeId);
    return true;
  };

  const ingestNode = (node: AniListFranchiseNode, fallbackId?: number, fallbackType?: string): number[] => {
    const nodeId = typeof node.id === 'number' && node.id > 0 ? node.id : fallbackId;
    if (!nodeId || node.isAdult === true) return [];
    const nodeType = node.type || fallbackType;
    if (nodeType !== 'ANIME' && nodeType !== 'MANGA') return [];
    if (nodeType === 'ANIME') {
      if (nodeId !== id && isExcludedFormat(node.format)) return [];
      if (!trackAnimeId(nodeId)) return [];
    }

    if (!Array.isArray(node.relations?.edges)) {
      return expanded.has(nodeId) ? [] : [nodeId];
    }
    if (expanded.has(nodeId)) return [];
    expanded.add(nodeId);

    const nextIds: number[] = [];
    if (nodeType === 'MANGA') {
      mangaQueued.add(nodeId);
      for (const edge of node.relations.edges) {
        const child = edge?.node;
        if (!child || typeof child.id !== 'number' || child.id <= 0 || child.isAdult === true) continue;
        if (child.type !== 'ANIME') continue;
        if (edge.relationType !== 'ADAPTATION' && edge.relationType !== 'SOURCE') continue;
        if (isExcludedFormat(child.format)) continue;
        if (!trackAnimeId(child.id)) continue;
        if (Array.isArray(child.relations?.edges)) nextIds.push(...ingestNode(child));
        else if (!expanded.has(child.id)) nextIds.push(child.id);
      }
      return nextIds;
    }

    const parentFormat = String(node.format || '').toUpperCase();
    const edgesByTarget = (directEdges[String(nodeId)] ??= {});
    for (const edge of node.relations.edges) {
      const child = edge?.node;
      if (!child || typeof child.id !== 'number' || child.id <= 0 || child.isAdult === true) continue;
      if (edge.relationType === 'CHARACTER') continue;

      if (child.type === 'ANIME') {
        const relType = String(edge.relationType || '').toUpperCase();
        if (!FRANCHISE_ANIME_RELATIONS.has(relType)) continue;
        if (isExcludedFormat(child.format)) continue;
        if (!trackAnimeId(child.id)) continue;
        if (child.id !== nodeId && !edgesByTarget[String(child.id)]) {
          edgesByTarget[String(child.id)] = edge.relationType || 'RELATED';
        }
        if (Array.isArray(child.relations?.edges)) nextIds.push(...ingestNode(child));
        else if (!expanded.has(child.id)) nextIds.push(child.id);
      } else if (child.type === 'MANGA' && (edge.relationType === 'ADAPTATION' || edge.relationType === 'SOURCE')) {
        const childFormat = String(child.format || '').toUpperCase();
        if (
          childFormat === 'ONE_SHOT' ||
          (childFormat === 'NOVEL' && parentFormat !== '' && parentFormat !== 'TV' && parentFormat !== 'TV_SHORT')
        ) {
          continue;
        }
        if (Array.isArray(child.relations?.edges)) nextIds.push(...ingestNode(child));
        else if (!expanded.has(child.id) && !mangaQueued.has(child.id) && mangaQueued.size < MAX_FRANCHISE_MANGA_BRIDGES) {
          mangaQueued.add(child.id);
          nextIds.push(child.id);
        }
      }
    }
    return nextIds;
  };

  const round1Next = ingestNode(root, id, 'ANIME');
  expanded.add(id);
  let frontier = [...new Set(round1Next)].filter((nid) => !expanded.has(nid));

  for (let round = 2; round <= MAX_FRANCHISE_BFS_ROUNDS && frontier.length > 0 && !capped; round++) {
    const useTwoHop = frontier.length <= TWO_HOP_FRONTIER_THRESHOLD;
    const chunkSize = useTwoHop ? TWO_HOP_CHUNK_SIZE : 50;
    const nextSet = new Set<number>();

    for (let offset = 0; offset < frontier.length; offset += chunkSize) {
      const chunk = frontier.slice(offset, offset + chunkSize);
      let nodes: AniListFranchiseNode[];
      try {
        nodes = await queryFranchiseGraphBatch(chunk, useTwoHop ? 2 : 1);
      } catch (err: any) {
        const msg = String(err?.message || err || '');
        if (useTwoHop && !msg.includes('429')) {
          try {
            nodes = await queryFranchiseGraphBatch(chunk, 1);
          } catch {
            incomplete = true;
            break;
          }
        } else {
          incomplete = true;
          break;
        }
      }

      for (const node of nodes) {
        for (const nid of ingestNode(node)) nextSet.add(nid);
      }
      for (const queriedId of chunk) expanded.add(queriedId);
      if (capped) break;
    }

    if (incomplete) break;
    frontier = [...nextSet].filter((nid) => !expanded.has(nid));
  }

  if (!incomplete && frontier.length > 0) capped = true;
  return { animeIds, directEdges, rootFormat, capped, incomplete, notFound: false };
}

/** Returns connected anime titles from AniList's bounded franchise graph. */
export async function getCatalogFranchise(anilistId: number): Promise<CatalogRelatedTitle[]> {
  const id = Math.trunc(Number(anilistId));
  if (!Number.isFinite(id) || id <= 0) return [];

  const mappedCacheName = loadFranchiseMemberIndex().get(id);
  const cached = mappedCacheName ? readCachedFranchiseComponent(mappedCacheName, id) : null;
  if (cached?.fresh) {
    seedDetailsMemoryCache(cached.component.items, cached.fetchedAt);
    return projectFranchiseForId(cached.component, id);
  }
  const staleComponent = cached?.component ?? null;

  const inFlightKey = `franchise_v3_${id}`;
  const pending = inFlightRequests.get(inFlightKey);
  if (pending) {
    return pending as Promise<CatalogRelatedTitle[]>;
  }

  let resolveSharedComponent!: (component: CachedFranchiseComponent | null) => void;
  const sharedComponentPromise = new Promise<CachedFranchiseComponent | null>((resolve) => {
    resolveSharedComponent = resolve;
  });
  franchiseComponentInFlight.set(id, sharedComponentPromise);

  const request = (async () => {
    let sharedResult: CachedFranchiseComponent | null = null;
    try {
      const crawl = await crawlFranchiseGraph(id);
      if (crawl.notFound) {
        await saveFranchiseComponent(`${FRANCHISE_COMPONENT_CACHE_PREFIX}${id}`, { items: [], directEdges: {} }, [id]);
        return [];
      }
      if (crawl.animeIds.size <= 1) {
        if (crawl.incomplete && staleComponent) return projectFranchiseForId(staleComponent, id);
        if (!crawl.incomplete) {
          await saveFranchiseComponent(`${FRANCHISE_COMPONENT_CACHE_PREFIX}${id}`, { items: [], directEdges: {} }, [id]);
        }
        return [];
      }

      const media = await queryFranchiseMedia([...crawl.animeIds]);
      const allowMusic = String(crawl.rootFormat || '').toUpperCase() === 'MUSIC';
      const uniqueItems = new Map<number, CatalogItem>();
      for (const rawItem of media) {
        const normalized = normalizeMedia(rawItem);
        if (!normalized.anilistId || normalized.isAdult || uniqueItems.has(normalized.anilistId)) continue;
        if (!allowMusic && normalized.anilistId !== id && String(normalized.format || '').toUpperCase() === 'MUSIC') {
          continue;
        }
        uniqueItems.set(normalized.anilistId, normalized);
      }
      const items = [...uniqueItems.values()].sort(compareCatalogChronological);
      const component: CachedFranchiseComponent = { items, directEdges: crawl.directEdges };

      if (crawl.incomplete) {
        if (staleComponent && staleComponent.items.length >= items.length) {
          return projectFranchiseForId(staleComponent, id);
        }
        return projectFranchiseForId(component, id);
      }

      const now = Date.now();
      if (items.length === 0) {
        await saveFranchiseComponent(`${FRANCHISE_COMPONENT_CACHE_PREFIX}${id}`, { items: [], directEdges: {} }, [id], now);
        return [];
      }

      if (crawl.capped) {
        const memberIds = items.some((item) => item.anilistId === id) ? [id] : [];
        await saveFranchiseComponent(`${FRANCHISE_COMPONENT_CACHE_PREFIX}partial_${id}`, component, memberIds, now);
      } else {
        const canonicalId = Math.min(id, ...items.map((item) => item.anilistId));
        await saveFranchiseComponent(
          `${FRANCHISE_COMPONENT_CACHE_PREFIX}${canonicalId}`,
          component,
          items.map((item) => item.anilistId),
          now,
        );
        sharedResult = component;
      }

      seedDetailsMemoryCache(items, now);
      return projectFranchiseForId(component, id);
    } catch (err: any) {
      console.error(`Catalog refresh failed for franchise_${id}, serving stale data if available:`, err?.message || err);
      return staleComponent ? projectFranchiseForId(staleComponent, id) : [];
    } finally {
      resolveSharedComponent(sharedResult);
      if (franchiseComponentInFlight.get(id) === sharedComponentPromise) {
        franchiseComponentInFlight.delete(id);
      }
      inFlightRequests.delete(inFlightKey);
    }
  })();

  inFlightRequests.set(inFlightKey, request);
  return request;
}

// --- Franchise season chain --------------------------------------------------

export interface FranchiseSeasonEntry {
  season: number;
  anilistId: number;
  titles: string[];
}

export interface FranchiseSeasonInfo {
  /** The requested entry's season number inside its PREQUEL/SEQUEL chain
   *  (AniList's relation graph is the source of truth — titles like K-On!,
   *  K-On!! carry no parseable season marker). null when the chain cannot be
   *  established (network failure, unknown id). */
  ownSeason: number | null;
  /** Every season entry of the chain with its titles, ascending by season. */
  chain: FranchiseSeasonEntry[];
}

/** Franchise structure is immutable for an existing entry, but sequels get
 *  annexed over time — a month is a safe refresh window. */
const TTL_FRANCHISE_SEASON_MS = 30 * 24 * 60 * 60 * 1000;
/** Bounded walks: one AniList query per hop, results cached on disk. */
const MAX_FRANCHISE_CHAIN_HOPS = 12;

/** Per-process relations cache so a single walk never re-queries a node. */
const franchiseRelationsCache = new Map<number, { relationType: string; nodeId: number }[]>();

async function franchiseAnimeRelations(id: number): Promise<{ relationType: string; nodeId: number }[]> {
  const cached = franchiseRelationsCache.get(id);
  if (cached) return cached;
  const root = await queryFranchise(id);
  const edges = (root?.relations?.edges || [])
    .filter((edge) => edge.node?.type === 'ANIME' && ['TV', 'TV_SHORT'].includes(String(edge.node?.format || '').toUpperCase()) && typeof edge.node?.id === 'number' && edge.relationType)
    .map((edge) => ({ relationType: String(edge.relationType), nodeId: Number(edge.node!.id) }));
  franchiseRelationsCache.set(id, edges);
  return edges;
}

/** Follows one relation type from `startId` (PREQUEL walks to earlier
 *  seasons, SEQUEL to later ones), returning the visited ids in walk order.
 *  AniList cannot express recursive graphs, so each hop is its own query —
 *  bounded and cached by the relations map above. */
async function walkFranchiseRelation(startId: number, relationType: string): Promise<number[] | null> {
  const visited: number[] = [];
  const seen = new Set<number>([startId]);
  let current = startId;
  for (let hop = 0; hop < MAX_FRANCHISE_CHAIN_HOPS; hop += 1) {
    let next: number | null = null;
    try {
      const edges = await franchiseAnimeRelations(current);
      next = edges.find((edge) => edge.relationType === relationType && !seen.has(edge.nodeId))?.nodeId ?? null;
    } catch {
      return null;
    }
    if (next == null) break;
    visited.push(next);
    seen.add(next);
    current = next;
  }
  return visited;
}

/**
 * Resolves the requested entry's position in its PREQUEL/SEQUEL season chain
 * plus the titles of every chain member. Powers season-aware torrent search:
 * without it a season is only detectable from title markers ("Season 2",
 * "S2", "II"), which titles like K-On!! never carry.
 *
 * For OVA/special entries the chain is the PARENT TV season's chain: the OVA
 * has no season number of its own, but trackers publish it inside its
 * parent's bundles ("K-ON!! 1-26+OVA Complete" = season 2's OVA), and the
 * season-title mismatch filter needs the chain to reject the WRONG parent
 * season's bundle ("K-ON! 1-13+OVA" while searching season 2's OVA).
 */
function deriveFranchiseSeasonInfoFromComponent(
  component: CachedFranchiseComponent,
  id: number,
): FranchiseSeasonInfo | null {
  const itemById = new Map<number, CatalogItem>(component.items.map((item) => [item.anilistId, item]));
  const entry = itemById.get(id);
  if (!entry) return null;

  const isTvFormat = (format?: string | null) => ['TV', 'TV_SHORT'].includes(String(format || '').toUpperCase());
  const empty: FranchiseSeasonInfo = { ownSeason: null, chain: [] };

  let rootId = id;
  const entryFormat = String(entry.format || '').toUpperCase();
  if (!isTvFormat(entryFormat)) {
    if (!['OVA', 'SPECIAL'].includes(entryFormat)) return empty;
    const edges = component.directEdges[String(rootId)];
    if (!edges) return null;
    const parentMatch = Object.entries(edges).find(([targetIdStr, rel]) => {
      if (rel !== 'PARENT') return false;
      const target = itemById.get(Number(targetIdStr));
      return Boolean(target && isTvFormat(target.format));
    });
    if (!parentMatch) return empty;
    rootId = Number(parentMatch[0]);
  }

  const walk = (relationType: 'PREQUEL' | 'SEQUEL'): number[] | null => {
    const visited: number[] = [];
    const seen = new Set<number>([rootId]);
    let current = rootId;
    for (let hop = 0; hop < MAX_FRANCHISE_CHAIN_HOPS; hop += 1) {
      const edges = component.directEdges[String(current)];
      if (!edges) return null;
      let next: number | null = null;
      for (const [targetIdStr, rel] of Object.entries(edges)) {
        if (rel !== relationType) continue;
        const targetId = Number(targetIdStr);
        if (seen.has(targetId)) continue;
        const targetItem = itemById.get(targetId);
        if (targetItem && isTvFormat(targetItem.format)) {
          next = targetId;
          break;
        }
      }
      if (next == null) break;
      visited.push(next);
      seen.add(next);
      current = next;
    }
    return visited;
  };

  const prequelIds = walk('PREQUEL');
  if (prequelIds == null) return null;
  const sequelIds = walk('SEQUEL');
  if (sequelIds == null) return null;

  const earlier = prequelIds.slice().reverse();
  const ownSeason = earlier.length + 1;
  const collectTitles = (item: CatalogItem): string[] =>
    Array.from(
      new Set(
        [item.title?.romaji, item.title?.english, item.title?.native, ...(item.synonyms || [])]
          .filter((value): value is string => typeof value === 'string' && !!value.trim()),
      ),
    );
  const chain: FranchiseSeasonEntry[] = [
    ...earlier.map((chainId, index) => ({
      season: index + 1,
      anilistId: chainId,
      titles: itemById.get(chainId) ? collectTitles(itemById.get(chainId)!) : [],
    })),
    {
      season: ownSeason,
      anilistId: rootId,
      titles: itemById.get(rootId) ? collectTitles(itemById.get(rootId)!) : [],
    },
    ...sequelIds.map((chainId, index) => ({
      season: ownSeason + 1 + index,
      anilistId: chainId,
      titles: itemById.get(chainId) ? collectTitles(itemById.get(chainId)!) : [],
    })),
  ];
  return { ownSeason, chain };
}

export async function getCatalogFranchiseSeasons(anilistId: number): Promise<FranchiseSeasonInfo> {
  const id = Math.trunc(Number(anilistId));
  const empty: FranchiseSeasonInfo = { ownSeason: null, chain: [] };
  if (!Number.isFinite(id) || id <= 0) return empty;
  return cachedServiceCall(`franchise_season_v4_${id}`, TTL_FRANCHISE_SEASON_MS, async () => {
    const mappedCacheName = loadFranchiseMemberIndex().get(id);
    if (mappedCacheName && !mappedCacheName.startsWith(`${FRANCHISE_COMPONENT_CACHE_PREFIX}partial_`)) {
      const cached = readCachedFranchiseComponent(mappedCacheName, id);
      if (cached?.fresh) {
        const derived = deriveFranchiseSeasonInfoFromComponent(cached.component, id);
        if (derived) return derived;
      }
    }
    const pendingComponent = franchiseComponentInFlight.get(id);
    if (pendingComponent) {
      const component = await pendingComponent;
      if (component) {
        const derived = deriveFranchiseSeasonInfoFromComponent(component, id);
        if (derived) return derived;
      }
    }
    // Season numbering is for the TV broadcast chain. OVAs and specials do
    // not consume a season number — they belong to their PARENT TV season.
    // Movies stand on their own and must never inherit a parent TV season
    // (which would mislabel a compilation/film as e.g. "Season 2").
    let rootId = id;
    const root = await queryFranchise(rootId);
    const rootFormat = String(root?.format || '').toUpperCase();
    if (!['TV', 'TV_SHORT'].includes(rootFormat)) {
      if (!['OVA', 'SPECIAL'].includes(rootFormat)) return empty;
      const parentEdges = await franchiseAnimeRelations(rootId);
      const parentId = parentEdges.find((edge) => edge.relationType === 'PARENT')?.nodeId ?? null;
      if (parentId == null) return empty;
      const parentRoot = await queryFranchise(parentId);
      if (!['TV', 'TV_SHORT'].includes(String(parentRoot?.format || '').toUpperCase())) return empty;
      rootId = parentId;
    }
    const prequelIds = await walkFranchiseRelation(rootId, 'PREQUEL');
    if (prequelIds == null) return empty;
    // prequelIds[0] is the direct prequel (ownSeason - 1), prequelIds[1] one
    // season earlier, ... — reverse into ascending season order.
    const earlier = prequelIds.slice().reverse();
    const ownSeason = earlier.length + 1;
    const sequelIds = await walkFranchiseRelation(rootId, 'SEQUEL');
    if (sequelIds == null) return empty;
    const chainIds = [...earlier, rootId, ...sequelIds];
    const media = await queryFranchiseMedia(chainIds);
    const titlesById = new Map<number, string[]>();
    for (const item of media) {
      const titles = [item.title?.romaji, item.title?.english, item.title?.native, ...(item.synonyms || [])]
        .filter((value): value is string => typeof value === 'string' && !!value.trim());
      titlesById.set(item.id, Array.from(new Set(titles)));
    }
    const chain: FranchiseSeasonEntry[] = [
      ...earlier.map((chainId, index) => ({ season: index + 1, anilistId: chainId, titles: titlesById.get(chainId) || [] })),
      { season: ownSeason, anilistId: rootId, titles: titlesById.get(rootId) || [] },
      ...sequelIds.map((chainId, index) => ({ season: ownSeason + 1 + index, anilistId: chainId, titles: titlesById.get(chainId) || [] })),
    ];
    return { ownSeason, chain } satisfies FranchiseSeasonInfo;
  }, { emptyValue: empty });
}
