/**
 * Fetches full remote episode lists (titles, thumbnails, air dates, runtimes)
 * from the ani.zip mappings API (AniDB/TVDB episode data cross-mapped to
 * AniList IDs).
 *
 * Observed live response shape (verified 2026-11 against api.ani.zip for
 * anilist_id=154587 and 21) — the payload is FLAT, not wrapped in `data`:
 *   {
 *     titles: { en, ja, x-jat, ... },
 *     episodes: { "1": { number|episodeNumber, episode: "1", title: { en, x-jat, ja, ... } | string,
 *                        airdate, airDate, airDateUtc, runtime, length, image, ... }, ... },
 *     episodeCount, specialCount, images: [...], mappings: { mal_id, anidb_id, ... }
 *   }
 * Episode `title` may be a locale map (current TVDB-backed data) or a plain
 * string (older entries), so both shapes are normalized. Results are cached in
 * memory and on disk for 7 days (anizip_<id>.json in the metadata cache dir),
 * with stale-cache fallback and in-flight dedup; this module never throws.
 */
import fs from 'fs';
import path from 'path';
import { storage } from './storage.ts';
import { runAniListQuery } from './anilist.ts';
import { getFribbIndex, lookupFribbIds } from './fribb.ts';
import { resolveSlotRow, findLateNumberedExtras } from './episodeSlots.ts';
import { fetchTvMazeEpisodes } from './tvmaze.ts';

const ANI_ZIP_CACHE_NORMALIZER_VERSION = 8;

export interface RemoteEpisodeInfo {
  number: number;
  title: string | null;
  synopsis?: string | null;
  thumbnailUrl: string | null;
  airDate: string | null;
  runtime: number | null;
}

function cleanEpisodeSynopsis(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s*\(Source:[^)]+\)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || null;
}

/** Episode list plus the airing context the detail page renders it against. */
export interface RemoteEpisodesResult {
  episodes: RemoteEpisodeInfo[];
  /** Episodes that have actually aired: 0 before the premiere, nextAiring-1
   *  while airing, null when finished or unknown. */
  airedThrough: number | null;
  /** Next scheduled airing (ms epoch) or null. */
  nextAiringAt: number | null;
  /** Preferred series backdrop (Metahub 16:9 background or TVDB Fanart)
   *  and optional fallback backdrop URL. */
  bannerUrl: string | null;
  fallbackBannerUrl: string | null;
  /** Per-season banner sources (Kitsu, TVDB official season background, AniList). */
  kitsuBannerUrl: string | null;
  tvdbSeasonBannerUrl: string | null;
  aniListBannerUrl: string | null;
  posterUrl: string | null;
  /** Preferred transparent title logo (Metahub clearlogo) and optional TVDB clearlogo fallback. */
  logoUrl: string | null;
  fallbackLogoUrl: string | null;
}

const ANIZIP_ENDPOINT = 'https://api.ani.zip/mappings';
const REQUEST_TIMEOUT_MS = 8000;
// ani.zip answers slowly under flap (observed live 8 s aborts mid-listing) —
// give its requests their own, more patient budget.
const ANIZIP_TIMEOUT_MS = 15000;
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// Ongoing series gain episodes weekly; a cached episode list must not outlive
// the next airing event (plus grace) or new episodes stay hidden until TTL.
const AIRING_GRACE_MS = 10 * 60 * 1000;
// Incomplete snapshots (missing titles/previews, junk shorts, empty mappings)
// are served only briefly — ani.zip data propagates gradually and a later
// response is often richer, so a partial cache must not outlive this window.
const INCOMPLETE_SNAPSHOT_TTL_MS = 6 * 60 * 60 * 1000;
// If an incomplete cache has already had time to settle, revalidate it once
// in the background. Some mappings (including DanMachi cour listings) gain
// titles/stills after the initial AniZip snapshot, and serving that partial
// snapshot forever made the episode grid look permanently empty.
const INCOMPLETE_REVALIDATE_AFTER_MS = 2 * 60 * 1000;

// Streaming-platform listings (AniList streamingEpisodes mirrors Crunchyroll)
// interleave official shorts/specials — e.g. AoT's "Chimi Chara Theater" rows —
// into the main episode numbering. ani.zip/AniDB is curated and never does
// this, so these patterns only gate rows SOURCED from platform listings.
const JUNK_TITLE_RE = /chimi\s*chara|chibi\s*(?:chara|theater)|picture\s*drama|music\s*video/i;

interface MemoryEpisodes {
  episodes: RemoteEpisodeInfo[];
  specialEpisodes?: RemoteEpisodeInfo[];
  fetchedAt: number;
  /** Next scheduled airing (ms epoch) for ongoing titles; null otherwise. */
  nextAiringAt: number | null;
}

const memoryCache = new Map<number, MemoryEpisodes>();
const kitsuIdMemoryCache = new Map<number, string | null>();
const aniZipEpisodeCountCache = new Map<number, number | null>();
const inFlightRequests = new Map<number, Promise<RemoteEpisodeInfo[]>>();

/**
 * Whether a cached episode list is still fresh. Static lists live the full
 * TTL; lists for ongoing titles expire once their next scheduled episode has
 * aired so the following refresh picks it up.
 */
function cacheEntryFresh(entry: { fetchedAt: number; nextAiringAt: number | null }, now = Date.now()): boolean {
  if (now - entry.fetchedAt >= CACHE_TTL_MS) return false;
  if (entry.nextAiringAt != null && now >= entry.nextAiringAt + AIRING_GRACE_MS) return false;
  return true;
}

function englishTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const title = value.trim();
  if (!title || /[\u3040-\u30ff\u3400-\u9fff]/u.test(title)) return null;
  return title;
}

/**
 * Picks a display title out of an ani.zip episode entry, which may expose the
 * title as a plain string or as a locale map ({ en, x-jat, ja, ... }).
 */
function pickEpisodeTitle(ep: any): string | null {
  const t = ep?.title;
  if (typeof t === 'string') {
    const title = englishTitle(t);
    if (title) return title;
  }
  if (t && typeof t === 'object') {
    const entries = Object.entries(t);
    const localeRank = (locale: string) => {
      const normalized = locale.toLowerCase().replace(/_/g, '-');
      if (normalized === 'en' || normalized.startsWith('en-')) return 0;
      if (['x-jat', 'ja-ro', 'romaji', 'romanized', 'title-romaji'].includes(normalized)) return 1;
      return 2;
    };
    for (const [locale, value] of entries.sort(([a], [b]) => localeRank(a) - localeRank(b))) {
      if (localeRank(locale) > 1) continue;
      const title = englishTitle(value);
      if (title) return title;
    }
  }
  return englishTitle(ep?.titleEn ?? ep?.title_en ?? ep?.titleRomaji ?? ep?.title_romaji);
}

/**
 * Normalizes a raw ani.zip mappings payload into a RemoteEpisodeInfo[] sorted
 * by episode number. Accepts both the flat live payload and the documented
 * `{ data: { episodes } }` wrapper, plus array-shaped episode lists.
 */
function unpackAniZipEntries(payload: any): [string, any][] {
  if (!payload || typeof payload !== 'object') return [];
  const data = payload.data && typeof payload.data === 'object' && payload.data.episodes ? payload.data : payload;
  const rawEpisodes = data.episodes;
  if (!rawEpisodes || typeof rawEpisodes !== 'object') return [];
  return Array.isArray(rawEpisodes)
    ? rawEpisodes.map((ep, i) => [String(i + 1), ep])
    : Object.entries(rawEpisodes);
}

function hasRegularAniZipSeason(entries: [string, any][]): boolean {
  return entries.some(([, ep]) => {
    const season = ep?.seasonNumber;
    return season !== null && season !== undefined && season !== '' && Number.isFinite(Number(season)) && Number(season) > 0;
  });
}

function isAniZipSpecialEntry(key: string, ep: any, hasRegularSeason: boolean): boolean {
  const trimmedKey = String(key || '').trim();
  if (/^S\d+$/i.test(trimmedKey) || trimmedKey === '0') return true;
  const epStr = ep?.episode != null ? String(ep.episode).trim() : '';
  if (/^S\d+$/i.test(epStr) || epStr === '0') return true;
  if (hasRegularSeason) {
    const rawSeason = ep?.seasonNumber;
    if (rawSeason !== null && rawSeason !== undefined && rawSeason !== '' && Number(rawSeason) === 0) {
      return true;
    }
  }
  return false;
}

function buildAniZipEpisodeRecord(number: number, ep: any): RemoteEpisodeInfo {
  const runtimeRaw = ep.runtime ?? ep.length;
  const runtime = Number(runtimeRaw);
  const synopsis = cleanEpisodeSynopsis(ep.overview ?? ep.summary ?? ep.description ?? ep.synopsis);

  return {
    number,
    title: pickEpisodeTitle(ep),
    ...(synopsis ? { synopsis } : {}),
    thumbnailUrl: typeof ep.image === 'string' && ep.image ? ep.image : null,
    // Prefer the precise UTC timestamp: a date-only airDate parses as UTC
    // midnight and skews relative "aired X ago" labels by up to a day.
    airDate: ep.airDateUtc ?? ep.airDate ?? ep.airdate ?? null,
    runtime: Number.isFinite(runtime) && runtime > 0 ? runtime : null,
  };
}

export function normalizeAniZipEpisodes(payload: any): RemoteEpisodeInfo[] {
  const source = unpackAniZipEntries(payload);
  if (source.length === 0) return [];
  const hasRegularSeason = hasRegularAniZipSeason(source);

  const byNumber = new Map<number, RemoteEpisodeInfo>();
  for (const [key, ep] of source) {
    if (!ep || typeof ep !== 'object') continue;
    // AniDB/ani.zip attaches specials under keys like "S1".."S12" with
    // seasonNumber: 0 and numeric `episodeNumber: 1..12`. Skip specials here so
    // they never overwrite regular episodes 1..N when `ep.episode` is "S1".
    if (isAniZipSpecialEntry(key, ep, hasRegularSeason)) continue;
    // `episodeNumber` can be the absolute season number (12–22 for a cour
    // split into a separate AniList entry). Prefer the entry's own number or
    // map key so each part remains numbered 1..N in the UI.
    const number = [ep.number, ep.episode, key, ep.episodeNumber]
      .map((candidate) => Number(candidate))
      .find((candidate) => Number.isInteger(candidate) && candidate > 0);
    if (number == null) continue;

    byNumber.set(number, buildAniZipEpisodeRecord(number, ep));
  }

  return Array.from(byNumber.values()).sort((a, b) => a.number - b.number);
}

/**
 * Extracts AniDB special entries (`S1..Sk`, `seasonNumber === 0`) attached to a
 * parent entry so spin-offs and bundled omake shorts lacking their own mapping
 * can still resolve episode titles, thumbnails, and air dates.
 */
export function normalizeAniZipSpecialEpisodes(payload: any): RemoteEpisodeInfo[] {
  const source = unpackAniZipEntries(payload);
  if (source.length === 0) return [];
  const hasRegularSeason = hasRegularAniZipSeason(source);

  const stripS = (value: unknown): string => {
    const raw = String(value ?? '').trim();
    return /^S\d+$/i.test(raw) ? raw.slice(1) : raw;
  };

  const byNumber = new Map<number, RemoteEpisodeInfo>();
  for (const [key, ep] of source) {
    if (!ep || typeof ep !== 'object') continue;
    if (!isAniZipSpecialEntry(key, ep, hasRegularSeason)) continue;
    const number = [ep.number, stripS(ep.episode), stripS(key), ep.episodeNumber]
      .map((candidate) => Number(candidate))
      .find((candidate) => Number.isInteger(candidate) && candidate > 0);
    if (number == null) continue;

    byNumber.set(number, buildAniZipEpisodeRecord(number, ep));
  }

  return Array.from(byNumber.values()).sort((a, b) => a.number - b.number);
}

/**
 * Reads the disk cache for an anilist ID. Returns { episodes, fetchedAt } or
 * null; never throws.
 */
function readDiskCache(anilistId: number): { episodes: RemoteEpisodeInfo[]; specialEpisodes: RemoteEpisodeInfo[]; fetchedAt: number; kitsuId?: string | null; tvdbId?: string | null; tvdbSeason?: number | null; episodeCount?: number | null; normalizerVersion: number; nextAiringAt: number | null } | null {
  try {
    const cacheFile = path.join(storage.getMetadataCacheDir(), `anizip_${anilistId}.json`);
    if (!fs.existsSync(cacheFile)) return null;
    const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf-8'));
    if (!parsed || !Array.isArray(parsed.episodes) || typeof parsed.fetchedAt !== 'number') return null;
    const episodes = parsed.episodes.map((episode: RemoteEpisodeInfo) => ({
      ...episode,
      title: englishTitle(episode.title),
    }));
    const specialEpisodes = Array.isArray(parsed.specialEpisodes)
      ? parsed.specialEpisodes.map((episode: RemoteEpisodeInfo) => ({
          ...episode,
          title: englishTitle(episode.title),
        }))
      : [];
    const kitsuId = typeof parsed.kitsuId === 'string' || typeof parsed.kitsuId === 'number'
      ? String(parsed.kitsuId)
      : null;
    const tvdbId = extractTvdbId(parsed.tvdbId);
    const parsedTvdbSeason = Number(parsed.tvdbSeason);
    const tvdbSeason = Number.isInteger(parsedTvdbSeason) && parsedTvdbSeason > 0 ? parsedTvdbSeason : null;
    const episodeCount = Number.isInteger(parsed.episodeCount) && parsed.episodeCount > 0 ? parsed.episodeCount : null;
    const nextAiringAt = typeof parsed.nextAiringAt === 'number' && parsed.nextAiringAt > 0 ? parsed.nextAiringAt : null;
    const bannerUrl = typeof parsed.bannerUrl === 'string' && parsed.bannerUrl && !isLowResTvdbGraphicalBanner(parsed.bannerUrl)
      ? parsed.bannerUrl
      : null;
    const posterUrl = typeof parsed.posterUrl === 'string' && parsed.posterUrl ? parsed.posterUrl : null;
    const clearLogoUrl = isValidClearLogoUrl(parsed.clearLogoUrl) ? parsed.clearLogoUrl : null;
    const imdbId = normalizeImdbId(parsed.imdbId);
    if (bannerUrl || posterUrl || clearLogoUrl || imdbId || tvdbId || tvdbSeason) {
      artworkMemoryCache.set(
        anilistId,
        mergeArtwork({ bannerUrl, posterUrl, clearLogoUrl, imdbId, tvdbId, tvdbSeason }, artworkMemoryCache.get(anilistId)),
      );
    }
    if (episodeCount) aniZipEpisodeCountCache.set(anilistId, episodeCount);
    return { episodes, specialEpisodes, fetchedAt: parsed.fetchedAt, kitsuId, tvdbId, tvdbSeason, episodeCount, normalizerVersion: Number.isInteger(parsed.normalizerVersion) ? parsed.normalizerVersion : 0, nextAiringAt };
  } catch {
    return null;
  }
}

