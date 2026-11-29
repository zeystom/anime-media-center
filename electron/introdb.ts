/**
 * Helpers for parsing AniSkip skip-times payloads (including `mixed-op` / `mixed-ed`)
 * and fetching fallback OP/ED timestamps from the keyless IntroDB API.
 *
 * Zero Electron dependencies so it can be imported and tested directly in Node.
 */

export interface SkipTimeRange {
  start: number;
  end: number;
}

export interface SkipTimesResult {
  op?: SkipTimeRange;
  ed?: SkipTimeRange;
  source?: 'aniskip' | 'introdb';
}

const INTRODB_ENDPOINT = 'https://api.introdb.app/segments';
const INTRODB_TIMEOUT_MS = 5000;
const HIT_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const MISS_CACHE_TTL_MS = 2 * 60 * 60 * 1000;
const MIN_INTRODB_SEGMENT_SEC = 15;
const MAX_INTRODB_SEGMENT_SEC = 240;

interface CacheEntry {
  result: { op?: SkipTimeRange; ed?: SkipTimeRange } | null;
  fetchedAt: number;
}

const memoryCache = new Map<string, CacheEntry>();
const inFlightRequests = new Map<string, Promise<{ op?: SkipTimeRange; ed?: SkipTimeRange } | null>>();

function validRange(startRaw: unknown, endRaw: unknown): SkipTimeRange | null {
  const start = Number(startRaw);
  const end = Number(endRaw);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start < 0 || end <= start) return null;
  return { start, end };
}

export function parseAniSkipResponse(
  json: any,
): { op?: SkipTimeRange; ed?: SkipTimeRange } | null {
  if (!json || !json.found || !Array.isArray(json.results)) return null;

  let exactOp: SkipTimeRange | null = null;
  let mixedOp: SkipTimeRange | null = null;
  let exactEd: SkipTimeRange | null = null;
  let mixedEd: SkipTimeRange | null = null;

  for (const item of json.results) {
    if (!item || !item.interval) continue;
    const range = validRange(item.interval.startTime, item.interval.endTime);
    if (!range) continue;

    if (item.skipType === 'op' && !exactOp) {
      exactOp = range;
    } else if (item.skipType === 'mixed-op' && !mixedOp) {
      mixedOp = range;
    } else if (item.skipType === 'ed' && !exactEd) {
      exactEd = range;
    } else if (item.skipType === 'mixed-ed' && !mixedEd) {
      mixedEd = range;
    }
  }

  const op = exactOp ?? mixedOp;
  const ed = exactEd ?? mixedEd;
  if (!op && !ed) return null;

  return {
    ...(op ? { op } : {}),
    ...(ed ? { ed } : {}),
  };
}

function validIntroDbSegment(
  segment: any,
  episodeLength?: number,
): SkipTimeRange | null {
  if (!segment || typeof segment !== 'object') return null;
  const range = validRange(segment.start_sec, segment.end_sec);
  if (!range) return null;
  const duration = range.end - range.start;
  if (duration < MIN_INTRODB_SEGMENT_SEC || duration > MAX_INTRODB_SEGMENT_SEC) {
    return null;
  }
  if (typeof episodeLength === 'number' && episodeLength > 0 && range.start >= episodeLength) {
    return null;
  }
  return range;
}

export function parseIntroDbResponse(
  json: any,
  episodeLength?: number,
): { op?: SkipTimeRange; ed?: SkipTimeRange } | null {
  if (!json || typeof json !== 'object') return null;

  const op = validIntroDbSegment(json.intro, episodeLength);
  const ed = validIntroDbSegment(json.outro, episodeLength);
  if (!op && !ed) return null;

  return {
    ...(op ? { op } : {}),
    ...(ed ? { ed } : {}),
  };
}

function applyEpisodeLengthGuard(
  result: { op?: SkipTimeRange; ed?: SkipTimeRange } | null,
  episodeLength: number,
): { op?: SkipTimeRange; ed?: SkipTimeRange } | null {
  if (!result) return null;
  if (!(episodeLength > 0)) return result;
  const op = result.op && result.op.start < episodeLength ? result.op : undefined;
  const ed = result.ed && result.ed.start < episodeLength ? result.ed : undefined;
  if (!op && !ed) return null;
  return {
    ...(op ? { op } : {}),
    ...(ed ? { ed } : {}),
  };
}

export async function fetchIntroDbTimes(
  imdbId: string,
  season: number,
  episodeNum: number,
  episodeLength = 0,
): Promise<{ op?: SkipTimeRange; ed?: SkipTimeRange } | null> {
  const trimmedImdb = typeof imdbId === 'string' ? imdbId.trim().toLowerCase() : '';
  const seasonInt = Math.trunc(Number(season));
  const episodeInt = Math.trunc(Number(episodeNum));
  if (!/^tt\d+$/i.test(trimmedImdb) || seasonInt < 1 || episodeInt < 1) {
    return null;
  }

  const key = `${trimmedImdb}:${seasonInt}:${episodeInt}`;
  const cached = memoryCache.get(key);
  if (cached) {
    const ttl = cached.result ? HIT_CACHE_TTL_MS : MISS_CACHE_TTL_MS;
    if (Date.now() - cached.fetchedAt < ttl) {
      return applyEpisodeLengthGuard(cached.result, episodeLength);
    }
  }

  const existing = inFlightRequests.get(key);
  if (existing) {
    const res = await existing;
    return applyEpisodeLengthGuard(res, episodeLength);
  }

  const task = (async (): Promise<{ op?: SkipTimeRange; ed?: SkipTimeRange } | null> => {
    try {
      const url = `${INTRODB_ENDPOINT}?imdb_id=${encodeURIComponent(trimmedImdb)}&season=${seasonInt}&episode=${episodeInt}`;
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'AnimeMediaCenter/1.0',
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(INTRODB_TIMEOUT_MS),
      });
      if (!res.ok) {
        memoryCache.set(key, { result: null, fetchedAt: Date.now() });
        return null;
      }
      const json = await res.json();
      const parsed = parseIntroDbResponse(json);
      memoryCache.set(key, { result: parsed, fetchedAt: Date.now() });
      return parsed;
    } catch {
      return null;
    } finally {
      inFlightRequests.delete(key);
    }
  })();

  inFlightRequests.set(key, task);
  const res = await task;
  return applyEpisodeLengthGuard(res, episodeLength);
}
