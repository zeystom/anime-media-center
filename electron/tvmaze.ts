/**
 * Fallback episode metadata provider backed by the keyless TVMaze API.
 *
 * Used when ani.zip has not yet mapped an AniList entry (e.g., new Netflix/ONA
 * batch releases or freshly premiered shows) and Kitsu only has blank rows.
 * Zero Electron dependencies so it can be imported and tested directly in Node.
 */

export interface TvMazeEpisodeRecord {
  number: number;
  title: string | null;
  synopsis?: string | null;
  thumbnailUrl: string | null;
  airDate: string | null;
  runtime: number | null;
}

export interface TvMazeLookupContext {
  titles: string[];
  episodeCount: number | null;
  season: number | null;
  seasonStartAt: number | null;
  imdbId?: string | null;
  tvdbId?: string | null;
}

const TVMAZE_BASE_URL = 'https://api.tvmaze.com';
const REQUEST_TIMEOUT_MS = 8000;
const IMDB_LOOKUP_TIMEOUT_MS = 5000;
const IMDB_LOOKUP_TTL_MS = 24 * 60 * 60 * 1000;
const COMPLETE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const INCOMPLETE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const DATE_WINDOW_MS = 45 * 24 * 60 * 60 * 1000;
const COUR_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const PREMIERE_AFTER_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

interface CacheEntry {
  episodes: TvMazeEpisodeRecord[];
  fetchedAt: number;
}

export interface TvMazeImdbContext {
  imdbId: string;
  season: number;
}

const memoryCache = new Map<number, CacheEntry>();
const inFlightRequests = new Map<number, Promise<TvMazeEpisodeRecord[]>>();
const resolvedShowMetaByAnilistId = new Map<number, TvMazeImdbContext>();
const imdbLookupCache = new Map<string, { value: TvMazeImdbContext | null; fetchedAt: number }>();
const imdbLookupInFlight = new Map<string, Promise<TvMazeImdbContext | null>>();

export function normalizeTvMazeTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const title = value.trim();
  if (!title) return null;
  if (/[\u3040-\u30ff\u3400-\u9fff]/u.test(title)) return null;
  if (/^Episode\s+\d+$/i.test(title) || /^(?:TBA|TBD)$/i.test(title)) return null;
  return title;
}

export function cleanTvMazeSynopsis(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || null;
}

function stripTrailingSeasonSuffix(title: string): string {
  return title
    .replace(/(?:[:\-–—]\s*|\s+)(?:season\s*\d+|\d+(?:st|nd|rd|th)\s+season|part\s*\d+)\s*$/i, '')
    .trim();
}