/** Series artwork from the ani.zip payload's TVDB `images` & `mappings` metadata. */
interface AniZipArtwork {
  bannerUrl: string | null;
  posterUrl: string | null;
  clearLogoUrl: string | null;
  imdbId: string | null;
  tvdbId: string | null;
  tvdbSeason: number | null;
}

function extractTvdbId(raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const trimmed = String(raw).trim();
  return /^\d+$/.test(trimmed) && Number(trimmed) > 0 ? trimmed : null;
}

/** Extracts the dominant official TVDB season number across regular numeric episode rows. */
export function extractTvdbSeasonNumber(payload: any): number | null {
  if (!payload || typeof payload !== 'object') return null;
  const data = payload.data && typeof payload.data === 'object' && payload.data.episodes ? payload.data : payload;
  const rawEpisodes = data.episodes;
  if (!rawEpisodes || typeof rawEpisodes !== 'object') return null;
  const entries: [string, any][] = Array.isArray(rawEpisodes)
    ? rawEpisodes.map((ep, i) => [String(i + 1), ep])
    : Object.entries(rawEpisodes);
  const counts = new Map<number, number>();
  for (const [key, ep] of entries) {
    if (!/^\d+$/.test(key) || Number(key) <= 0) continue;
    const sNum = Number(ep?.seasonNumber);
    if (Number.isInteger(sNum) && sNum > 0) {
      counts.set(sNum, (counts.get(sNum) ?? 0) + 1);
    }
  }
  let bestSeason: number | null = null;
  let bestCount = 0;
  for (const [season, count] of counts) {
    if (count > bestCount) {
      bestCount = count;
      bestSeason = season;
    }
  }
  return bestSeason;
}