function normalizeForComparison(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

export function isTvMazeCandidateMatch(
  show: any,
  context: Pick<TvMazeLookupContext, 'titles' | 'season' | 'seasonStartAt'>,
): boolean {
  if (!show || typeof show !== 'object') return false;
  const isAnimeLike =
    show.type === 'Animation' ||
    (Array.isArray(show.genres) && show.genres.includes('Anime')) ||
    show.language === 'Japanese';
  if (!isAnimeLike) return false;

  const showNameNorm = normalizeForComparison(show.name);
  if (!showNameNorm) return false;

  const candidateNorms = new Set<string>();
  for (const title of context.titles || []) {
    if (typeof title !== 'string') continue;
    const rawNorm = normalizeForComparison(title);
    if (rawNorm) candidateNorms.add(rawNorm);
    const strippedNorm = normalizeForComparison(stripTrailingSeasonSuffix(title));
    if (strippedNorm) candidateNorms.add(strippedNorm);
  }

  let titleMatched = false;
  for (const candidate of candidateNorms) {
    if (
      candidate === showNameNorm ||
      (candidate.length >= 10 &&
        showNameNorm.length >= 10 &&
        (candidate.includes(showNameNorm) || showNameNorm.includes(candidate)))
    ) {
      titleMatched = true;
      break;
    }
  }
  if (!titleMatched) return false;

  if (
    context.seasonStartAt != null &&
    (context.season == null || context.season === 1) &&
    typeof show.premiered === 'string' &&
    show.premiered.trim()
  ) {
    const premieredAt = Date.parse(show.premiered);
    if (Number.isFinite(premieredAt) && premieredAt - context.seasonStartAt > PREMIERE_AFTER_WINDOW_MS) {
      return false;
    }
  }

  return true;
}

function parseEpisodeAirMs(ep: any): number | null {
  const raw = ep?.airstamp || ep?.airdate;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

export function selectTvMazeSeasonEpisodes(
  rawEpisodes: any[],
  context: Pick<TvMazeLookupContext, 'episodeCount' | 'season' | 'seasonStartAt'>,
): TvMazeEpisodeRecord[] {
  if (!Array.isArray(rawEpisodes) || rawEpisodes.length === 0) return [];

  const bySeason = new Map<number, any[]>();
  for (const ep of rawEpisodes) {
    if (!ep || typeof ep !== 'object') continue;
    const season = Number(ep.season);
    const number = Number(ep.number);
    if (!Number.isInteger(season) || season <= 0) continue;
    if (!Number.isInteger(number) || number <= 0) continue;
    if (ep.type != null && ep.type !== 'regular') continue;
    const list = bySeason.get(season);
    if (list) list.push(ep);
    else bySeason.set(season, [ep]);
  }

  if (bySeason.size === 0) return [];
  for (const eps of bySeason.values()) {
    eps.sort((a, b) => Number(a.number) - Number(b.number));
  }

  let selectedRaw: any[] = [];
  let renumberFromOne = false;

  if (context.seasonStartAt != null) {
    const firstEpMatches: { season: number; eps: any[]; diff: number }[] = [];
    for (const [season, eps] of bySeason) {
      const firstAir = parseEpisodeAirMs(eps[0]);
      if (firstAir == null) continue;
      const diff = Math.abs(firstAir - context.seasonStartAt);
      if (diff <= DATE_WINDOW_MS) {
        firstEpMatches.push({ season, eps, diff });
      }
    }

    if (firstEpMatches.length > 0) {
      const exactSeason =
        context.season != null
          ? firstEpMatches.find((m) => m.season === context.season)
          : undefined;
      if (exactSeason) {
        selectedRaw = exactSeason.eps;
      } else {
        firstEpMatches.sort((a, b) => a.diff - b.diff);
        selectedRaw = firstEpMatches[0].eps;
      }
    } else {
      // Split-cour inside a single TVMaze season: find the episode matching
      // the cour start date and renumber 1..N from there.
      const courMatches: { season: number; eps: any[]; idx: number; diff: number }[] = [];
      for (const [season, eps] of bySeason) {
        for (let idx = 1; idx < eps.length; idx += 1) {
          const airMs = parseEpisodeAirMs(eps[idx]);
          if (airMs == null) continue;
          const diff = Math.abs(airMs - context.seasonStartAt);
          if (diff > COUR_WINDOW_MS) continue;
          if (
            context.episodeCount != null &&
            eps.length - idx < Math.ceil(context.episodeCount * 0.5)
          ) {
            continue;
          }
          courMatches.push({ season, eps, idx, diff });
        }
      }

      if (courMatches.length === 0) return [];
      const exactSeason =
        context.season != null
          ? courMatches.find((m) => m.season === context.season)
          : undefined;
      const chosen = exactSeason ?? courMatches.sort((a, b) => a.diff - b.diff)[0];
      const sliceEnd =
        context.episodeCount != null ? chosen.idx + context.episodeCount : undefined;
      selectedRaw = chosen.eps.slice(chosen.idx, sliceEnd);
      renumberFromOne = true;
    }
  } else {
    if (context.season != null) {
      selectedRaw = bySeason.get(context.season) || [];
    } else if (bySeason.size === 1) {
      selectedRaw = bySeason.values().next().value || [];
    } else {
      return [];
    }
  }

  if (selectedRaw.length === 0) return [];

  const now = Date.now();
  const mapped: TvMazeEpisodeRecord[] = [];
  for (let i = 0; i < selectedRaw.length; i += 1) {
    const ep = selectedRaw[i];
    const number = renumberFromOne ? i + 1 : Number(ep.number);
    if (!Number.isInteger(number) || number <= 0) continue;
    if (context.episodeCount != null && number > context.episodeCount) continue;

    const title = normalizeTvMazeTitle(ep.name);
    const synopsis = cleanTvMazeSynopsis(ep.summary);
    const thumbnailUrl =
      typeof ep.image?.original === 'string' && ep.image.original
        ? ep.image.original
        : typeof ep.image?.medium === 'string' && ep.image.medium
          ? ep.image.medium
          : null;
    const airDate =
      typeof ep.airstamp === 'string' && ep.airstamp
        ? ep.airstamp
        : typeof ep.airdate === 'string' && ep.airdate
          ? ep.airdate
          : null;
    const airMs = airDate ? Date.parse(airDate) : Number.NaN;
    const aired = Number.isFinite(airMs) && airMs <= now;
    if (!title && !thumbnailUrl && !aired) continue;

    const runtime = Number.isInteger(ep.runtime) && ep.runtime > 0 ? ep.runtime : null;
    mapped.push({
      number,
      title,
      ...(synopsis ? { synopsis } : {}),
      thumbnailUrl,
      airDate,
      runtime,
    });
  }

  return mapped.sort((a, b) => a.number - b.number);
}

function isCacheFresh(entry: CacheEntry, now = Date.now()): boolean {
  const complete =
    entry.episodes.length > 0 &&
    entry.episodes.every((ep) => !!ep.title && !!ep.thumbnailUrl);
  const ttl = complete ? COMPLETE_CACHE_TTL_MS : INCOMPLETE_CACHE_TTL_MS;
  return now - entry.fetchedAt < ttl;
}

function buildSearchQueries(titles: string[]): string[] {
  const queries: string[] = [];
  const seen = new Set<string>();
  for (const rawTitle of titles) {
    if (typeof rawTitle !== 'string') continue;
    const trimmed = rawTitle.trim();
    if (!trimmed || !/[a-zA-Z]/.test(trimmed)) continue;
    const stripped = stripTrailingSeasonSuffix(trimmed) || trimmed;
    const key = stripped.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    queries.push(stripped);
    if (queries.length >= 2) break;
  }
  return queries;
}

async function fetchJson(url: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<any | null> {
  const response = await fetch(url, {
    headers: {
      Accept: 'application/json',
      'User-Agent': 'AnimeMediaCenter/1.0',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`TVMaze ${url} returned HTTP ${response.status}`);
  }
  return response.json();
}

function extractValidImdbId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return /^tt\d+$/i.test(trimmed) ? trimmed : null;
}

export async function fetchTvMazeEpisodes(
  anilistId: number,
  context: TvMazeLookupContext,
): Promise<TvMazeEpisodeRecord[]> {
  const id = Math.trunc(Number(anilistId));
  if (!Number.isFinite(id) || id <= 0) return [];

  const cached = memoryCache.get(id);
  if (cached && isCacheFresh(cached)) {
    return cached.episodes;
  }

  const pending = inFlightRequests.get(id);
  if (pending) return pending;

  const task = (async (): Promise<TvMazeEpisodeRecord[]> => {
    try {
      const candidates: any[] = [];
      const seenShowIds = new Set<number>();

      const addCandidate = (show: any) => {
        const showId = Number(show?.id);
        if (!Number.isInteger(showId) || showId <= 0 || seenShowIds.has(showId)) return;
        seenShowIds.add(showId);
        candidates.push(show);
      };

      if (context.imdbId) {
        const show = await fetchJson(
          `${TVMAZE_BASE_URL}/lookup/shows?imdb=${encodeURIComponent(context.imdbId)}`,
        ).catch(() => null);
        if (show) addCandidate(show);
      }
      if (candidates.length === 0 && context.tvdbId) {
        const show = await fetchJson(
          `${TVMAZE_BASE_URL}/lookup/shows?thetvdb=${encodeURIComponent(context.tvdbId)}`,
        ).catch(() => null);
        if (show) addCandidate(show);
      }

      if (candidates.length === 0) {
        const queries = buildSearchQueries(context.titles || []);
        for (const query of queries) {
          const results = await fetchJson(
            `${TVMAZE_BASE_URL}/search/shows?q=${encodeURIComponent(query)}`,
          ).catch(() => null);
          if (!Array.isArray(results)) continue;
          for (const item of results) {
            const show = item?.show;
            if (isTvMazeCandidateMatch(show, context)) {
              addCandidate(show);
            }
          }
        }
      }

      for (const show of candidates.slice(0, 2)) {
        const rawEpisodes = await fetchJson(`${TVMAZE_BASE_URL}/shows/${show.id}/episodes`);
        if (!Array.isArray(rawEpisodes)) continue;
        const episodes = selectTvMazeSeasonEpisodes(rawEpisodes, context);
        if (episodes.some((ep) => !!ep.title || !!ep.thumbnailUrl)) {
          const imdbId = extractValidImdbId(show.externals?.imdb);
          if (imdbId) {
            const matchedRaw = rawEpisodes.find(
              (ep: any) => (ep?.airstamp || ep?.airdate) && (ep.airstamp || ep.airdate) === episodes[0]?.airDate,
            );
            const matchedSeason =
              Number.isInteger(matchedRaw?.season) && matchedRaw.season > 0
                ? matchedRaw.season
                : context.season && context.season > 0
                  ? context.season
                  : 1;
            resolvedShowMetaByAnilistId.set(id, { imdbId, season: matchedSeason });
          }
          memoryCache.set(id, { episodes, fetchedAt: Date.now() });
          console.info(
            `[Episodes] TVMaze ${show.id} (AniList ${id}): ${episodes.length} episodes (${episodes.filter((e) => !!e.title).length} titles, ${episodes.filter((e) => !!e.thumbnailUrl).length} previews)`,
          );
          return episodes;
        }
      }

      memoryCache.set(id, { episodes: [], fetchedAt: Date.now() });
      return [];
    } catch (err: any) {
      console.warn(`[Episodes] TVMaze lookup failed for AniList ${id}:`, err?.message || err);
      return [];
    } finally {
      inFlightRequests.delete(id);
    }
  })();

  inFlightRequests.set(id, task);
  return task;
}

export async function resolveTvMazeImdbContext(
  seriesName: string,
  options?: { anilistId?: number | null; season?: number | null },
): Promise<TvMazeImdbContext | null> {
  const anilistId =
    options?.anilistId != null && Number.isFinite(Number(options.anilistId))
      ? Math.trunc(Number(options.anilistId))
      : null;
  const requestedSeason =
    options?.season != null && Number.isInteger(options.season) && options.season > 0
      ? options.season
      : null;

  if (anilistId && anilistId > 0) {
    const known = resolvedShowMetaByAnilistId.get(anilistId);
    if (known) {
      return {
        imdbId: known.imdbId,
        season: requestedSeason ?? known.season,
      };
    }
  }

  const trimmed = typeof seriesName === 'string' ? seriesName.trim() : '';
  if (!trimmed || !/[a-zA-Z]/.test(trimmed)) return null;

  const strippedTitle = stripTrailingSeasonSuffix(trimmed) || trimmed;
  const season = requestedSeason ?? 1;
  const cacheKey = `${normalizeForComparison(strippedTitle)}:${season}`;

  const cached = imdbLookupCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < IMDB_LOOKUP_TTL_MS) {
    return cached.value;
  }

  const pending = imdbLookupInFlight.get(cacheKey);
  if (pending) return pending;

  const task = (async (): Promise<TvMazeImdbContext | null> => {
    try {
      const results = await fetchJson(
        `${TVMAZE_BASE_URL}/search/shows?q=${encodeURIComponent(strippedTitle)}`,
        IMDB_LOOKUP_TIMEOUT_MS,
      ).catch(() => null);
      if (!Array.isArray(results)) {
        imdbLookupCache.set(cacheKey, { value: null, fetchedAt: Date.now() });
        return null;
      }
      for (const item of results) {
        const show = item?.show;
        if (!isTvMazeCandidateMatch(show, { titles: [trimmed], season: requestedSeason, seasonStartAt: null })) {
          continue;
        }
        const imdbId = extractValidImdbId(show?.externals?.imdb);
        if (imdbId) {
          const resolved: TvMazeImdbContext = { imdbId, season };
          imdbLookupCache.set(cacheKey, { value: resolved, fetchedAt: Date.now() });
          if (anilistId && anilistId > 0 && !resolvedShowMetaByAnilistId.has(anilistId)) {
            resolvedShowMetaByAnilistId.set(anilistId, resolved);
          }
          return resolved;
        }
      }
      imdbLookupCache.set(cacheKey, { value: null, fetchedAt: Date.now() });
      return null;
    } catch {
      return null;
    } finally {
      imdbLookupInFlight.delete(cacheKey);
    }
  })();

  imdbLookupInFlight.set(cacheKey, task);
  return task;
}