/** Extracts season-scoped full-resolution artwork URLs from a TVDB official season HTML page. */
export function parseTvdbSeasonBackgrounds(html: string): string[] {
  if (typeof html !== 'string' || !html) return [];
  const urls: string[] = [];
  const anchorRe = /<a[^>]+href=["'](https:\/\/artworks\.thetvdb\.com\/banners\/[^"'\s>]*\/seasons?\/\d+\/backgrounds\/[^"'\s>]+)["'][^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = anchorRe.exec(html)) !== null) {
    const url = match[1];
    if (!/_t\.[a-z0-9]+(?:$|\?)/i.test(url)) urls.push(url);
  }
  if (urls.length > 0) return Array.from(new Set(urls));
  const fallback = html.match(/https:\/\/artworks\.thetvdb\.com\/banners\/[^"'\s>]*\/seasons?\/\d+\/backgrounds\/[^"'\s>]+/gi) || [];
  return Array.from(new Set(fallback.filter((url) => !/_t\.[a-z0-9]+(?:$|\?)/i.test(url))));
}

const artworkMemoryCache = new Map<number, AniZipArtwork>();
const LOW_RES_TVDB_BANNER_RE = /\/banners\/(?:graphical\/|(?:v4\/)?series\/\d+\/banners\/)/i;
const TVDB_ICON_PATH_RE = /\/icons\//i;
const CLEARLOGO_EXT_RE = /\.(?:png|webp)(?:$|\?)/i;

function isLowResTvdbGraphicalBanner(url: unknown): boolean {
  return typeof url === 'string' && LOW_RES_TVDB_BANNER_RE.test(url);
}

function isValidClearLogoUrl(url: unknown): url is string {
  return (
    typeof url === 'string' &&
    url.length > 0 &&
    !TVDB_ICON_PATH_RE.test(url) &&
    (CLEARLOGO_EXT_RE.test(url) || /\/clearlogos?\//i.test(url))
  );
}

function normalizeImdbId(raw: unknown): string | null {
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  return /^tt\d+$/i.test(trimmed) ? trimmed.toLowerCase() : null;
}

function metahubLogoUrl(imdbId: string | null | undefined): string | null {
  return imdbId && /^tt\d+$/i.test(imdbId)
    ? `https://images.metahub.space/logo/medium/${imdbId.toLowerCase()}/img`
    : null;
}

function metahubBannerUrl(imdbId: string | null | undefined): string | null {
  return imdbId && /^tt\d+$/i.test(imdbId)
    ? `https://images.metahub.space/background/large/${imdbId.toLowerCase()}/img`
    : null;
}

function normalizeArtwork(images: any, mappings?: any, tvdbSeason: number | null = null): AniZipArtwork {
  const list = Array.isArray(images) ? images : [];
  const pick = (coverTypes: string[], filter?: (url: string) => boolean): string | null => {
    for (const coverType of coverTypes) {
      const hit = list.find(
        (image: any) =>
          image?.coverType === coverType
          && typeof image?.url === 'string'
          && image.url
          && (!filter || filter(image.url)),
      );
      if (hit) return hit.url as string;
    }
    return null;
  };
  // Strictly use true 16:9 Fanart/Background artwork; exclude low-res 758x140 Banner strips.
  return {
    bannerUrl: pick(['Fanart', 'Background'], (url) => !isLowResTvdbGraphicalBanner(url)),
    posterUrl: pick(['Poster']),
    clearLogoUrl: pick(['Clearlogo', 'ClearLogo'], (url) => isValidClearLogoUrl(url)),
    imdbId: normalizeImdbId(mappings?.imdb_id),
    tvdbId: extractTvdbId(mappings?.thetvdb_id),
    tvdbSeason,
  };
}

/** Artwork is monotonic: an empty or wrong-show payload must not erase a
 *  banner that an earlier snapshot already delivered. */
function mergeArtwork(next: AniZipArtwork, prev: AniZipArtwork | undefined | null): AniZipArtwork {
  return {
    bannerUrl: next.bannerUrl ?? prev?.bannerUrl ?? null,
    posterUrl: next.posterUrl ?? prev?.posterUrl ?? null,
    clearLogoUrl: next.clearLogoUrl ?? prev?.clearLogoUrl ?? null,
    imdbId: next.imdbId ?? prev?.imdbId ?? null,
    tvdbId: next.tvdbId ?? prev?.tvdbId ?? null,
    tvdbSeason: next.tvdbSeason ?? prev?.tvdbSeason ?? null,
  };
}

function snapshotComplete(episodes: RemoteEpisodeInfo[]): boolean {
  return episodes.length > 0
    && episodes.every((episode) => !!episode.title && !!episode.thumbnailUrl)
    && !episodes.some((episode) => JUNK_TITLE_RE.test(episode.title || ''));
}

function snapshotServeable(episodes: RemoteEpisodeInfo[], fetchedAt: number, now = Date.now()): boolean {
  return snapshotComplete(episodes) || now - fetchedAt < INCOMPLETE_SNAPSHOT_TTL_MS;
}

/**
 * ani.zip occasionally interleaves 2-5 minute specials (chibi shorts, PVs)
 * into a season's main numbering (observed live: K-On! S1 — six ~3-minute
 * shorts with their own monthly air dates occupied slots 2-7 of a 13-episode
 * season, pushing the real episodes off their slots while keeping correct
 * titles elsewhere). A runtime far below the season's typical length
 * identifies those rows regardless of title wording — the freed slots are
 * refilled from the clean Kitsu/AniList streaming sources in the pipeline
 * merge. Shorts-only shows are unaffected: the median itself is small, so
 * nothing qualifies as "far below typical".
 */
export function dropInterleavedShortRows(rows: RemoteEpisodeInfo[]): { kept: RemoteEpisodeInfo[]; dropped: number } {
  const runtimes = rows
    .map((episode) => episode.runtime)
    .filter((runtime): runtime is number => typeof runtime === 'number' && runtime > 0)
    .sort((a, b) => a - b);
  // Median of the season. Only long-form seasons (>= 12 min typical) can have
  // interleaved shorts; below that the series itself is shorts-shaped.
  const typicalRuntime = runtimes.length >= 3 ? runtimes[Math.floor(runtimes.length / 2)] : null;
  const isShort = (episode: RemoteEpisodeInfo) => {
    if (typicalRuntime != null && typicalRuntime >= 12 && episode.runtime != null && episode.runtime < typicalRuntime / 2) return true
    // AniDB/TVDB sometimes attaches anthology shorts to the numbered TV
    // crosswalk without a runtime. K-On!!'s Ura-On!! sketches are one example:
    // their distinctive titles were incorrectly shown as regular episodes 11
    // and 16. Keep this title fallback narrow; ordinary long episode titles
    // may also contain slashes.
    return isAnthologyShortTitle(episode.title)
  }
  const kept = rows.filter((episode) => !isShort(episode));
  return { kept, dropped: rows.length - kept.length };
}

function isAnthologyShortTitle(title: string | null | undefined): boolean {
  if (typeof title !== 'string') return false
  const normalized = title.toLowerCase().replace(/[’‘]/g, "'")
  if (/yui[- ]?chanman|sweet bean paste|pain no more|light music club rap|keionbu rap/.test(normalized)) return true
  return /^childhood memories:/.test(normalized) && title.split(/\s*[\/／]\s*/).length >= 3
}

/** Marks how the last fetchAniZipMappings call for an id obtained its rows. */
const serveSourceById = new Map<number, 'network' | 'cache'>();

const KITSU_EPISODES_CACHE_VERSION = 2;

interface KitsuEpisodesCacheEntry {
  episodes: RemoteEpisodeInfo[];
  fetchedAt: number;
  episodeCount: number | null;
}

/** Kitsu fallback results — 20-per-page pagination means a long season costs
 *  up to 20 sequential requests; they must never repeat per view open. */
const kitsuEpisodesMemoryCache = new Map<string, KitsuEpisodesCacheEntry>();

function readKitsuEpisodesCache(kitsuId: string): KitsuEpisodesCacheEntry | null {
  try {
    const file = path.join(storage.getMetadataCacheDir(), `kitsu_eps_${kitsuId}.json`);
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (
      !parsed ||
      parsed.version !== KITSU_EPISODES_CACHE_VERSION ||
      !Array.isArray(parsed.episodes) ||
      typeof parsed.fetchedAt !== 'number'
    ) {
      return null;
    }
    const episodeCount = Number.isInteger(parsed.episodeCount) && parsed.episodeCount > 0 ? parsed.episodeCount : null;
    return { episodes: parsed.episodes, fetchedAt: parsed.fetchedAt, episodeCount };
  } catch {
    return null;
  }
}

function writeKitsuEpisodesCache(kitsuId: string, episodes: RemoteEpisodeInfo[], episodeCount: number | null): void {
  try {
    fs.writeFileSync(
      path.join(storage.getMetadataCacheDir(), `kitsu_eps_${kitsuId}.json`),
      JSON.stringify({ version: KITSU_EPISODES_CACHE_VERSION, kitsuId, fetchedAt: Date.now(), episodeCount, episodes }, null, 2),
      'utf-8',
    );
  } catch {}
}

function kitsuCacheFresh(fetchedAt: number, episodes: RemoteEpisodeInfo[], now = Date.now()): boolean {
  return snapshotComplete(episodes)
    ? now - fetchedAt < CACHE_TTL_MS
    : now - fetchedAt < INCOMPLETE_SNAPSHOT_TTL_MS;
}

/**
 * Persists the AniList airing context (schedule spine, airing pointer, season
 * start) per id. Stable data — read back whenever the live context query
 * fails, so a rate-limited request cannot blank the schedule.
 */
const kitsuSeriesBannerCache = new Map<string, string | null>();
const kitsuSeriesBannerInFlight = new Map<string, Promise<string | null>>();

async function fetchKitsuSeriesBanner(kitsuId: string): Promise<string | null> {
  if (kitsuSeriesBannerCache.has(kitsuId)) {
    return kitsuSeriesBannerCache.get(kitsuId) ?? null;
  }
  const existing = kitsuSeriesBannerInFlight.get(kitsuId);
  if (existing) return existing;

  const task = (async (): Promise<string | null> => {
    try {
      const response = await fetch(
        `https://kitsu.io/api/edge/anime/${encodeURIComponent(kitsuId)}`,
        {
          headers: { Accept: 'application/vnd.api+json', 'User-Agent': 'AnimeMediaCenter/1.0' },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      );
      if (!response.ok) return null;
      const payload = await response.json();
      const cover = payload?.data?.attributes?.coverImage;
      const url =
        (typeof cover?.original === 'string' && cover.original) ||
        (typeof cover?.large === 'string' && cover.large) ||
        null;
      kitsuSeriesBannerCache.set(kitsuId, url);
      return url;
    } catch {
      return null;
    } finally {
      kitsuSeriesBannerInFlight.delete(kitsuId);
    }
  })();

  kitsuSeriesBannerInFlight.set(kitsuId, task);
  return task;
}

interface AiringContextSnapshot {
  airedThrough: number | null;
  nextAiringAt: number | null;
  seasonStartAt: number | null;
  schedule: { episode: number; airingAt: number }[];
  bannerUrl: string | null;
  kitsuBannerUrl?: string | null;
  aniListBannerUrl?: string | null;
  posterUrl: string | null;
  clearLogoUrl: string | null;
  imdbId: string | null;
  relatedAnimeIds: number[];
  parentAnimeIds?: number[];
  /** Series titles + season for the Kitsu identity check — stable data, so a
   *  served-from-cache context can still validate a Kitsu mapping. */
  identityTitles: string[];
  identitySeason: number | null;
  /** Official episode count from the AniList entry. The trustworthy cap for
   *  every episode source: when the live context query is skipped (context
   *  still stands) or fails, ani.zip franchise extras numbered beyond the
   *  season (its crosswalk lists K-On!'s OVA as ep 19) would otherwise leak
   *  into the grid as phantom slots. */
  identityEpisodeCount: number | null;
  /** AniList episode titles/thumbnails are independent of the airing schedule.
   *  Persist them too, so a fresh schedule cache never suppresses the query
   *  that supplies episode artwork. `null` means this has not been fetched. */
  streamEpisodes: { number: number; title: string | null; thumbnailUrl: string | null }[] | null;
}

function readAiringContext(anilistId: number): (AiringContextSnapshot & { fetchedAt: number }) | null {
  try {
    const file = path.join(storage.getMetadataCacheDir(), `anicontext_${anilistId}.json`);
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (!parsed || typeof parsed !== 'object' || typeof parsed.fetchedAt !== 'number') return null;
    const schedule = Array.isArray(parsed.schedule)
      ? parsed.schedule
        .filter((node: any) => Number.isInteger(node?.episode) && node.episode > 0 && Number.isFinite(node?.airingAt) && node.airingAt > 0)
        .map((node: any) => ({ episode: Number(node.episode), airingAt: Number(node.airingAt) }))
      : [];
    return {
      airedThrough: typeof parsed.airedThrough === 'number' ? parsed.airedThrough : null,
      nextAiringAt: typeof parsed.nextAiringAt === 'number' && parsed.nextAiringAt > 0 ? parsed.nextAiringAt : null,
      seasonStartAt: typeof parsed.seasonStartAt === 'number' && parsed.seasonStartAt > 0 ? parsed.seasonStartAt : null,
      bannerUrl: typeof parsed.bannerUrl === 'string' && parsed.bannerUrl && !isLowResTvdbGraphicalBanner(parsed.bannerUrl)
        ? parsed.bannerUrl
        : null,
      kitsuBannerUrl: Object.prototype.hasOwnProperty.call(parsed, 'kitsuBannerUrl')
        ? (typeof parsed.kitsuBannerUrl === 'string' && parsed.kitsuBannerUrl ? parsed.kitsuBannerUrl : null)
        : undefined,
      aniListBannerUrl: typeof parsed.aniListBannerUrl === 'string' && parsed.aniListBannerUrl ? parsed.aniListBannerUrl : null,
      posterUrl: typeof parsed.posterUrl === 'string' && parsed.posterUrl ? parsed.posterUrl : null,
      clearLogoUrl: isValidClearLogoUrl(parsed.clearLogoUrl) ? parsed.clearLogoUrl : null,
      imdbId: normalizeImdbId(parsed.imdbId),
      relatedAnimeIds: Array.isArray(parsed.relatedAnimeIds)
        ? parsed.relatedAnimeIds.map(Number).filter((relId: number) => Number.isInteger(relId) && relId > 0)
        : [],
      parentAnimeIds: Array.isArray(parsed.parentAnimeIds)
        ? parsed.parentAnimeIds.map(Number).filter((relId: number) => Number.isInteger(relId) && relId > 0)
        : [],
      identityTitles: Array.isArray(parsed.identityTitles) ? parsed.identityTitles.filter((t: unknown): t is string => typeof t === 'string' && !!t) : [],
      identitySeason: Number.isInteger(parsed.identitySeason) ? Number(parsed.identitySeason) : null,
      identityEpisodeCount: Number.isInteger(parsed.identityEpisodeCount) && parsed.identityEpisodeCount > 0 ? Number(parsed.identityEpisodeCount) : null,
      streamEpisodes: Array.isArray(parsed.streamEpisodes)
        ? parsed.streamEpisodes
          .filter((episode: any) => Number.isInteger(episode?.number) && episode.number > 0)
          .map((episode: any) => ({
            number: Number(episode.number),
            title: typeof episode.title === 'string' && episode.title ? episode.title : null,
            thumbnailUrl: typeof episode.thumbnailUrl === 'string' && episode.thumbnailUrl ? episode.thumbnailUrl : null,
          }))
        : null,
      schedule,
      fetchedAt: parsed.fetchedAt,
    };
  } catch {
    return null;
  }
}

function writeAiringContext(anilistId: number, snapshot: AiringContextSnapshot): void {
  try {
    fs.writeFileSync(
      path.join(storage.getMetadataCacheDir(), `anicontext_${anilistId}.json`),
      JSON.stringify({ ...snapshot, schedule: snapshot.schedule.slice().sort((a, b) => a.episode - b.episode), fetchedAt: Date.now() }, null, 2),
      'utf-8',
    );
  } catch {}
}

function readCatalogDetailsFallback(anilistId: number): {
  titles: string[];
  episodeCount: number | null;
  seasonStartAt: number | null;
} | null {
  try {
    const file = path.join(storage.getMetadataCacheDir(), `catalog_details_${anilistId}.json`);
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    const data = parsed?.data;
    if (!data || typeof data !== 'object') return null;
    const titles = [
      data.title?.english,
      data.title?.romaji,
      data.title?.native,
      ...(Array.isArray(data.synonyms) ? data.synonyms : []),
    ].filter((value): value is string => typeof value === 'string' && !!value.trim());
    const episodeCount =
      typeof data.episodesCount === 'number' && Number.isInteger(data.episodesCount) && data.episodesCount > 0
        ? data.episodesCount
        : null;
    const year = data.startDate?.year;
    const month = data.startDate?.month;
    const day = data.startDate?.day;
    const seasonStartAt =
      typeof year === 'number' && typeof month === 'number' && typeof day === 'number'
        ? Date.UTC(year, month - 1, day)
        : null;
    if (titles.length === 0 && episodeCount == null && seasonStartAt == null) return null;
    return { titles, episodeCount, seasonStartAt };
  } catch {
    return null;
  }
}

/**
 * Fetches the full remote episode list for an AniList ID from ani.zip.
 * Cached in memory and on disk for 7 days (incomplete snapshots for 6 hours),
 * deduplicates concurrent requests and falls back to a stale disk cache on
 * failure. Never throws; resolves [] when nothing is available.
 */
export async function fetchAniZipMappings(anilistId: number, options: { bypassCache?: boolean } = {}): Promise<RemoteEpisodeInfo[]> {
  const id = Math.trunc(Number(anilistId));
  if (!Number.isFinite(id) || id <= 0) return [];
  const bypassCache = options.bypassCache === true;

  // 1. In-memory cache
  if (!bypassCache) {
    const mem = memoryCache.get(id);
    if (mem && cacheEntryFresh(mem) && snapshotServeable(mem.episodes, mem.fetchedAt)) {
      serveSourceById.set(id, 'cache');
      return mem.episodes;
    }
  }

  // 2. Disk cache (7 days; expires early for ongoing titles — see cacheEntryFresh)
  const disk = readDiskCache(id);
  if (disk?.kitsuId) kitsuIdMemoryCache.set(id, disk.kitsuId);
  if (disk?.episodeCount) aniZipEpisodeCountCache.set(id, disk.episodeCount);
  if (bypassCache && disk) disk.episodes = [];
  if (!bypassCache && disk?.normalizerVersion === ANI_ZIP_CACHE_NORMALIZER_VERSION && cacheEntryFresh(disk) && snapshotServeable(disk.episodes, disk.fetchedAt)) {
    serveSourceById.set(id, 'cache');
    memoryCache.set(id, { episodes: disk.episodes, specialEpisodes: disk.specialEpisodes, fetchedAt: disk.fetchedAt, nextAiringAt: disk.nextAiringAt });
    return disk.episodes;
  }

  // 3. In-flight dedup
  const pending = inFlightRequests.get(id);
  if (pending) return pending;

  const request = (async () => {
    try {
      const res = await fetch(`${ANIZIP_ENDPOINT}?anilist_id=${id}`, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'AnimeMediaCenter/1.0',
        },
        signal: AbortSignal.timeout(ANIZIP_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new Error(`ani.zip returned HTTP ${res.status}`);
      }
      let json: any = await res.json();
      // ani.zip currently responds with a JSON-encoded JSON string. `res.json()`
      // parses only the outer layer, so decode the inner object as well.
      if (typeof json === 'string') {
        try { json = JSON.parse(json); } catch { /* keep malformed payload unhandled below */ }
      }
      const episodes = normalizeAniZipEpisodes(json);
      const specialEpisodes = normalizeAniZipSpecialEpisodes(json);
      const rawEpisodeCount = Number(json?.episodeCount);
      const episodeCount = Number.isInteger(rawEpisodeCount) && rawEpisodeCount > 0 ? rawEpisodeCount : null;
      aniZipEpisodeCountCache.set(id, episodeCount);
      const tvdbSeason = extractTvdbSeasonNumber(json);
      const mergedArtwork = mergeArtwork(
        normalizeArtwork(json?.images, json?.mappings, tvdbSeason),
        artworkMemoryCache.get(id),
      );
      artworkMemoryCache.set(id, mergedArtwork);
      const rawKitsuId = json?.mappings?.kitsu_id;
      const kitsuId = typeof rawKitsuId === 'string' || typeof rawKitsuId === 'number'
        ? String(rawKitsuId).trim()
        : '';
      if (kitsuId && /^\d+$/.test(kitsuId)) kitsuIdMemoryCache.set(id, kitsuId);
      else kitsuIdMemoryCache.set(id, null);

      // Persist to disk cache
      try {
        fs.writeFileSync(
          path.join(storage.getMetadataCacheDir(), `anizip_${id}.json`),
          JSON.stringify({
            anilistId: id,
            fetchedAt: Date.now(),
            normalizerVersion: ANI_ZIP_CACHE_NORMALIZER_VERSION,
            kitsuId: kitsuId || null,
            tvdbId: mergedArtwork.tvdbId,
            tvdbSeason: mergedArtwork.tvdbSeason,
            episodeCount,
            nextAiringAt: disk?.nextAiringAt ?? null,
            bannerUrl: mergedArtwork.bannerUrl,
            posterUrl: mergedArtwork.posterUrl,
            clearLogoUrl: mergedArtwork.clearLogoUrl,
            imdbId: mergedArtwork.imdbId,
            episodes,
            specialEpisodes,
          }, null, 2),
          'utf-8'
        );
      } catch {}

      memoryCache.set(id, { episodes, specialEpisodes, fetchedAt: Date.now(), nextAiringAt: disk?.nextAiringAt ?? null });
      serveSourceById.set(id, 'network');
      console.info(`[Episodes] AniZip ${id}: ${episodes.length} episode records; ${specialEpisodes.length} specials; Kitsu mapping ${kitsuId || 'none'}`);
      return episodes;
    } catch (err: any) {
      // Stale disk cache is better than nothing
      if (disk && disk.episodes.length > 0) {
        serveSourceById.set(id, 'cache');
        console.error(`ani.zip fetch failed for anilist ${id}, using stale cache:`, err?.message || err);
        return disk.episodes;
      }
      console.error(`ani.zip fetch failed for anilist ${id}:`, err?.message || err);
      return [];
    } finally {
      inFlightRequests.delete(id);
    }
  })();

  inFlightRequests.set(id, request);
  return request;
}

/**
 * Fetches normalized AniDB special episodes (`S1..Sk`, `seasonNumber === 0`)
 * attached to an anime's ani.zip entry (cached in memory and on disk).
 */
export async function fetchAniZipSpecialEpisodes(anilistId: number, options: { bypassCache?: boolean } = {}): Promise<RemoteEpisodeInfo[]> {
  const id = Math.trunc(Number(anilistId));
  if (!Number.isFinite(id) || id <= 0) return [];
  const bypassCache = options.bypassCache === true;

  if (!bypassCache) {
    const mem = memoryCache.get(id);
    if (mem && cacheEntryFresh(mem) && Array.isArray(mem.specialEpisodes)) {
      return mem.specialEpisodes;
    }

    const disk = readDiskCache(id);
    if (disk && disk.normalizerVersion === ANI_ZIP_CACHE_NORMALIZER_VERSION && cacheEntryFresh(disk)) {
      memoryCache.set(id, {
        episodes: disk.episodes,
        specialEpisodes: disk.specialEpisodes,
        fetchedAt: disk.fetchedAt,
        nextAiringAt: disk.nextAiringAt,
      });
      return disk.specialEpisodes;
    }
  }

  await fetchAniZipMappings(id, { bypassCache }).catch(() => []);
  return memoryCache.get(id)?.specialEpisodes ?? readDiskCache(id)?.specialEpisodes ?? [];
}

/**
 * Aligns a parent series' AniDB specials (`S1..Sk`) onto an unmapped child
 * spin-off's episode slots `1..N`, rejecting specials from unrelated prior eras.
 */
export function matchParentSpecialsForChild(
  parentSpecials: RemoteEpisodeInfo[],
  options: {
    episodeCount?: number | null;
    scheduleByNumber?: Map<number, number>;
    seasonStartAt?: number | null;
  } = {},
): RemoteEpisodeInfo[] {
  if (!Array.isArray(parentSpecials) || parentSpecials.length === 0) return [];
  const episodeCount = Number.isInteger(options.episodeCount) && Number(options.episodeCount) > 0
    ? Number(options.episodeCount)
    : null;
  const scheduleByNumber = options.scheduleByNumber;
  const scheduleTimes = scheduleByNumber ? Array.from(scheduleByNumber.values()) : [];
  const earliestAnchor = scheduleTimes.length > 0 ? Math.min(...scheduleTimes) : (options.seasonStartAt ?? null);
  const latestAnchor = scheduleTimes.length > 0 ? Math.max(...scheduleTimes) : null;

  const PRIOR_ERA_WINDOW_MS = 45 * 24 * 60 * 60 * 1000;
  const FUTURE_ERA_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;
  const DATE_PAIR_WINDOW_MS = 3.5 * 24 * 60 * 60 * 1000;

  const sorted = [...parentSpecials].sort((a, b) => a.number - b.number);
  const windowed = sorted.filter((ep) => {
    if (!ep.airDate) return true;
    const airTime = Date.parse(ep.airDate);
    if (!Number.isFinite(airTime)) return true;
    if (earliestAnchor != null && airTime < earliestAnchor - PRIOR_ERA_WINDOW_MS) return false;
    if (latestAnchor != null && airTime > latestAnchor + FUTURE_ERA_WINDOW_MS) return false;
    return true;
  });
  if (windowed.length === 0) return [];

  if (scheduleByNumber && scheduleByNumber.size > 0) {
    const usedSlots = new Set<number>();
    const pairedBySpecial = new Map<RemoteEpisodeInfo, number>();
    for (const sp of windowed) {
      if (!sp.airDate) continue;
      const airTime = Date.parse(sp.airDate);
      if (!Number.isFinite(airTime)) continue;
      let bestSlot: number | null = null;
      let bestDiff = Infinity;
      for (const [slotNum, slotAt] of scheduleByNumber.entries()) {
        if (usedSlots.has(slotNum)) continue;
        const diff = Math.abs(airTime - slotAt);
        if (diff <= DATE_PAIR_WINDOW_MS && diff < bestDiff) {
          bestDiff = diff;
          bestSlot = slotNum;
        }
      }
      if (bestSlot != null) {
        usedSlots.add(bestSlot);
        pairedBySpecial.set(sp, bestSlot);
      }
    }

    if (pairedBySpecial.size > 0) {
      const offsetCounts = new Map<number, number>();
      for (const [sp, slot] of pairedBySpecial.entries()) {
        const delta = slot - sp.number;
        offsetCounts.set(delta, (offsetCounts.get(delta) ?? 0) + 1);
      }
      const dominantOffset = [...offsetCounts.entries()]
        .sort((a, b) => b[1] - a[1] || Math.abs(a[0]) - Math.abs(b[0]))[0][0];
      const maxSlots = episodeCount ?? Math.max(...scheduleByNumber.keys());
      const out: RemoteEpisodeInfo[] = [];
      for (const sp of windowed) {
        const matchedSlot = pairedBySpecial.get(sp);
        if (matchedSlot != null) {
          if (episodeCount == null || matchedSlot <= episodeCount) {
            out.push({ ...sp, number: matchedSlot });
          }
          continue;
        }
        const candidateNum = sp.number + dominantOffset;
        if (
          candidateNum >= 1 &&
          candidateNum <= maxSlots &&
          !usedSlots.has(candidateNum)
        ) {
          usedSlots.add(candidateNum);
          out.push({ ...sp, number: candidateNum });
        }
      }
      if (out.length > 0) {
        return out.sort((a, b) => a.number - b.number);
      }
    }
  }

  if (episodeCount != null && windowed.length > episodeCount + 2) {
    return [];
  }
  const limit = episodeCount != null ? Math.min(windowed.length, episodeCount) : windowed.length;
  return windowed.slice(0, limit).map((ep, idx) => ({
    ...ep,
    number: idx + 1,
  }));
}

function normalizedSeriesTitle(value: unknown): string {
  return typeof value === 'string'
    ? value.normalize('NFKD').toLowerCase().replace(/\bseason\s*\d+\b|\b\d+(?:st|nd|rd|th)\s+season\b|\bs\d+\b/gi, '').replace(/[^a-z0-9]/g, '')
    : '';
}

function explicitSeason(value: string): number | null {
  const match = value.match(/\bseason\s*0*(\d+)\b|\b0*(\d+)(?:st|nd|rd|th)\s+season\b|\bs0*(\d+)\b/i);
  const result = Number(match?.[1] ?? match?.[2] ?? match?.[3]);
  return Number.isInteger(result) && result > 0 ? result : null;
}

async function fetchKitsuEpisodes(
  kitsuId: string,
  identity: { titles: string[]; episodeCount: number | null; season: number | null },
  maxPages: number = 20,
  anilistId?: number,
): Promise<RemoteEpisodeInfo[]> {
  // ani.zip's Kitsu crosswalk is not guaranteed to identify the same season.
  // Verify its title/count first so a short/spinoff series cannot be joined by
  // coincidentally matching episode numbers.
  const identityResponse = await fetch(`https://kitsu.io/api/edge/anime/${encodeURIComponent(kitsuId)}`, {
    headers: { Accept: 'application/vnd.api+json', 'User-Agent': 'AnimeMediaCenter/1.0' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!identityResponse.ok) throw new Error(`Kitsu anime identity returned HTTP ${identityResponse.status}`);
  const identityPayload = await identityResponse.json();
  const attrs = identityPayload?.data?.attributes;
  const kitsuTitles = [attrs?.canonicalTitle, attrs?.titles?.en, attrs?.titles?.en_jp, attrs?.titles?.ja_jp, ...(attrs?.abbreviatedTitles || [])]
    .map(normalizedSeriesTitle).filter(Boolean);
  const matchingTitle = kitsuTitles.some((title) => identity.titles.some((candidate) => {
    const normalized = normalizedSeriesTitle(candidate);
    return normalized && (title === normalized || (title.length >= 10 && normalized.length >= 10 && (title.includes(normalized) || normalized.includes(title))));
  }));
  const kitsuCount = Number(attrs?.episodeCount);
  const validKitsuCount = Number.isInteger(kitsuCount) && kitsuCount > 0 ? kitsuCount : null;
  const kitsuSeason = explicitSeason([attrs?.canonicalTitle, attrs?.titles?.en, attrs?.titles?.en_jp].filter(Boolean).join(' '));
  if (!matchingTitle || (identity.episodeCount != null && validKitsuCount != null && validKitsuCount !== identity.episodeCount) ||
      (identity.season != null && identity.season !== kitsuSeason)) {
    console.info(`[Episodes] Rejecting Kitsu mapping ${kitsuId}: series/season metadata does not match the AniList title.`);
    return [];
  }

  if (typeof anilistId === 'number' && Number.isFinite(anilistId)) {
    const kitsuBanner = attrs?.coverImage?.original ?? attrs?.coverImage?.large ?? null;
    if (typeof kitsuBanner === 'string' && kitsuBanner) {
      kitsuSeriesBannerCache.set(kitsuId, kitsuBanner);
    }
    const kitsuPoster = attrs?.posterImage?.large ?? attrs?.posterImage?.original ?? null;
    if (kitsuPoster) {
      const prevArtwork = artworkMemoryCache.get(anilistId);
      artworkMemoryCache.set(
        anilistId,
        mergeArtwork(
          {
            bannerUrl: null,
            posterUrl: typeof kitsuPoster === 'string' && kitsuPoster ? kitsuPoster : null,
            clearLogoUrl: null,
            imdbId: null,
            tvdbId: null,
            tvdbSeason: null,
          },
          prevArtwork,
        ),
      );
    }
  }

  // Kitsu caps page[limit] at 20 (verified 2026-11: larger values return
  // HTTP 400 "Limit exceeds maximum page size of 20", killing the fallback).
  const limit = 20;
  const byNumber = new Map<number, RemoteEpisodeInfo>();
  let offset = 0;

  for (let page = 0; page < maxPages; page += 1) {
    const url = `https://kitsu.io/api/edge/anime/${encodeURIComponent(kitsuId)}/episodes?page[limit]=${limit}&page[offset]=${offset}&sort=number`;
    const response = await fetch(url, {
      headers: {
        Accept: 'application/vnd.api+json',
        'User-Agent': 'AnimeMediaCenter/1.0',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Kitsu episodes returned HTTP ${response.status}`);
    const payload = await response.json();
    const entries = Array.isArray(payload?.data) ? payload.data : [];
    if (entries.length === 0) break;

    for (const entry of entries) {
      const attrs = entry?.attributes;
      if (!attrs || typeof attrs !== 'object') continue;
      const number = Number(attrs.number);
      if (!Number.isInteger(number) || number <= 0) continue;
      const title = englishTitle(attrs.titles?.en ?? attrs.titles?.en_us ?? attrs.titles?.en_jp ?? attrs.canonicalTitle);
      const thumbnail = attrs.thumbnail?.large ?? attrs.thumbnail?.original ?? attrs.thumbnail?.medium;
      const thumbnailUrl = typeof thumbnail === 'string' && thumbnail ? thumbnail : null;
      const rawAirDate = attrs.airdate ?? attrs.airDate ?? null;
      const airDate = typeof rawAirDate === 'string' ? rawAirDate : null;
      const airTime = airDate ? Date.parse(airDate) : Number.NaN;
      const aired = Number.isFinite(airTime) && airTime <= Date.now();
      // Kitsu pre-creates blank rows for the planned episode count. Keep only
      // aired rows (or entries that already have real metadata), not blanks.
      if (!aired && !title && !thumbnailUrl) continue;
      const runtime = Number(attrs.length);
      const synopsis = cleanEpisodeSynopsis(attrs.synopsis ?? attrs.description);
      byNumber.set(number, {
        number,
        title,
        ...(synopsis ? { synopsis } : {}),
        thumbnailUrl,
        airDate,
        runtime: Number.isFinite(runtime) && runtime > 0 ? runtime : null,
      });
    }

    if (entries.length < limit || !payload?.links?.next) break;
    offset += entries.length;
  }

  const episodes = Array.from(byNumber.values()).sort((a, b) => a.number - b.number);
  if (identity.episodeCount != null && validKitsuCount == null && episodes.length > 0 && episodes.length < identity.episodeCount && maxPages > 1) {
    console.info(`[Episodes] Rejecting Kitsu mapping ${kitsuId}: returned ${episodes.length} episodes, expected ${identity.episodeCount}.`);
    return [];
  }
  console.info(`[Episodes] Kitsu ${kitsuId}: ${episodes.length} usable episodes (${episodes.filter((episode) => !!episode.title).length} English titles, ${episodes.filter((episode) => !!episode.thumbnailUrl).length} previews)`);
  return episodes;
}

/**
 * ani.zip is the primary episode source, but its title coverage varies by
 * title. Use AniList's official streaming episode list to fill missing English
 * names without replacing richer ani.zip stills, dates, or runtimes.
 * Returns the curated episode list (aired rows + future schedule rows) along
 * with the airing pointer so the UI can cap the grid independently of the
 * separate details request.
 */
// Cold/slow upstream (ani.zip flap, timeouts, retries) must never block the
// detail page: the pipeline is raced against this deadline, a placeholder
// payload is served immediately, and the renderer is pushed an update event
// when the full data lands.
const parsedEpisodesDeadline = parseInt(process.env.EPISODES_FAST_DEADLINE_MS || '', 10);
const EPISODES_FAST_DEADLINE_MS =
  Number.isFinite(parsedEpisodesDeadline) && parsedEpisodesDeadline > 0 ? parsedEpisodesDeadline : 4000;
// Hedged fast-source timer: when ani.zip has not answered by then, Kitsu page
// 1 (limit 20, offset 0 — one light request via the local ID index) fills the
// first visible page while ani.zip keeps running.
const EPISODES_HEDGE_MS = 900;
const inFlightEpisodesPipeline = new Map<number, Promise<RemoteEpisodesResult>>();
const inFlightEpisodesLatest = new Map<number, RemoteEpisodesResult>();
let remoteEpisodesUpdateListener: ((anilistId: number, result: RemoteEpisodesResult) => void) | null = null;

function emptyRemoteEpisodesResult(): RemoteEpisodesResult {
  return { episodes: [], airedThrough: null, nextAiringAt: null, bannerUrl: null, fallbackBannerUrl: null, kitsuBannerUrl: null, tvdbSeasonBannerUrl: null, aniListBannerUrl: null, posterUrl: null, logoUrl: null, fallbackLogoUrl: null };
}

export function setRemoteEpisodesUpdateListener(listener: (anilistId: number, result: RemoteEpisodesResult) => void): void {
  remoteEpisodesUpdateListener = listener;
}

/** Resolves fast with the current-best payload; the full pipeline keeps
 *  running in the background and pushes an update event when it lands. */
async function raceEpisodesPipeline(id: number, pipeline: Promise<RemoteEpisodesResult>): Promise<RemoteEpisodesResult> {
  const raced = await Promise.race([
    pipeline.then(() => 'done' as const),
    new Promise<'deadline'>((resolve) => setTimeout(() => resolve('deadline'), EPISODES_FAST_DEADLINE_MS)),
  ]);
  if (raced === 'done') {
    inFlightEpisodesPipeline.delete(id);
    inFlightEpisodesLatest.delete(id);
    return pipeline;
  }
  void pipeline
    .then((fresh) => {
      remoteEpisodesUpdateListener?.(id, fresh);
      return fresh;
    })
    .catch(() => {})
    .finally(() => {
      inFlightEpisodesPipeline.delete(id);
      inFlightEpisodesLatest.delete(id);
    });
  return inFlightEpisodesLatest.get(id) ?? emptyRemoteEpisodesResult();
}

export async function fetchRemoteEpisodes(anilistId: number): Promise<RemoteEpisodesResult> {
  const id = Math.trunc(Number(anilistId));
  if (!Number.isFinite(id) || id <= 0) {
    return emptyRemoteEpisodesResult();
  }
  const existing = inFlightEpisodesPipeline.get(id);
  if (existing) return raceEpisodesPipeline(id, existing);
  const pipeline = runRemoteEpisodesPipeline(id, (payload) => {
    const prev = inFlightEpisodesLatest.get(id);
    if (!prev || payload.episodes.length > 0 || prev.episodes.length === 0) {
      inFlightEpisodesLatest.set(id, payload);
    }
    remoteEpisodesUpdateListener?.(id, payload);
  });
  inFlightEpisodesPipeline.set(id, pipeline);
  return raceEpisodesPipeline(id, pipeline);
}

/** True when a fresh ani.zip snapshot (memory or disk) already covers the id —
 *  hover-prefetches skip these ids since they would trigger no network work. */
export function isAniZipCacheFresh(anilistId: number): boolean {
  const id = Math.trunc(Number(anilistId));
  if (!Number.isFinite(id) || id <= 0) return false;
  const mem = memoryCache.get(id);
  if (mem && cacheEntryFresh(mem)) return true;
  const disk = readDiskCache(id);
  return !!disk && cacheEntryFresh(disk) && snapshotServeable(disk.episodes, disk.fetchedAt);
}

/**
 * Synchronously reads cached cross-mapping IDs (IMDb, TVDB season, MAL) for
 * OP/ED skip-time lookups without performing any network requests.
 */
export function getCachedSkipLookupIds(anilistId: number): {
  imdbId: string | null;
  tvdbSeason: number | null;
  malId: number | null;
} {
  const id = Math.trunc(Number(anilistId));
  if (!Number.isFinite(id) || id <= 0) {
    return { imdbId: null, tvdbSeason: null, malId: null };
  }
  const disk = readDiskCache(id);
  const artwork = artworkMemoryCache.get(id) ?? null;
  const contextImdb = readAiringContext(id)?.imdbId ?? null;
  const fribb = lookupFribbIds(id);
  return {
    imdbId: artwork?.imdbId ?? contextImdb ?? fribb?.imdbId ?? null,
    tvdbSeason: artwork?.tvdbSeason ?? disk?.tvdbSeason ?? null,
    malId: fribb?.malId ?? null,
  };
}

async function runRemoteEpisodesPipeline(anilistId: number, notify: (payload: RemoteEpisodesResult) => void): Promise<RemoteEpisodesResult> {
  const id = Math.trunc(Number(anilistId));
  const aniZipCacheAtStart = memoryCache.get(id) ?? readDiskCache(id);
  const fribbPromise = getFribbIndex().catch(() => new Map()); // self-heal the local ID index when the startup warm missed

  // Stage 1 — start the ani.zip fetch immediately and race it against the
  // hedge timer. The FIRST usable snapshot is pushed to the UI even when it
  // is partial, and the slow tail (flap retries, remaining Kitsu pages) keeps
  // pushing improvements in the background — on a cold cache the first 16
  // visible cards come alive in ~1 second instead of after the whole
  // pipeline settles.
  const aniZipPromise = fetchAniZipMappings(id).catch(() => [] as RemoteEpisodeInfo[]);
  const zipRace = Promise.race([
    aniZipPromise.then((rows) => ({ kind: 'zip' as const, rows })),
    new Promise<{ kind: 'hedge' }>((resolve) => setTimeout(() => resolve({ kind: 'hedge' }), EPISODES_HEDGE_MS)),
  ]);

  let aniListCount: number | null = null;
  // How many episodes have actually aired: NOT_YET_RELEASED => 0, RELEASING
  // => nextAiringEpisode.episode - 1, finished/cancelled => null (no cap).
  let airedThrough: number | null = null;
  // Next scheduled airing (ms epoch); drives the airing-aware cache TTL.
  // The AniList context (schedule spine, airing pointer, season start) is
  // stable data, so it is persisted per id: a failed/rate-limited context
  // query must not strip the schedule from the payload (one 429 otherwise
  // blanks the grid — observed live during startup request storms).
  const cachedContext = readAiringContext(id);
  let kitsuBannerUrl: string | null | undefined = cachedContext?.kitsuBannerUrl;
  let aniListBannerUrl: string | null = cachedContext?.aniListBannerUrl ?? null;
  let nextAiringAt = cachedContext?.nextAiringAt ?? readDiskCache(id)?.nextAiringAt ?? null;
  // First-episode air date (ms epoch). ani.zip crosswalks occasionally point at
  // the WRONG season of a franchise (observed live: AniList 195516, Kusuriya
  // S3, served the previous season's TVDB entry — different titles and air
  // dates a year off). Rows airing far before the season start are junk.
  let seasonStartAt: number | null = cachedContext?.seasonStartAt ?? null;
  const streamEpisodes = new Map<number, { title: string | null; thumbnailUrl: string | null }>();
  for (const episode of cachedContext?.streamEpisodes || []) {
    streamEpisodes.set(episode.number, { title: episode.title, thumbnailUrl: episode.thumbnailUrl });
  }
  // AniList's per-episode airing times (episode -> ms epoch, aired + future
  // slots). The schedule spine of the merge below — ani.zip only enriches it
  // (same approach as Hayase's makeEpisodeList).
  const scheduleByNumber = new Map<number, number>();
  for (const node of cachedContext?.schedule || []) {
    scheduleByNumber.set(node.episode, node.airingAt);
  }
  let identity: { titles: string[]; episodeCount: number | null; season: number | null } = { titles: [], episodeCount: null, season: null };
  let relatedAnimeIds: number[] = cachedContext?.relatedAnimeIds || [];
  let parentAnimeIds: number[] = cachedContext?.parentAnimeIds || [];

  // Kick off the lightweight Kitsu per-season coverImage lookup in parallel if
  // Fribb already maps this anilistId to a Kitsu ID and it isn't cached yet.
  const kitsuBannerTask: Promise<void> = kitsuBannerUrl !== undefined
    ? Promise.resolve()
    : fribbPromise.then(async () => {
        const mappedKitsuId = kitsuIdMemoryCache.get(id) ?? (lookupFribbIds(id)?.kitsuId != null ? String(lookupFribbIds(id)!.kitsuId) : null);
        if (!mappedKitsuId) return;
        const fetched = await fetchKitsuSeriesBanner(mappedKitsuId);
        if (fetched !== undefined) kitsuBannerUrl = fetched;
      }).catch(() => {});
  // Skip the live context query while the persisted one still stands: the
  // schedule and airing pointer are stable until the next airing event, and a
  // context query on every view open trips AniList's rate limit when browsing
  // (429 storms made every page crawl). Finished titles hold for the full TTL;
  // airing ones refresh exactly at the next airing slot (+ grace).
  const nowMs = Date.now();
  const notYetReleasedNowAired = !!cachedContext
    && cachedContext.airedThrough === 0
    && cachedContext.seasonStartAt != null
    && nowMs >= cachedContext.seasonStartAt;
  const contextStands = !!cachedContext
    && !notYetReleasedNowAired
    && cachedContext.streamEpisodes !== null
    && cachedContext.identityTitles.length > 0
    && (cachedContext.identityEpisodeCount !== null || cachedContext.airedThrough !== null || cachedContext.nextAiringAt !== null)
    && (
      cachedContext.nextAiringAt != null
        ? nowMs < cachedContext.nextAiringAt + AIRING_GRACE_MS
        : nowMs - cachedContext.fetchedAt < CACHE_TTL_MS
    );
  if (contextStands && cachedContext!.airedThrough != null) {
    airedThrough = cachedContext!.airedThrough;
  }
  const queryContext = () => runAniListQuery<{
    Media?: {
      episodes?: number | null;
      status?: string | null;
      bannerImage?: string | null;
      startDate?: { year?: number | null; month?: number | null; day?: number | null } | null;
      nextAiringEpisode?: { episode?: number | null; airingAt?: number | null } | null;
      airingSchedule?: { nodes?: { episode?: number | null; airingAt?: number | null }[] | null } | null;
      title?: { english?: string | null; romaji?: string | null; native?: string | null } | null;
      synonyms?: string[] | null;
      streamingEpisodes?: { title?: string | null; thumbnail?: string | null }[] | null;
      relations?: { edges?: { relationType?: string | null; node?: { id?: number | null; type?: string | null } | null }[] | null } | null;
    } | null;
  }>(`query ($id: Int) { Media(id: $id, type: ANIME) { episodes status bannerImage startDate { year month day } nextAiringEpisode { episode airingAt } airingSchedule(page: 1, perPage: 50) { nodes { episode airingAt } } title { english romaji native } synonyms streamingEpisodes { title thumbnail } relations { edges { relationType node { id type } } } } }`, { id }, { priority: 'normal' });
  let contextFailed = false;
  if (!contextStands) {
    try {
      let data: Awaited<ReturnType<typeof queryContext>>;
      try {
        data = await queryContext();
      } catch {
        // AniList rate limits are transient — one short retry before falling
        // back to the persisted context below.
        await new Promise((resolve) => setTimeout(resolve, 1500));
        data = await queryContext();
      }
    const media = data.Media;
    if (typeof media?.bannerImage === 'string' && media.bannerImage) {
      aniListBannerUrl = media.bannerImage;
    }
    aniListCount = typeof media?.episodes === 'number' && Number.isInteger(media.episodes) && media.episodes > 0 ? media.episodes : null;
    if (media?.startDate?.year && media.startDate.month && media.startDate.day) {
      seasonStartAt = Date.UTC(media.startDate.year, media.startDate.month - 1, media.startDate.day);
    }
    if (media?.status === 'NOT_YET_RELEASED') {
      airedThrough = 0;
      nextAiringAt = null;
    } else if (media?.status === 'RELEASING') {
      const next = Number(media?.nextAiringEpisode?.episode);
      const airingAt = Number(media?.nextAiringEpisode?.airingAt);
      airedThrough = Number.isInteger(next) && next >= 1 ? next - 1 : null;
      nextAiringAt = Number.isFinite(airingAt) && airingAt > 0 ? airingAt * 1000 : null;
    } else {
      nextAiringAt = null;
    }
    const identityTitles = [media?.title?.english, media?.title?.romaji, media?.title?.native, ...(media?.synonyms || [])].filter((value): value is string => !!value)
    identity = {
      titles: identityTitles,
      episodeCount: aniListCount,
      season: identityTitles.map(explicitSeason).find((season) => season != null) ?? null,
    };
    const extractedRelated = (media?.relations?.edges || [])
      .filter((edge) => edge?.node?.type === 'ANIME' && ['PREQUEL', 'PARENT', 'MAIN_STORY'].includes(String(edge?.relationType || '')))
      .map((edge) => Number(edge?.node?.id))
      .filter((relId) => Number.isInteger(relId) && relId > 0);
    if (extractedRelated.length > 0 || media?.relations) {
      relatedAnimeIds = Array.from(new Set(extractedRelated));
    }
    const extractedParents = (media?.relations?.edges || [])
      .filter((edge) => edge?.node?.type === 'ANIME' && ['PARENT', 'MAIN_STORY'].includes(String(edge?.relationType || '')))
      .map((edge) => Number(edge?.node?.id))
      .filter((relId) => Number.isInteger(relId) && relId > 0 && relId !== id);
    if (extractedParents.length > 0 || media?.relations) {
      parentAnimeIds = Array.from(new Set(extractedParents));
    }
    for (const item of media?.streamingEpisodes || []) {
      // AniList often provides only "Episode 15" with a perfectly usable
      // thumbnail. Keep that image even without an episode-specific title.
      const rawTitle = typeof item.title === 'string' ? item.title.trim() : '';
      const labelMatch = rawTitle.match(/(?:^|\b)(?:Episode|Ep\.?|E)\s*#?\s*0*(\d+)\b(?:\s*[-–—:|.]\s*(.+?))?\s*$/i);
      const numericPrefixMatch = rawTitle.match(/^\s*#?\s*0*(\d+)\s*[-–—:|.)]\s*(.+?)\s*$/i);
      const labelSuffixMatch = rawTitle.match(/^\s*(.+?)\s*[-–—:|]\s*(?:Episode|Ep\.?|E)\s*#?\s*0*(\d+)\s*$/i);
      const number = Number(labelMatch?.[1] ?? numericPrefixMatch?.[1] ?? labelSuffixMatch?.[2]);
      const title = englishTitle(labelMatch?.[2] ?? numericPrefixMatch?.[2] ?? labelSuffixMatch?.[1] ?? '');
      const thumbnailUrl = typeof item.thumbnail === 'string' && item.thumbnail ? item.thumbnail : null;
      if (Number.isInteger(number) && number > 0 && (title || thumbnailUrl)) {
        streamEpisodes.set(number, { title, thumbnailUrl });
      }
    }
    for (const node of media?.airingSchedule?.nodes || []) {
      const number = Number(node?.episode);
      const airingAt = Number(node?.airingAt);
      if (!Number.isInteger(number) || number <= 0 || !Number.isFinite(airingAt) || airingAt <= 0) continue;
      if (!scheduleByNumber.has(number)) scheduleByNumber.set(number, airingAt * 1000);
    }
  } catch (err: any) {
    contextFailed = true;
    console.warn(`AniList episode context failed for ${id}:`, err?.message || err);
    }
  }
  if (contextStands || contextFailed) {
    // Serve the persisted context rather than nothing: the schedule spine and
    // the airing cap survive AniList hiccups until the next successful query.
    for (const node of cachedContext?.schedule || []) {
      if (!scheduleByNumber.has(node.episode)) scheduleByNumber.set(node.episode, node.airingAt);
    }
    if (airedThrough == null && cachedContext?.airedThrough != null) airedThrough = cachedContext.airedThrough;
    if (nextAiringAt == null && cachedContext?.nextAiringAt != null) nextAiringAt = cachedContext.nextAiringAt;
    if (seasonStartAt == null && cachedContext?.seasonStartAt != null) seasonStartAt = cachedContext.seasonStartAt;
    // Titles/season let the Kitsu identity check work on served-from-cache
    // runs (hedge page 1 and the fallback) without a live context query.
    if (identity.titles.length === 0 && cachedContext && cachedContext.identityTitles.length > 0) {
      identity = { titles: cachedContext.identityTitles, episodeCount: cachedContext.identityEpisodeCount, season: cachedContext.identitySeason };
    }
    // The official episode count travels with the context: when the live
    // AniList query is skipped (context still stands) or fails, the persisted
    // count is the only trustworthy cap. Without it, ani.zip franchise extras
    // numbered beyond the season (its crosswalk lists K-On!'s OVA as ep 19)
    // leak into the grid as phantom slots.
    if (aniListCount == null && cachedContext?.identityEpisodeCount != null) {
      aniListCount = cachedContext.identityEpisodeCount;
    }
  }

  if (identity.titles.length === 0) {
    const detailsFallback = readCatalogDetailsFallback(id);
    if (detailsFallback) {
      if (detailsFallback.titles.length > 0) {
        identity = {
          titles: detailsFallback.titles,
          episodeCount: identity.episodeCount ?? detailsFallback.episodeCount,
          season: identity.season ?? (detailsFallback.titles.map(explicitSeason).find((season) => season != null) ?? null),
        };
      }
      if (aniListCount == null && detailsFallback.episodeCount != null) {
        aniListCount = detailsFallback.episodeCount;
      }
      if (seasonStartAt == null && detailsFallback.seasonStartAt != null) {
        seasonStartAt = detailsFallback.seasonStartAt;
      }
    }
  }

  if (identity.episodeCount == null) {
    const inferredCount = aniListCount ?? (airedThrough == null && nextAiringAt == null && streamEpisodes.size > 0 ? streamEpisodes.size : null);
    if (inferredCount != null) {
      identity = { ...identity, episodeCount: inferredCount };
    }
  }

  const maxEpisode = aniListCount ?? aniZipEpisodeCountCache.get(id) ?? null;
  const withinTitle = (episode: RemoteEpisodeInfo) => maxEpisode == null || episode.number <= maxEpisode;
  const now = Date.now();
  // AniList's airing pointer occasionally lags ani.zip/AniDB by a few hours,
  // so a known past air date overrides the numeric cap.
  const hasAired = (episode: RemoteEpisodeInfo) => {
    if (airedThrough == null || episode.number <= airedThrough) return true;
    if (!episode.airDate) return false;
    const airTime = Date.parse(episode.airDate);
    return Number.isFinite(airTime) && airTime <= now;
  };
  // ani.zip flaps between AniDB episode data and streaming-platform listings
  // that interleave shorts ("Chimi Chara Theater"…) into the main numbering.
  // Drop junk-titled ani.zip rows so those numbers are refilled from the
  // clean Kitsu/AniList streaming sources in the merge below.
  const isJunkTitle = (episode: RemoteEpisodeInfo) => JUNK_TITLE_RE.test(episode.title || '');
  // A crosswalk to the wrong season of a franchise ships confidently complete
  // rows whose air dates predate this season's start by months. A generous
  // 45-day window tolerates pre-air screenings and recap episodes.
  const WRONG_ENTRY_WINDOW_MS = 45 * 24 * 60 * 60 * 1000;
  const isWrongEntry = (episode: RemoteEpisodeInfo) => {
    if (seasonStartAt == null || !episode.airDate) return false;
    const airTime = Date.parse(episode.airDate);
    return Number.isFinite(airTime) && airTime < seasonStartAt - WRONG_ENTRY_WINDOW_MS;
  };
  const partitionAniZip = (rows: RemoteEpisodeInfo[]) => {
    const { kept: nonShortRows } = dropInterleavedShortRows(rows);
    const lateExtras = findLateNumberedExtras(nonShortRows);
    const scoped = nonShortRows.filter((episode) => withinTitle(episode) && !isJunkTitle(episode) && !isWrongEntry(episode) && !lateExtras.has(episode));
    return {
      scoped,
      // Shorts and late-numbered extras count as junk so the merge below
      // refills those slots from the clean Kitsu/AniList sources (and Stage 6
      // triggers the Kitsu fallback).
      droppedJunk: rows.length - scoped.length,
      droppedWrong: rows.filter((episode) => withinTitle(episode) && isWrongEntry(episode)).length,
    };
  };
  // Mutable merge state shared by the progressive pushes.
  let rawRows: RemoteEpisodeInfo[] = [];
  let scopedAniZip: RemoteEpisodeInfo[] = [];
  let droppedJunk = 0;
  let droppedWrong = 0;
  let alternateEpisodes: RemoteEpisodeInfo[] = [];
  let alternateIncludesTvMaze = false;
  let lastPushedJson = '';
  // Set by the last payload build: a schedule slot we know aired (it has an
  // AniList airing time) but could not title. Signals the Kitsu fallback even
  // when the ani.zip rows themselves look complete — the mis-numbered-extra
  // fix leaves such slots titleless on purpose (Steins;Gate's OVA-as-ep-1).
  let lastBuiltDatedMissingTitle = false;
  const snapshotScore = (rows: RemoteEpisodeInfo[]) =>
    rows.reduce((acc, episode) => acc + (episode.title ? 2 : 0) + (episode.thumbnailUrl ? 1 : 0) + (episode.airDate ? 1 : 0), 0);
  // Monotonic state: a later snapshot must never roll back what the UI
  // already shows. ani.zip flaps — a slow first request can land as an empty
  // or shrunken snapshot AFTER a richer one was already pushed (observed:
  // the grid collapsed from "filled" back to placeholders mid-visit). An
  // equal-or-better snapshot wins outright; a degraded one only fills gaps
  // by episode number.
  const mergePartitionRows = (
    primary: RemoteEpisodeInfo[],
    fallback: RemoteEpisodeInfo[],
  ): RemoteEpisodeInfo[] => {
    const byNumber = new Map<number, RemoteEpisodeInfo>();
    for (const row of fallback) {
      byNumber.set(row.number, { ...row });
    }
    for (const row of primary) {
      const prev = byNumber.get(row.number);
      if (!prev) {
        byNumber.set(row.number, { ...row });
        continue;
      }
      const synopsis = row.synopsis ?? prev.synopsis;
      byNumber.set(row.number, {
        number: row.number,
        title: row.title || prev.title || null,
        ...(synopsis !== undefined ? { synopsis } : {}),
        thumbnailUrl: row.thumbnailUrl || prev.thumbnailUrl || null,
        airDate: row.airDate || prev.airDate || null,
        runtime: row.runtime ?? prev.runtime ?? null,
      });
    }
    return [...byNumber.values()].sort((a, b) => a.number - b.number);
  };

  const acceptPartition = (rows: RemoteEpisodeInfo[]) => {
    const incoming = partitionAniZip(rows);
    const currentScore = snapshotScore(scopedAniZip);
    const incomingScore = snapshotScore(incoming.scoped);
    if (scopedAniZip.length === 0 || incomingScore >= currentScore) {
      rawRows = rows;
      scopedAniZip = mergePartitionRows(incoming.scoped, scopedAniZip);
      ({ droppedJunk, droppedWrong } = incoming);
    } else {
      scopedAniZip = mergePartitionRows(scopedAniZip, incoming.scoped);
      droppedJunk = Math.max(droppedJunk, incoming.droppedJunk);
      droppedWrong = Math.max(droppedWrong, incoming.droppedWrong);
    }
  };

  const isAlternateCompatible = (rows: RemoteEpisodeInfo[], kitsuCount: number | null = null): boolean => {
    if (rows.length === 0) return false;
    const expectedCount = identity.episodeCount ?? aniListCount ?? (airedThrough == null && nextAiringAt == null && streamEpisodes.size > 0 ? streamEpisodes.size : null);
    if (expectedCount != null && kitsuCount != null && kitsuCount !== expectedCount) return false;
    // For a finished season, a shorter Kitsu list (e.g. Kitsu 3579's 14 S2-only
    // episodes vs AniList 4382's 28 chronological episodes) is a different cut
    // and must not overwrite slots 1..14.
    if (airedThrough == null && nextAiringAt == null && expectedCount != null && rows.length < expectedCount && (streamEpisodes.size >= expectedCount || scopedAniZip.length >= expectedCount)) {
      return false;
    }
    return true;
  };

  const isStreamRebroadcastMismatch = (usableAlternate: RemoteEpisodeInfo[]): boolean => {
    if (aniListCount == null || streamEpisodes.size <= aniListCount) return false;
    const refEp1 = scopedAniZip.find((e) => e.number === 1)?.title ?? usableAlternate.find((e) => e.number === 1)?.title ?? null;
    const streamEp1 = streamEpisodes.get(1)?.title ?? null;
    if (refEp1 && streamEp1 && normalizedSeriesTitle(refEp1) !== normalizedSeriesTitle(streamEp1)) {
      return true;
    }
    return false;
  };

  // Slot-based merge (Hayase-style): every slot 1..count renders; AniList
  // supplies the schedule spine and the planned count, ani.zip/Kitsu/streaming
  // enrich the slots. Rows resolve onto slots via resolveSlotRow — air dates
  // guard every assignment so franchise extras crosswalked as regular
  // episodes (Steins;Gate's OVA as ep 1) cannot hijack a slot, and one row
  // can never fill two.
  const buildCurrentPayload = (): RemoteEpisodesResult => {
    const aniZipCount = aniZipEpisodeCountCache.get(id) ?? null;
    const rowPool = [...scopedAniZip];
    const consumed = new Set<RemoteEpisodeInfo>();
    const usableAlternate = (alternateIncludesTvMaze || isAlternateCompatible(alternateEpisodes)) ? alternateEpisodes : [];
    const usableStream = isStreamRebroadcastMismatch(usableAlternate)
      ? new Map<number, { title: string | null; thumbnailUrl: string | null }>()
      : streamEpisodes;

    const slotCount = Math.max(
      aniListCount ?? 0,
      aniZipCount ?? 0,
      scopedAniZip.length > 0 ? scopedAniZip[scopedAniZip.length - 1].number : 0,
      usableAlternate.length > 0 ? usableAlternate[usableAlternate.length - 1].number : 0,
      scheduleByNumber.size > 0 ? Math.max(...scheduleByNumber.keys()) : 0,
      usableStream.size > 0 ? Math.max(...usableStream.keys()) : 0,
    );
    const mergedByNumber = new Map<number, RemoteEpisodeInfo>();
    let datedSlotMissingTitle = false;
    for (let number = 1; number <= slotCount; number += 1) {
      if (maxEpisode != null && number > maxEpisode) break;
      const row = resolveSlotRow(number, rowPool, consumed, scheduleByNumber);
      const alternate = usableAlternate.find((episode) => episode.number === number);
      const stream = usableStream.get(number);
      const slotTime = scheduleByNumber.get(number);
      const slotIso = slotTime != null ? new Date(slotTime).toISOString() : null;
      const title = [row?.title, alternate?.title, stream?.title]
        .find((candidate) => candidate && !isAnthologyShortTitle(candidate)) || null;
      // Nothing at all for this slot (ani.zip/Kitsu/streaming/schedule).
      if (!row && !alternate && !stream && !slotIso) continue;
      // Platform-only rows (streaming list without an ani.zip/Kitsu row) are
      // usually shorts the platform interleaved into the season listing.
      if (!row && !alternate && stream && JUNK_TITLE_RE.test(title || '')) continue;
      if (slotIso && !title) datedSlotMissingTitle = true;
      const synopsis = cleanEpisodeSynopsis(row?.synopsis) || cleanEpisodeSynopsis(alternate?.synopsis);
      mergedByNumber.set(number, {
        number,
        title,
        ...(synopsis ? { synopsis } : {}),
        thumbnailUrl: row?.thumbnailUrl || alternate?.thumbnailUrl || stream?.thumbnailUrl || null,
        airDate: row?.airDate || alternate?.airDate || slotIso,
        runtime: row?.runtime || alternate?.runtime || null,
      });
    }
    const sorted = Array.from(mergedByNumber.values())
      .filter((episode) => {
        if (hasAired(episode)) return true;
        // Keep the upcoming schedule: future-dated rows power the "airs in …"
        // labels on the detail page. Undated rows beyond the airing pointer
        // stay out (Kitsu pre-creates blanks; AniList's planned count is not a
        // schedule and would fake a full unaired season).
        if (!episode.airDate) return false;
        const airTime = Date.parse(episode.airDate);
        return Number.isFinite(airTime) && airTime > now;
      })
      .sort((a, b) => a.number - b.number);
    lastBuiltDatedMissingTitle = sorted.some((episode) => !!episode.airDate && !episode.title);

    // Series artwork travels with the same payload as the rows — a wrong-show
    // crosswalk poisons both, so only trust it when the rows are not poisoned.
    const artwork = resolveArtworkAndLogo();
    return {
      episodes: sorted,
      airedThrough,
      nextAiringAt,
      bannerUrl: artwork.bannerUrl,
      fallbackBannerUrl: artwork.fallbackBannerUrl,
      kitsuBannerUrl: artwork.kitsuBannerUrl,
      tvdbSeasonBannerUrl: artwork.tvdbSeasonBannerUrl,
      aniListBannerUrl,
      posterUrl: artwork.posterUrl,
      logoUrl: artwork.logoUrl,
      fallbackLogoUrl: artwork.fallbackLogoUrl,
    };
  };

  const resolveArtworkAndLogo = () => {
    const artworkTrusted = scopedAniZip.length > 0 || droppedWrong === 0;
    const liveArtwork = artworkTrusted ? artworkMemoryCache.get(id) ?? null : null;
    const ownFribb = lookupFribbIds(id);
    const relatedFribbImdb = relatedAnimeIds
      .map((relId) => lookupFribbIds(relId)?.imdbId)
      .find((candidate): candidate is string => !!candidate) ?? null;
    // Own IMDb ID powers Metahub series backdrops (never steal a prequel's IMDb ID
    // onto unmapped sequels/spinoffs like Edgerunners 2); franchise IMDb remains
    // allowed for shared ClearLogos.
    const ownImdbId = liveArtwork?.imdbId ?? cachedContext?.imdbId ?? ownFribb?.imdbId ?? null;
    const logoImdbId = ownImdbId ?? relatedFribbImdb ?? null;
    const rawCachedBanner = liveArtwork?.bannerUrl ?? cachedContext?.bannerUrl ?? null;
    const tvdbBannerUrl = rawCachedBanner && !rawCachedBanner.includes('images.metahub.space')
      ? rawCachedBanner
      : null;
    const metahubBgUrl = metahubBannerUrl(ownImdbId);
    const clearLogoUrl = liveArtwork?.clearLogoUrl ?? cachedContext?.clearLogoUrl ?? null;
    const metahubUrl = metahubLogoUrl(logoImdbId);
    const resolvedTvdbId = liveArtwork?.tvdbId ?? (ownFribb?.tvdbId != null ? String(ownFribb.tvdbId) : null);
    const tvdbSeasonBannerUrl = artworkTrusted
      ? getCachedTvdbSeasonBackground(resolvedTvdbId, liveArtwork?.tvdbSeason ?? null)
      : null;
    return {
      tvdbBannerUrl,
      bannerUrl: metahubBgUrl ?? tvdbBannerUrl ?? null,
      fallbackBannerUrl: metahubBgUrl && tvdbBannerUrl ? tvdbBannerUrl : null,
      kitsuBannerUrl: kitsuBannerUrl ?? null,
      tvdbSeasonBannerUrl,
      posterUrl: liveArtwork?.posterUrl ?? cachedContext?.posterUrl ?? null,
      imdbId: ownImdbId,
      tvdbId: resolvedTvdbId,
      tvdbSeason: liveArtwork?.tvdbSeason ?? null,
      clearLogoUrl,
      logoUrl: metahubUrl ?? clearLogoUrl ?? null,
      fallbackLogoUrl: metahubUrl && clearLogoUrl ? clearLogoUrl : null,
    };
  };

  const pushBest = () => {
    const payload = buildCurrentPayload();
    const json = JSON.stringify(payload);
    if (json === lastPushedJson) return;
    lastPushedJson = json;
    notify(payload);
  };

  // Stage 2 — the first ani.zip snapshot (or the hedge when it stalls).
  // Race the fast Kitsu seasonal banner fetch alongside it (up to 700ms) so
  // Stage 1 already carries seasonal Kitsu HD artwork when available.
  const zipOrHedge = await zipRace;
  let pendingZip: Promise<RemoteEpisodeInfo[]> | null = null;
  if (zipOrHedge.kind === 'zip') {
    acceptPartition(zipOrHedge.rows);
  } else {
    pendingZip = aniZipPromise;
  }
  if (kitsuBannerUrl === undefined) {
    const postZipKitsuId = kitsuIdMemoryCache.get(id) ?? null;
    if (postZipKitsuId) {
      await Promise.race([
        fetchKitsuSeriesBanner(postZipKitsuId).then((fetched) => { kitsuBannerUrl = fetched; }),
        new Promise((resolve) => setTimeout(resolve, 700)),
      ]);
    } else {
      await Promise.race([
        kitsuBannerTask,
        new Promise((resolve) => setTimeout(resolve, 700)),
      ]);
    }
  }
  pushBest();

  // Stage 3 — hedge: ani.zip is stalling, so fill the first visible page from
  // Kitsu right now (limit 20, offset 0 — one light request via the local ID
  // index) and push the moment it lands. ani.zip keeps running and enriches
  // the rest later.
  if (pendingZip) {
    const hedgeKitsuIdRaw = kitsuIdMemoryCache.get(id) ?? lookupFribbIds(id)?.kitsuId ?? null;
    const hedgeKitsuId = hedgeKitsuIdRaw == null ? null : String(hedgeKitsuIdRaw);
    if (hedgeKitsuId) {
      try {
        alternateEpisodes = (await fetchKitsuEpisodes(hedgeKitsuId, identity, 1, id)).filter(withinTitle);
        pushBest();
      } catch (err: any) {
        console.warn(`[Episodes] Kitsu hedge page failed for AniList ${id}:`, err?.message || err);
      }
    }
  }

  // Stage 4 — ani.zip whenever it lands on the hedge path: merged
  // monotonically (a degraded flap never rolls the grid back), pushed only
  // when it actually added something.
  if (pendingZip) {
    acceptPartition(await pendingZip);
    pushBest();
  }

  // ani.zip flaps between snapshots (verified live: complete, partial with a
  // freshly-aired episode untitled, a wrong-season crosswalk, empty). A
  // poisoned or partial NETWORK read is retried with the cache bypassed —
  // each attempt is a fresh roll, merged monotonically and pushed only when
  // it filled something. Complete cache-served reads do not retry; aged
  // incomplete caches get one bounded revalidation to heal empty cards.
  const shouldRevalidateIncomplete = serveSourceById.get(id) === 'cache'
    && !!aniZipCacheAtStart
    && Date.now() - aniZipCacheAtStart.fetchedAt >= INCOMPLETE_REVALIDATE_AFTER_MS
    && !snapshotComplete(aniZipCacheAtStart.episodes);
  if (serveSourceById.get(id) === 'network' || shouldRevalidateIncomplete) {
    // Network snapshots can be retried twice to ride out a provider flap;
    // cached partials get one refresh per view-open to avoid request storms.
    const maxAttempts = shouldRevalidateIncomplete ? 1 : 2;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const knownAired = airedThrough ?? scopedAniZip.length;
      const incomplete = scopedAniZip.length < knownAired ||
        scopedAniZip.some((episode) => episode.number <= knownAired && (!episode.title || !episode.thumbnailUrl));
      if (!incomplete && droppedWrong === 0) break;
      const beforeLen = scopedAniZip.length;
      const beforeScore = snapshotScore(scopedAniZip);
      const retried = await fetchAniZipMappings(id, { bypassCache: true });
      acceptPartition(retried);
      if (snapshotScore(scopedAniZip) <= beforeScore && scopedAniZip.length === beforeLen) break;
      pushBest();
    }
  }

  // Stage 6 — full Kitsu fallback (memory/disk cached) when the rows are
  // incomplete. Kitsu paginates 20 episodes per request — a 170-episode
  // season costs up to 9 sequential calls, so the result is cached and never
  // refetched per view open.
  const kitsuIdRaw = kitsuIdMemoryCache.get(id) ?? lookupFribbIds(id)?.kitsuId ?? null;
  const kitsuId = kitsuIdRaw == null ? null : String(kitsuIdRaw);
  if (kitsuId && (scopedAniZip.length === 0 || droppedJunk > 0 || droppedWrong > 0 || lastBuiltDatedMissingTitle || scopedAniZip.some((episode) => !episode.title || !episode.thumbnailUrl))) {
    const cachedKitsu = kitsuEpisodesMemoryCache.get(kitsuId) ?? readKitsuEpisodesCache(kitsuId);
    const cachedWithin = cachedKitsu ? cachedKitsu.episodes.filter(withinTitle) : [];
    if (cachedKitsu && kitsuCacheFresh(cachedKitsu.fetchedAt, cachedKitsu.episodes)) {
      kitsuEpisodesMemoryCache.set(kitsuId, cachedKitsu);
      if (isAlternateCompatible(cachedWithin, cachedKitsu.episodeCount)) {
        alternateEpisodes = cachedWithin;
        pushBest();
      }
    } else {
      try {
        const full = (await fetchKitsuEpisodes(kitsuId, identity, 20, id)).filter(withinTitle);
        if (full.length > 0 && isAlternateCompatible(full, identity.episodeCount)) {
          alternateEpisodes = full;
          const kitsuCacheEntry = { episodes: full, fetchedAt: Date.now(), episodeCount: identity.episodeCount };
          kitsuEpisodesMemoryCache.set(kitsuId, kitsuCacheEntry);
          writeKitsuEpisodesCache(kitsuId, full, identity.episodeCount);
          pushBest();
        }
      } catch (err: any) {
        console.warn(`[Episodes] Kitsu fallback failed for AniList ${id} (Kitsu ${kitsuId}):`, err?.message || err);
      }
    }
  }

  // Stage 7 — Parent AniDB specials fallback for unmapped child spin-offs
  // (e.g. bundled weekly omake shorts) whose metadata lives on the PARENT
  // entry under `S1..Sk` rather than their own AniList ID.
  const needsParentSpecials = parentAnimeIds.length > 0
    && alternateEpisodes.length === 0
    && (
      scopedAniZip.length === 0
      || (
        serveSourceById.get(id) !== 'network'
        && (
          lastBuiltDatedMissingTitle
          || scopedAniZip.some((episode) => hasAired(episode) && (!episode.title || !episode.thumbnailUrl))
        )
      )
    );
  if (needsParentSpecials) {
    for (const parentId of parentAnimeIds) {
      const parentSpecials = await fetchAniZipSpecialEpisodes(parentId, { bypassCache: scopedAniZip.length > 0 });
      const matched = matchParentSpecialsForChild(parentSpecials, {
        episodeCount: identity.episodeCount ?? aniListCount,
        scheduleByNumber,
        seasonStartAt,
      }).filter(withinTitle);
      if (matched.length > 0) {
        alternateEpisodes = matched;
        pushBest();
        break;
      }
    }
  }

  await fribbPromise;

  // Stage 8 — TVMaze fallback for titles/previews when ani.zip, Kitsu, and
  // streaming episodes still leave aired slots missing or untitled (e.g.
  // freshly premiered Netflix/ONA batch drops not yet crosswalked to AniDB).
  const beforeTvMaze = buildCurrentPayload();
  const expectedAiredCount = airedThrough ?? maxEpisode;
  const needsTvMaze =
    airedThrough !== 0 &&
    (beforeTvMaze.episodes.length === 0 ||
      (expectedAiredCount != null && beforeTvMaze.episodes.filter(hasAired).length < expectedAiredCount) ||
      beforeTvMaze.episodes.some((episode) => hasAired(episode) && (!episode.title || !episode.thumbnailUrl)));
  if (needsTvMaze) {
    const preArtwork = resolveArtworkAndLogo();
    if (identity.titles.length > 0 || preArtwork.imdbId || preArtwork.tvdbId) {
      const tvMazeRows = (
        await fetchTvMazeEpisodes(id, {
          titles: identity.titles,
          episodeCount: maxEpisode,
          season: identity.season,
          seasonStartAt,
          imdbId: preArtwork.imdbId,
          tvdbId: preArtwork.tvdbId,
        })
      ).filter(withinTitle);
      if (tvMazeRows.length > 0) {
        const baseAlternate = isAlternateCompatible(alternateEpisodes) ? alternateEpisodes : [];
        const mergedByNumber = new Map<number, RemoteEpisodeInfo>(
          baseAlternate.map((ep) => [ep.number, { ...ep }]),
        );
        for (const tvEp of tvMazeRows) {
          const existing = mergedByNumber.get(tvEp.number);
          if (existing) {
            const synopsis = cleanEpisodeSynopsis(existing.synopsis) || cleanEpisodeSynopsis(tvEp.synopsis);
            mergedByNumber.set(tvEp.number, {
              number: existing.number,
              title: existing.title || tvEp.title,
              ...(synopsis ? { synopsis } : {}),
              thumbnailUrl: existing.thumbnailUrl || tvEp.thumbnailUrl,
              airDate: existing.airDate || tvEp.airDate,
              runtime: existing.runtime || tvEp.runtime,
            });
          } else {
            mergedByNumber.set(tvEp.number, tvEp);
          }
        }
        alternateEpisodes = Array.from(mergedByNumber.values()).sort((a, b) => a.number - b.number);
        alternateIncludesTvMaze = true;
        pushBest();
      }
    }
  }

  await kitsuBannerTask;
  if (kitsuBannerUrl === undefined) {
    const finalKitsuId = kitsuIdMemoryCache.get(id) ?? (lookupFribbIds(id)?.kitsuId != null ? String(lookupFribbIds(id)!.kitsuId) : null);
    if (finalKitsuId) {
      kitsuBannerUrl = await fetchKitsuSeriesBanner(finalKitsuId);
    }
  }
  const resolvedArtwork = resolveArtworkAndLogo();
  const final = buildCurrentPayload();
  if (final.episodes.length > 0) {
    // Preserve the age of an incomplete cache across opens; otherwise writing
    // the merged fallback rows with a fresh timestamp could postpone its
    // bounded revalidation indefinitely.
    const fetchedAt = serveSourceById.get(id) === 'cache' && !snapshotComplete(final.episodes)
      ? aniZipCacheAtStart?.fetchedAt ?? Date.now()
      : Date.now();
    // Only the FINAL merged snapshot is persisted as the ani.zip rows cache —
    // intermediate progressive payloads (Kitsu page 1 alone etc.) must not
    // pin an incomplete list for its TTL.
    const existingDisk = readDiskCache(id);
    const preservedSpecials = memoryCache.get(id)?.specialEpisodes ?? existingDisk?.specialEpisodes ?? [];
    memoryCache.set(id, { episodes: final.episodes, specialEpisodes: preservedSpecials, fetchedAt, nextAiringAt });
    try {
      fs.writeFileSync(
        path.join(storage.getMetadataCacheDir(), `anizip_${id}.json`),
        JSON.stringify({
          anilistId: id,
          fetchedAt,
          normalizerVersion: serveSourceById.get(id) === 'cache'
            ? (existingDisk?.normalizerVersion ?? 0)
            : ANI_ZIP_CACHE_NORMALIZER_VERSION,
          kitsuId: kitsuId ?? null,
          tvdbId: resolvedArtwork.tvdbId ?? null,
          tvdbSeason: resolvedArtwork.tvdbSeason ?? null,
          episodeCount: maxEpisode,
          nextAiringAt,
          bannerUrl: resolvedArtwork.tvdbBannerUrl ?? null,
          posterUrl: final.posterUrl ?? null,
          clearLogoUrl: resolvedArtwork.clearLogoUrl ?? null,
          imdbId: resolvedArtwork.imdbId ?? null,
          episodes: final.episodes,
          specialEpisodes: preservedSpecials,
        }, null, 2),
        'utf-8',
      );
    } catch {}
  }
  writeAiringContext(id, {
    airedThrough,
    nextAiringAt,
    seasonStartAt,
    bannerUrl: resolvedArtwork.tvdbBannerUrl,
    kitsuBannerUrl: kitsuBannerUrl ?? null,
    aniListBannerUrl,
    posterUrl: final.posterUrl,
    clearLogoUrl: resolvedArtwork.clearLogoUrl,
    imdbId: resolvedArtwork.imdbId,
    relatedAnimeIds,
    parentAnimeIds,
    identityTitles: identity.titles,
    identitySeason: identity.season,
    identityEpisodeCount: identity.episodeCount,
    streamEpisodes: contextFailed
      ? cachedContext?.streamEpisodes ?? null
      : [...streamEpisodes].map(([number, episode]) => ({ number, ...episode })),
    schedule: [...scheduleByNumber].map(([episode, airingAt]) => ({ episode, airingAt })),
  });
  pushBest();
  return final;
}

export interface HeroBannerSources {
  bannerUrl: string | null;
  fallbackBannerUrl: string | null;
  kitsuBannerUrl: string | null;
  tvdbSeasonBannerUrl: string | null;
  aniListBannerUrl: string | null;
  posterUrl: string | null;
  logoUrl?: string | null;
  fallbackLogoUrl?: string | null;
}

const HERO_BANNERS_CACHE_FILE = 'hero_banners_v3.json';
let heroBannersDiskMemory: Record<string, string> | null = null;
let heroBannersLoadedDir: string | null = null;

function heroBannersCachePath(): string {
  return path.join(storage.getMetadataCacheDir(), HERO_BANNERS_CACHE_FILE);
}

/** Reads the persisted anilistId -> winning hero banner map from disk (<1 ms after first load). */
export function readCachedHeroBanners(): Record<string, string> {
  const dir = storage.getMetadataCacheDir();
  if (heroBannersDiskMemory && heroBannersLoadedDir === dir) return heroBannersDiskMemory;
  const loaded: Record<string, string> = {};
  try {
    const file = heroBannersCachePath();
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (/^\d+$/.test(k) && typeof v === 'string' && v.startsWith('http')) {
            loaded[k] = v;
          }
        }
      }
    }
  } catch {}
  heroBannersDiskMemory = loaded;
  heroBannersLoadedDir = dir;
  return loaded;
}

/** Persists a canonical resolved hero banner URL for an anime ID so restarts render in 0 ms. */
export function saveCachedHeroBanner(anilistId: number, bannerUrl: string): void {
  const id = Math.trunc(Number(anilistId));
  if (!Number.isFinite(id) || id <= 0) return;
  if (typeof bannerUrl !== 'string' || !bannerUrl.startsWith('http')) return;
  const map = readCachedHeroBanners();
  if (map[String(id)] === bannerUrl) return;
  map[String(id)] = bannerUrl;
  try {
    fs.writeFileSync(heroBannersCachePath(), JSON.stringify(map, null, 2), 'utf-8');
  } catch {}
}

/** Clears persisted and in-memory hero banner & TVDB season backdrop caches. */
export function clearCachedHeroBanners(): { clearedEntries: number } {
  const existing = readCachedHeroBanners();
  const clearedEntries = Object.keys(existing).length;
  heroBannersDiskMemory = {};
  heroBannersLoadedDir = storage.getMetadataCacheDir();
  tvdbSeasonDiskMemory = null;
  tvdbSeasonLoadedDir = null;
  try {
    const heroFile = heroBannersCachePath();
    if (fs.existsSync(heroFile)) fs.unlinkSync(heroFile);
    const legacyHeroFile = path.join(storage.getMetadataCacheDir(), 'hero_banners_v2.json');
    if (fs.existsSync(legacyHeroFile)) fs.unlinkSync(legacyHeroFile);
  } catch {}
  try {
    const tvdbFile = tvdbSeasonCachePath();
    if (fs.existsSync(tvdbFile)) fs.unlinkSync(tvdbFile);
  } catch {}
  return { clearedEntries };
}

const TVDB_SEASON_CACHE_FILE = 'tvdb_season_cache_v1.json';
const TVDB_WEB_TIMEOUT_MS = 2800;
const TVDB_SEASON_TTL_MS = 7 * 24 * 60 * 60 * 1000;

interface TvdbSeasonDiskCache {
  seasonsByAniId: Record<string, { tvdbId: string | null; tvdbSeason: number | null; fetchedAt: number }>;
  slugsByTvdbId: Record<string, { slugUrl: string | null; fetchedAt: number }>;
  bgBySeasonKey: Record<string, { url: string | null; fetchedAt: number }>;
}

let tvdbSeasonDiskMemory: TvdbSeasonDiskCache | null = null;
let tvdbSeasonLoadedDir: string | null = null;
const tvdbSlugInFlight = new Map<string, Promise<string | null>>();
const tvdbSeasonBgInFlight = new Map<string, Promise<string | null>>();
const aniZipSeasonMetaInFlight = new Map<number, Promise<{ tvdbId: string | null; tvdbSeason: number | null }>>();

function tvdbSeasonCachePath(): string {
  return path.join(storage.getMetadataCacheDir(), TVDB_SEASON_CACHE_FILE);
}

function readTvdbSeasonDiskCache(): TvdbSeasonDiskCache {
  const dir = storage.getMetadataCacheDir();
  if (tvdbSeasonDiskMemory && tvdbSeasonLoadedDir === dir) return tvdbSeasonDiskMemory;
  const empty: TvdbSeasonDiskCache = { seasonsByAniId: {}, slugsByTvdbId: {}, bgBySeasonKey: {} };
  try {
    const file = tvdbSeasonCachePath();
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
      if (parsed && typeof parsed === 'object') {
        if (parsed.seasonsByAniId && typeof parsed.seasonsByAniId === 'object') empty.seasonsByAniId = parsed.seasonsByAniId;
        if (parsed.slugsByTvdbId && typeof parsed.slugsByTvdbId === 'object') empty.slugsByTvdbId = parsed.slugsByTvdbId;
        if (parsed.bgBySeasonKey && typeof parsed.bgBySeasonKey === 'object') empty.bgBySeasonKey = parsed.bgBySeasonKey;
      }
    }
  } catch {}
  tvdbSeasonDiskMemory = empty;
  tvdbSeasonLoadedDir = dir;
  return empty;
}

function writeTvdbSeasonDiskCache(cache: TvdbSeasonDiskCache): void {
  try {
    fs.writeFileSync(tvdbSeasonCachePath(), JSON.stringify(cache, null, 2), 'utf-8');
  } catch {}
}

function getCachedTvdbSeasonBackground(tvdbId: string | null | undefined, tvdbSeason: number | null | undefined): string | null {
  if (!tvdbId || tvdbSeason == null || !Number.isInteger(tvdbSeason) || tvdbSeason <= 0) return null;
  const entry = readTvdbSeasonDiskCache().bgBySeasonKey[`${tvdbId}:${tvdbSeason}`];
  if (!entry || Date.now() - entry.fetchedAt >= TVDB_SEASON_TTL_MS) return null;
  return typeof entry.url === 'string' && entry.url ? entry.url : null;
}

async function fetchAniZipTvdbSeasonMeta(anilistId: number): Promise<{ tvdbId: string | null; tvdbSeason: number | null }> {
  const existing = aniZipSeasonMetaInFlight.get(anilistId);
  if (existing) return existing;
  const task = (async () => {
    try {
      const res = await fetch(`${ANIZIP_ENDPOINT}?anilist_id=${anilistId}`, {
        headers: { Accept: 'application/json', 'User-Agent': 'AnimeMediaCenter/1.0' },
        signal: AbortSignal.timeout(1500),
      });
      if (!res.ok) return { tvdbId: null, tvdbSeason: null };
      let json: any = await res.json();
      if (typeof json === 'string') {
        try { json = JSON.parse(json); } catch {}
      }
      const tvdbId = extractTvdbId(json?.mappings?.thetvdb_id);
      const tvdbSeason = extractTvdbSeasonNumber(json);
      const cache = readTvdbSeasonDiskCache();
      cache.seasonsByAniId[String(anilistId)] = { tvdbId, tvdbSeason, fetchedAt: Date.now() };
      writeTvdbSeasonDiskCache(cache);
      artworkMemoryCache.set(
        anilistId,
        mergeArtwork(normalizeArtwork(json?.images, json?.mappings, tvdbSeason), artworkMemoryCache.get(anilistId)),
      );
      return { tvdbId, tvdbSeason };
    } catch {
      return { tvdbId: null, tvdbSeason: null };
    } finally {
      aniZipSeasonMetaInFlight.delete(anilistId);
    }
  })();
  aniZipSeasonMetaInFlight.set(anilistId, task);
  return task;
}

async function resolveTvdbSeriesUrl(tvdbId: string): Promise<string | null> {
  const cache = readTvdbSeasonDiskCache();
  const cached = cache.slugsByTvdbId[tvdbId];
  if (cached && Date.now() - cached.fetchedAt < TVDB_SEASON_TTL_MS) {
    return cached.slugUrl;
  }
  const existing = tvdbSlugInFlight.get(tvdbId);
  if (existing) return existing;

  const task = (async () => {
    try {
      const res = await fetch(`https://thetvdb.com/dereferrer/series/${encodeURIComponent(tvdbId)}`, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
        redirect: 'follow',
        signal: AbortSignal.timeout(TVDB_WEB_TIMEOUT_MS),
      });
      if (res.status === 404) {
        const nextCache = readTvdbSeasonDiskCache();
        nextCache.slugsByTvdbId[tvdbId] = { slugUrl: null, fetchedAt: Date.now() };
        writeTvdbSeasonDiskCache(nextCache);
        return null;
      }
      if (!res.ok || !res.url || !res.url.includes('/series/')) return null;
      const slugUrl = res.url.split('#')[0].split('?')[0].replace(/\/+$/, '');
      const nextCache = readTvdbSeasonDiskCache();
      nextCache.slugsByTvdbId[tvdbId] = { slugUrl, fetchedAt: Date.now() };
      writeTvdbSeasonDiskCache(nextCache);
      return slugUrl;
    } catch {
      return null;
    } finally {
      tvdbSlugInFlight.delete(tvdbId);
    }
  })();
  tvdbSlugInFlight.set(tvdbId, task);
  return task;
}

async function fetchTvdbSeasonBackground(tvdbId: string, tvdbSeason: number): Promise<string | null> {
  const key = `${tvdbId}:${tvdbSeason}`;
  const cache = readTvdbSeasonDiskCache();
  const cached = cache.bgBySeasonKey[key];
  if (cached && Date.now() - cached.fetchedAt < TVDB_SEASON_TTL_MS) {
    return cached.url;
  }
  const existing = tvdbSeasonBgInFlight.get(key);
  if (existing) return existing;

  const task = (async () => {
    try {
      const seriesUrl = await resolveTvdbSeriesUrl(tvdbId);
      if (!seriesUrl) return null;
      const res = await fetch(`${seriesUrl}/seasons/official/${tvdbSeason}`, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
        signal: AbortSignal.timeout(TVDB_WEB_TIMEOUT_MS),
      });
      if (!res.ok && res.status !== 404) return null;
      const url = res.ok ? (parseTvdbSeasonBackgrounds(await res.text())[0] ?? null) : null;
      const nextCache = readTvdbSeasonDiskCache();
      nextCache.bgBySeasonKey[key] = { url, fetchedAt: Date.now() };
      writeTvdbSeasonDiskCache(nextCache);
      return url;
    } catch {
      return null;
    } finally {
      tvdbSeasonBgInFlight.delete(key);
    }
  })();
  tvdbSeasonBgInFlight.set(key, task);
  return task;
}

/**
 * Fast artwork-only resolver (<200 ms cold, 0 ms cached) used by Home and Detail
 * banners without waiting behind AniList rate-limited context queues or
 * multi-page episode fetches.
 */
export async function getFastHeroBannerSources(anilistId: number): Promise<HeroBannerSources> {
  const id = Math.trunc(Number(anilistId));
  if (!Number.isFinite(id) || id <= 0) {
    return {
      bannerUrl: null,
      fallbackBannerUrl: null,
      kitsuBannerUrl: null,
      tvdbSeasonBannerUrl: null,
      aniListBannerUrl: null,
      posterUrl: null,
      logoUrl: null,
      fallbackLogoUrl: null,
    };
  }

  readDiskCache(id);
  const cachedContext = readAiringContext(id);
  if (!artworkMemoryCache.get(id)?.imdbId) {
    try { await getFribbIndex(); } catch {}
  }

  const memArt = artworkMemoryCache.get(id) ?? null;
  const fribb = lookupFribbIds(id);
  const ownImdbId = memArt?.imdbId ?? cachedContext?.imdbId ?? fribb?.imdbId ?? null;
  let tvdbBannerUrl = (memArt?.bannerUrl && !memArt.bannerUrl.includes('images.metahub.space') ? memArt.bannerUrl : null)
    ?? (cachedContext?.bannerUrl && !cachedContext.bannerUrl.includes('images.metahub.space') ? cachedContext.bannerUrl : null)
    ?? null;
  let kitsuBannerUrl = cachedContext?.kitsuBannerUrl;
  const aniListBannerUrl = cachedContext?.aniListBannerUrl ?? null;
  const kitsuId = kitsuIdMemoryCache.get(id) ?? (fribb?.kitsuId != null ? String(fribb.kitsuId) : null);

  const tvdbCache = readTvdbSeasonDiskCache();
  const cachedSeasonEntry = tvdbCache.seasonsByAniId[String(id)];
  const freshSeasonMeta = cachedSeasonEntry && Date.now() - cachedSeasonEntry.fetchedAt < TVDB_SEASON_TTL_MS
    ? cachedSeasonEntry
    : null;
  let resolvedTvdbId = memArt?.tvdbId ?? freshSeasonMeta?.tvdbId ?? (fribb?.tvdbId != null ? String(fribb.tvdbId) : null);
  let resolvedTvdbSeason = memArt?.tvdbSeason ?? freshSeasonMeta?.tvdbSeason ?? null;

  const kitsuTask = kitsuBannerUrl === undefined && kitsuId
    ? fetchKitsuSeriesBanner(kitsuId).then((url) => { kitsuBannerUrl = url; }).catch(() => { kitsuBannerUrl = null; })
    : Promise.resolve();

  // Only hit ani.zip on cold cache (or when upgraded anizip cache has no tvdbSeason yet).
  const needsLogoLookup = !ownImdbId && !memArt?.clearLogoUrl && !cachedContext?.clearLogoUrl;
  let aniZipRaceTimer: ReturnType<typeof setTimeout> | null = null;
  const aniZipTask = ((!tvdbBannerUrl && !ownImdbId) || needsLogoLookup)
    ? Promise.race([
        fetchAniZipMappings(id).catch(() => []),
        new Promise<never>((resolve) => {
          aniZipRaceTimer = setTimeout(() => resolve([] as never), 2500);
          aniZipRaceTimer.unref?.();
        }),
      ]).finally(() => {
        if (aniZipRaceTimer) clearTimeout(aniZipRaceTimer);
      })
    : resolvedTvdbSeason == null && !freshSeasonMeta
      ? fetchAniZipTvdbSeasonMeta(id).then((meta) => {
          if (!resolvedTvdbId && meta.tvdbId) resolvedTvdbId = meta.tvdbId;
          if (resolvedTvdbSeason == null && meta.tvdbSeason != null) resolvedTvdbSeason = meta.tvdbSeason;
        })
      : Promise.resolve();

  await Promise.all([kitsuTask, aniZipTask]);

  const refreshedMem = artworkMemoryCache.get(id) ?? null;
  const finalImdbId = ownImdbId ?? refreshedMem?.imdbId ?? null;
  if (!tvdbBannerUrl && refreshedMem?.bannerUrl && !refreshedMem.bannerUrl.includes('images.metahub.space')) {
    tvdbBannerUrl = refreshedMem.bannerUrl;
  }
  if (!resolvedTvdbId) {
    resolvedTvdbId = refreshedMem?.tvdbId ?? (lookupFribbIds(id)?.tvdbId != null ? String(lookupFribbIds(id)!.tvdbId) : null);
  }
  if (resolvedTvdbSeason == null && refreshedMem?.tvdbSeason != null) {
    resolvedTvdbSeason = refreshedMem.tvdbSeason;
  }
  if (kitsuBannerUrl === undefined) {
    const postKitsuId = kitsuIdMemoryCache.get(id) ?? (lookupFribbIds(id)?.kitsuId != null ? String(lookupFribbIds(id)!.kitsuId) : null);
    if (postKitsuId) {
      kitsuBannerUrl = await fetchKitsuSeriesBanner(postKitsuId).catch(() => null);
    }
  }

  let tvdbSeasonBannerUrl: string | null = null;
  if (resolvedTvdbId && resolvedTvdbSeason != null && resolvedTvdbSeason > 0) {
    let seasonBgTimer: ReturnType<typeof setTimeout> | null = null;
    tvdbSeasonBannerUrl = await Promise.race([
      fetchTvdbSeasonBackground(resolvedTvdbId, resolvedTvdbSeason),
      new Promise<null>((resolve) => {
        seasonBgTimer = setTimeout(() => resolve(null), 1800);
        seasonBgTimer.unref?.();
      }),
    ]).finally(() => {
      if (seasonBgTimer) clearTimeout(seasonBgTimer);
    });
  }

  const metahubBgUrl = metahubBannerUrl(finalImdbId);
  const relatedFribbImdb = (cachedContext?.relatedAnimeIds || [])
    .map((relId) => lookupFribbIds(relId)?.imdbId)
    .find((candidate): candidate is string => !!candidate) ?? null;
  const logoImdbId = finalImdbId ?? relatedFribbImdb ?? null;
  const clearLogoUrl = refreshedMem?.clearLogoUrl ?? cachedContext?.clearLogoUrl ?? null;
  const metahubLogo = metahubLogoUrl(logoImdbId);

  return {
    bannerUrl: metahubBgUrl ?? tvdbBannerUrl ?? null,
    fallbackBannerUrl: metahubBgUrl && tvdbBannerUrl ? tvdbBannerUrl : null,
    kitsuBannerUrl: kitsuBannerUrl ?? null,
    tvdbSeasonBannerUrl,
    aniListBannerUrl,
    posterUrl: refreshedMem?.posterUrl ?? cachedContext?.posterUrl ?? null,
    logoUrl: metahubLogo ?? clearLogoUrl ?? null,
    fallbackLogoUrl: metahubLogo && clearLogoUrl ? clearLogoUrl : null,
  };
}
