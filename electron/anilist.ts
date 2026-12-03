/**
 * Minimal AniList GraphQL client for the catalog service.
 *
 * AniList allows roughly 30 requests per minute per IP, so every request flows
 * through a serialized queue that spaces requests ~1100ms apart. Individual
 * requests use an 8s timeout, honor 429 + Retry-After (capped at 10s, retried
 * once), and surface non-OK responses as thrown errors with the HTTP status.
 */

export interface AniListTitle {
  romaji: string | null;
  english: string | null;
  native: string | null;
}

export interface AniListTag {
  name: string;
  rank: number | null;
  isMediaSpoiler?: boolean | null;
  isGeneralSpoiler?: boolean | null;
  category?: string | null;
}

export interface AniListNextAiringEpisode {
  episode: number;
  airingAt: number;
  timeUntilAiring: number;
}

/** Raw AniList media object as returned by the MEDIA_FIELDS fragment below. */
export interface AniListMedia {
  id: number;
  type?: string;
  idMal: number | null;
  countryOfOrigin: string | null;
  title: AniListTitle | null;
  synonyms: string[] | null;
  coverImage: { extraLarge: string | null; large: string | null; color?: string | null } | null;
  bannerImage: string | null;
  trailer?: { id: string | null; site: string | null; thumbnail: string | null } | null;
  description: string | null;
  genres: string[] | null;
  tags: AniListTag[] | null;
  averageScore: number | null;
  popularity: number | null;
  trending: number | null;
  episodes: number | null;
  duration: number | null;
  format: string | null;
  status: string | null;
  isAdult?: boolean;
  season: string | null;
  seasonYear: number | null;
  startDate: AniListDate | null;
  endDate?: AniListDate | null;
  nextAiringEpisode: AniListNextAiringEpisode | null;
  studios: { nodes: { id?: number; name: string; isAnimationStudio?: boolean | null }[] } | null;
  allStudios?: { nodes: { id?: number; name: string; isAnimationStudio?: boolean | null }[] } | null;
  characters?: {
    edges?: Array<{
      role?: string | null;
      voiceActors?: Array<{ languageV2?: string | null } | null> | null;
    } | null> | null;
  } | null;
  relations?: { edges: { relationType: string; node: AniListMedia | null }[] } | null;
}

/** Raw AniList FuzzyDateInt triple (year/month/day may be individually null). */
export interface AniListDate {
  year: number | null;
  month: number | null;
  day: number | null;
}

export interface AniListFranchiseNode {
  id: number;
  type?: string;
  format?: string | null;
  isAdult?: boolean;
  relations?: { edges: { relationType: string; node: AniListFranchiseNode | null }[] } | null;
}

/** Raw AniList airing schedule entry (media fragment included). */
export interface AniListAiringScheduleEntry {
  episode: number | null;
  airingAt: number;
  media: AniListMedia | null;
}

/** Raw AniList recommendation node (a Media pointing at the recommended Media). */
export interface AniListRecommendation {
  rating: number | null;
  mediaRecommendation: AniListMedia | null;
}

export type AniListSeason = 'WINTER' | 'SPRING' | 'SUMMER' | 'FALL';

export interface AniListStudioSummary {
  id: number;
  name: string;
  isAnimationStudio: boolean;
}

interface GraphQLResponse<T> {
  data?: T | null;
  errors?: { message?: string }[] | null;
}

const ANILIST_ENDPOINT = 'https://graphql.anilist.co';
// AniList rate limit is ~30 req/min; overridable via ANILIST_MIN_SPACING_MS
// (mainly for fast offline test runs).
const parsedSpacing = parseInt(process.env.ANILIST_MIN_SPACING_MS || '', 10);
const EXPLICIT_SPACING_MS = Number.isFinite(parsedSpacing) && parsedSpacing >= 0 ? parsedSpacing : null;
const MIN_REQUEST_SPACING_MS = EXPLICIT_SPACING_MS ?? 1100;
const REQUEST_TIMEOUT_MS = 8000;
const MAX_RETRY_AFTER_MS = 15000;
const DEFAULT_RETRY_AFTER_MS = 2000;
const MAX_PER_PAGE = 50; // AniList hard cap for Page.perPage
const MAX_AIRING_SCHEDULE_PAGES = 20; // safety cap for the pagination loop

const MEDIA_FIELDS_FRAGMENT = `
  fragment MediaFields on Media {
    id
    idMal
    countryOfOrigin
    title {
      romaji
      english
      native
    }
    synonyms
    coverImage {
      extraLarge
      large
      color
    }
    bannerImage
    trailer {
      id
      site
      thumbnail
    }
    description
    genres
    tags {
      name
      rank
      isMediaSpoiler
      isGeneralSpoiler
      category
    }
    averageScore
    popularity
    trending
    episodes
    duration
    format
    status
    isAdult
    season
    startDate {
      year
      month
      day
    }
    endDate {
      year
      month
      day
    }
    seasonYear
    nextAiringEpisode {
      episode
      airingAt
      timeUntilAiring
    }
    studios(isMain: true) {
      nodes {
        id
        name
        isAnimationStudio
      }
    }
  }
`;

const TRENDING_QUERY = `
  query ($page: Int, $perPage: Int, $countryOfOrigin: CountryCode) {
    Page(page: $page, perPage: $perPage) {
      media(type: ANIME, sort: TRENDING_DESC, isAdult: false, countryOfOrigin: $countryOfOrigin) {
        ...MediaFields
      }
    }
  }
  ${MEDIA_FIELDS_FRAGMENT}
`;

const POPULAR_SEASON_QUERY = `
  query ($season: MediaSeason, $seasonYear: Int, $page: Int, $perPage: Int, $countryOfOrigin: CountryCode) {
    Page(page: $page, perPage: $perPage) {
      media(season: $season, seasonYear: $seasonYear, type: ANIME, sort: POPULARITY_DESC, isAdult: false, countryOfOrigin: $countryOfOrigin) {
        ...MediaFields
      }
    }
  }
  ${MEDIA_FIELDS_FRAGMENT}
`;

const ALL_TIME_POPULAR_QUERY = `
  query ($page: Int, $perPage: Int, $countryOfOrigin: CountryCode) {
    Page(page: $page, perPage: $perPage) {
      media(type: ANIME, sort: POPULARITY_DESC, isAdult: false, countryOfOrigin: $countryOfOrigin) {
        ...MediaFields
      }
    }
  }
  ${MEDIA_FIELDS_FRAGMENT}
`;

const DISCOVER_QUERY = `
  query (
    $page: Int, $perPage: Int, $search: String, $season: MediaSeason,
    $seasonYear: Int, $genreIn: [String], $tagIn: [String], $formatIn: [MediaFormat],
    $status: MediaStatus, $minScore: Int, $sort: [MediaSort],
    $countryOfOrigin: CountryCode, $isAdult: Boolean,
    $genreNotIn: [String], $tagNotIn: [String]
  ) {
    Page(page: $page, perPage: $perPage) {
      pageInfo { hasNextPage }
      media(
        type: ANIME, search: $search, season: $season, seasonYear: $seasonYear,
        genre_in: $genreIn, tag_in: $tagIn, format_in: $formatIn, status: $status,
        averageScore_greater: $minScore, sort: $sort, isAdult: $isAdult,
        genre_not_in: $genreNotIn, tag_not_in: $tagNotIn,
        countryOfOrigin: $countryOfOrigin
      ) {
        ...MediaFields
      }
    }
  }
  ${MEDIA_FIELDS_FRAGMENT}
`;

const SCHEDULE_MEDIA_FIELDS_FRAGMENT = `
  fragment ScheduleMediaFields on Media {
    id
    idMal
    countryOfOrigin
    isAdult
    title {
      romaji
      english
    }
    coverImage {
      extraLarge
      large
      color
    }
    bannerImage
    nextAiringEpisode {
      episode
    }
  }
`;

const AIRING_SCHEDULE_BATCH_QUERY = `
  query ($airingAt_greater: Int, $airingAt_lesser: Int, $page: Int, $page1: Int, $page2: Int, $page3: Int, $perPage: Int) {
    Page: Page(page: $page, perPage: $perPage) {
      pageInfo { hasNextPage }
      airingSchedules(airingAt_greater: $airingAt_greater, airingAt_lesser: $airingAt_lesser) {
        episode
        airingAt
        media {
          ...ScheduleMediaFields
        }
      }
    }
    p1: Page(page: $page1, perPage: $perPage) {
      pageInfo { hasNextPage }
      airingSchedules(airingAt_greater: $airingAt_greater, airingAt_lesser: $airingAt_lesser) {
        episode
        airingAt
        media {
          ...ScheduleMediaFields
        }
      }
    }
    p2: Page(page: $page2, perPage: $perPage) {
      pageInfo { hasNextPage }
      airingSchedules(airingAt_greater: $airingAt_greater, airingAt_lesser: $airingAt_lesser) {
        episode
        airingAt
        media {
          ...ScheduleMediaFields
        }
      }
    }
    p3: Page(page: $page3, perPage: $perPage) {
      pageInfo { hasNextPage }
      airingSchedules(airingAt_greater: $airingAt_greater, airingAt_lesser: $airingAt_lesser) {
        episode
        airingAt
        media {
          ...ScheduleMediaFields
        }
      }
    }
  }
  ${SCHEDULE_MEDIA_FIELDS_FRAGMENT}
`;

const RECENTLY_FINISHED_BATCH_QUERY = `
  query ($endDateLesser: FuzzyDateInt, $perPage: Int) {
    Page: Page(page: 1, perPage: $perPage) {
      media(type: ANIME, status: FINISHED, format_not: MUSIC, countryOfOrigin: JP, isAdult: false, endDate_lesser: $endDateLesser, sort: [END_DATE_DESC, POPULARITY_DESC]) {
        ...MediaFields
      }
    }
    p1: Page(page: 2, perPage: $perPage) {
      media(type: ANIME, status: FINISHED, format_not: MUSIC, countryOfOrigin: JP, isAdult: false, endDate_lesser: $endDateLesser, sort: [END_DATE_DESC, POPULARITY_DESC]) {
        ...MediaFields
      }
    }
    p2: Page(page: 3, perPage: $perPage) {
      media(type: ANIME, status: FINISHED, format_not: MUSIC, countryOfOrigin: JP, isAdult: false, endDate_lesser: $endDateLesser, sort: [END_DATE_DESC, POPULARITY_DESC]) {
        ...MediaFields
      }
    }
  }
  ${MEDIA_FIELDS_FRAGMENT}
`;

// NOTE: recommendations is a connection; `nodes { rating mediaRecommendation }` is
// the verified live shape (verified against graphql.anilist.co, mediaRecommendation
// is not queryable directly on the connection).
const RECOMMENDATIONS_QUERY = `
  query ($ids: [Int], $page: Int, $perPage: Int) {
    Page(page: $page, perPage: $perPage) {
      media(id_in: $ids, type: ANIME, isAdult: false) {
        recommendations {
          nodes {
            rating
            mediaRecommendation {
              ...MediaFields
            }
          }
        }
      }
    }
  }
  ${MEDIA_FIELDS_FRAGMENT}
`;

const SEARCH_QUERY = `
  query ($search: String, $page: Int, $perPage: Int) {
    Page(page: $page, perPage: $perPage) {
      media(search: $search, type: ANIME, sort: SEARCH_MATCH, isAdult: false) {
        ...MediaFields
      }
    }
  }
  ${MEDIA_FIELDS_FRAGMENT}
`;

const DETAILS_QUERY = `
  query ($id: Int) {
    Media(id: $id, type: ANIME) {
      ...MediaFields
      allStudios: studios {
        nodes {
          id
          name
          isAnimationStudio
        }
      }
      characters(sort: [ROLE, RELEVANCE, ID], perPage: 12) {
        edges {
          role
          voiceActors {
            languageV2
          }
        }
      }
    }
  }
  ${MEDIA_FIELDS_FRAGMENT}
`;

const SEARCH_STUDIOS_QUERY = `
  query ($search: String, $page: Int, $perPage: Int) {
    Page(page: $page, perPage: $perPage) {
      studios(search: $search, sort: [SEARCH_MATCH, FAVOURITES_DESC]) {
        id
        name
        isAnimationStudio
      }
    }
  }
`;

// Fetch only graph IDs/types here. Requesting full media objects recursively
// made AniList's response enormous and could fail/timeout before related anime
// were returned. Catalog fields are fetched once in a compact second request.
const FRANCHISE_GRAPH_QUERY = `
  query ($id: Int) {
    Media(id: $id, type: ANIME) {
      id
      type
      format
      isAdult
      relations {
        edges {
          relationType
          node {
            id
            type
            format
            isAdult
            relations {
              edges {
                relationType
                node { id type format isAdult }
              }
            }
          }
        }
      }
    }
  }
`;

const FRANCHISE_GRAPH_BATCH_1HOP_QUERY = `
  query ($ids: [Int], $perPage: Int) {
    Page(page: 1, perPage: $perPage) {
      media(id_in: $ids, isAdult: false) {
        id
        type
        format
        isAdult
        relations {
          edges {
            relationType
            node { id type format isAdult }
          }
        }
      }
    }
  }
`;

const FRANCHISE_GRAPH_BATCH_2HOP_QUERY = `
  query ($ids: [Int], $perPage: Int) {
    Page(page: 1, perPage: $perPage) {
      media(id_in: $ids, isAdult: false) {
        id
        type
        format
        isAdult
        relations {
          edges {
            relationType
            node {
              id
              type
              format
              isAdult
              relations {
                edges {
                  relationType
                  node { id type format isAdult }
                }
              }
            }
          }
        }
      }
    }
  }
`;

const FRANCHISE_MEDIA_QUERY = `
  query ($ids: [Int], $perPage: Int) {
    Page(page: 1, perPage: $perPage) {
      media(id_in: $ids, type: ANIME, isAdult: false) { ...MediaFields }
    }
  }
  ${MEDIA_FIELDS_FRAGMENT}
`;

// --- Prioritized, spacing-aware request queue -------------------------------

export type AniListRequestPriority = 'high' | 'normal' | 'low';

interface QueuedTask<T> {
  priority: AniListRequestPriority;
  task: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

const RATE_LIMIT_WINDOW_MS = 65_000;
let observedRateLimitRemaining: number | null = null;
let observedRateLimitResetAt = 0;
let observedRateLimitAt = 0;
let globalRateLimitedUntil = 0;

export function resetAniListRateLimitState(): void {
  observedRateLimitRemaining = null;
  observedRateLimitResetAt = 0;
  observedRateLimitAt = 0;
  globalRateLimitedUntil = 0;
}

function computeAdaptiveSpacingMs(priority: AniListRequestPriority): number {
  if (EXPLICIT_SPACING_MS !== null) return EXPLICIT_SPACING_MS;
  const now = Date.now();
  if (observedRateLimitAt > 0 && now - observedRateLimitAt > RATE_LIMIT_WINDOW_MS) {
    observedRateLimitRemaining = null;
    observedRateLimitResetAt = 0;
  }
  const rem = observedRateLimitRemaining;
  if (rem === null || rem > 12) {
    return priority === 'low' ? 1600 : 320;
  }
  if (rem > 5) {
    return priority === 'low' ? 2400 : 1200;
  }
  if (observedRateLimitResetAt > now) {
    const remainingMs = observedRateLimitResetAt - now;
    if (rem === 0) {
      return Math.min(remainingMs + 250, MAX_RETRY_AFTER_MS);
    }
    return Math.max(2000, Math.min(Math.ceil(remainingMs / Math.max(1, rem)), 6000));
  }
  return priority === 'low' ? 3500 : 2200;
}

const pendingQueues: Record<AniListRequestPriority, QueuedTask<any>[]> = {
  high: [],
  normal: [],
  low: [],
};
let queueRunning = false;
let lastRequestStartedAt = 0;

function dequeueNextTask(): QueuedTask<any> | undefined {
  return pendingQueues.high.shift() ?? pendingQueues.normal.shift() ?? pendingQueues.low.shift();
}

async function drainRequestQueue(): Promise<void> {
  if (queueRunning) return;
  queueRunning = true;
  try {
    while (true) {
      const next = dequeueNextTask();
      if (!next) break;
      const now = Date.now();
      const spacingMs = computeAdaptiveSpacingMs(next.priority);
      const spacingWaitMs = lastRequestStartedAt + spacingMs - now;
      const rateLimitWaitMs =
        EXPLICIT_SPACING_MS === null && globalRateLimitedUntil > now
          ? Math.min(globalRateLimitedUntil - now, next.priority === 'low' ? 60_000 : MAX_RETRY_AFTER_MS)
          : 0;
      const waitMs = Math.max(spacingWaitMs, rateLimitWaitMs);
      if (waitMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
      lastRequestStartedAt = Date.now();
      try {
        const value = await next.task();
        next.resolve(value);
      } catch (err) {
        next.reject(err);
      }
    }
  } finally {
    queueRunning = false;
    if (pendingQueues.high.length > 0 || pendingQueues.normal.length > 0 || pendingQueues.low.length > 0) {
      void drainRequestQueue();
    }
  }
}

/**
 * Runs `task` in a prioritized queue, waiting until at least the adaptive
 * spacing interval elapsed since the previous request started.
 */
function enqueueRequest<T>(task: () => Promise<T>, priority: AniListRequestPriority = 'high'): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    pendingQueues[priority].push({ priority, task, resolve, reject });
    void drainRequestQueue();
  });
}

/**
 * Performs a single (or retried) POST against the AniList GraphQL endpoint.
 * Throws Error with the HTTP status on non-OK responses.
 */
async function performAniListRequest<T>(query: string, variables: Record<string, unknown>, allowRetry: boolean): Promise<T> {
  let res: Response;
  try {
    res = await fetch(ANILIST_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'AnimeMediaCenter/1.0',
      },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err: any) {
    throw new Error(`AniList request failed: ${err?.message || err}`);
  }

  const rawRem = res.headers?.get?.('x-ratelimit-remaining');
  if (rawRem != null && rawRem !== '') {
    const parsedRem = parseInt(rawRem, 10);
    if (Number.isFinite(parsedRem) && parsedRem >= 0) {
      observedRateLimitRemaining = parsedRem;
      observedRateLimitAt = Date.now();
    }
  }
  const rawReset = res.headers?.get?.('x-ratelimit-reset');
  if (rawReset != null && rawReset !== '') {
    const parsedReset = parseInt(rawReset, 10);
    if (Number.isFinite(parsedReset) && parsedReset > 0) {
      observedRateLimitResetAt = parsedReset > 1e12 ? parsedReset : parsedReset * 1000;
    }
  }

  if (res.status === 429) {
    observedRateLimitRemaining = 0;
    observedRateLimitAt = Date.now();
    const retryAfter = res.headers?.get?.('Retry-After');
    const parsed = parseInt(retryAfter || '', 10);
    if (EXPLICIT_SPACING_MS === null && Number.isFinite(parsed) && parsed > 0) {
      globalRateLimitedUntil = Math.max(globalRateLimitedUntil, Date.now() + Math.min(parsed * 1000, 60_000));
    }
    if (!allowRetry) {
      throw new Error('AniList rate limited (429)');
    }
    // Honor Retry-After (capped) and retry once, mirroring kitsu.ts behavior.
    const delayMs = Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed * 1000, MAX_RETRY_AFTER_MS) : DEFAULT_RETRY_AFTER_MS;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    return performAniListRequest<T>(query, variables, false);
  }

  if (!res.ok) {
    throw new Error(`AniList returned HTTP ${res.status}`);
  }

  const json = (await res.json()) as GraphQLResponse<T>;
  if (json.errors && json.errors.length > 0) {
    throw new Error(`AniList GraphQL error: ${json.errors[0]?.message || 'unknown error'}`);
  }
  if (!json.data) {
    throw new Error('AniList returned no data');
  }
  return json.data;
}

/**
 * Runs an AniList GraphQL query and resolves with the `data` payload.
 * Requests are queued (min ~1100ms spacing) and 429s retried once.
 */
export async function runAniListQuery<T = unknown>(
  query: string,
  variables: Record<string, unknown> = {},
  options?: { priority?: AniListRequestPriority }
): Promise<T> {
  const priority = options?.priority ?? 'high';
  return enqueueRequest(() => performAniListRequest<T>(query, variables, true), priority);
}

// --- Typed query helpers ----------------------------------------------------

function clampPerPage(perPage: number, fallback: number): number {
  const n = Math.floor(Number(perPage));
  if (!Number.isFinite(n) || n <= 0) {
    return Math.min(fallback, MAX_PER_PAGE);
  }
  return Math.min(n, MAX_PER_PAGE);
}

interface PageMediaResult {
  Page?: { media?: (AniListMedia | null)[] | null } | null;
}

function isHentaiOrAdult(media: AniListMedia): boolean {
  if (media.isAdult === true) return true;
  if (Array.isArray(media.genres) && media.genres.some((g) => g?.toLowerCase() === 'hentai')) return true;
  if (Array.isArray(media.tags) && media.tags.some((t) => t?.name?.toLowerCase().includes('hentai'))) return true;
  return false;
}

const OFFICIAL_GENRES_SET = new Set([
  'action', 'adventure', 'comedy', 'drama', 'ecchi', 'fantasy', 'horror',
  'mahou shoujo', 'mecha', 'music', 'mystery', 'psychological', 'romance',
  'sci-fi', 'slice of life', 'sports', 'supernatural', 'thriller'
]);

export async function queryDiscoverCatalog(params: {
  page: number;
  perPage: number;
  pageCount?: number;
  search?: string;
  season?: AniListSeason;
  seasonYear?: number;
  genre?: string;
  genres?: string[];
  tags?: string[];
  format?: string;
  status?: string;
  minScore?: number;
  sort: string;
  countryOfOrigin?: 'JP';
  isAdult?: boolean;
}): Promise<{ items: AniListMedia[]; hasNextPage: boolean }> {
  type DiscoverPageResult = {
    media?: (AniListMedia | null)[] | null;
    pageInfo?: { hasNextPage?: boolean | null } | null;
  } | null;
  const pageCount = Math.max(1, Math.min(5, Math.floor(Number(params.pageCount) || 1)));
  const firstPage = Math.max(1, Math.floor(params.page));
  const perPage = clampPerPage(params.perPage, 24);

  const rawGenres = Array.isArray(params.genres) && params.genres.length > 0
    ? params.genres
    : (params.genre ? [params.genre] : []);
  const genreIn = rawGenres.filter((g) => OFFICIAL_GENRES_SET.has(g.toLowerCase()));
  const tagsFromGenres = rawGenres.filter((g) => !OFFICIAL_GENRES_SET.has(g.toLowerCase()));
  const tagIn = Array.from(new Set([
    ...tagsFromGenres,
    ...(Array.isArray(params.tags) ? params.tags : [])
  ]));

  const isAdultQuery = params.isAdult === true;
  const commonVariables = {
    perPage,
    search: params.search?.trim() || undefined,
    season: params.season,
    seasonYear: params.seasonYear,
    genreIn: genreIn.length > 0 ? genreIn : undefined,
    tagIn: tagIn.length > 0 ? tagIn : undefined,
    formatIn: params.format ? [params.format] : undefined,
    status: params.status,
    // AniList exposes averageScore_greater (strictly greater); subtract one
    // so the UI's "70+" filter includes titles scored exactly 70.
    minScore: params.minScore && params.minScore > 0 ? Math.max(0, Math.min(100, Math.floor(params.minScore) - 1)) : undefined,
    sort: [params.sort],
    countryOfOrigin: params.countryOfOrigin,
    isAdult: isAdultQuery ? true : false,
    genreNotIn: isAdultQuery ? undefined : ['Hentai'],
    tagNotIn: isAdultQuery ? undefined : ['Hentai'],
  };
  let pages: DiscoverPageResult[];

  if (pageCount === 1) {
    const data = await runAniListQuery<{
      Page?: DiscoverPageResult;
    }>(DISCOVER_QUERY, { ...commonVariables, page: firstPage });
    pages = [data.Page ?? null];
  } else {
    // Fetch adjacent AniList pages as GraphQL aliases in one HTTP request.
    // The API limits requests per minute, so rating filters should not pay
    // one full rate-limit interval for every page just to find local matches.
    const pageVariables = Array.from({ length: pageCount }, (_, index) => `$page${index}: Int!`);
    const pageSelections = Array.from({ length: pageCount }, (_, index) => `
      page${index}: Page(page: $page${index}, perPage: $perPage) {
        pageInfo { hasNextPage }
        media(
          type: ANIME, search: $search, season: $season, seasonYear: $seasonYear,
          genre_in: $genreIn, tag_in: $tagIn, format_in: $formatIn, status: $status,
          averageScore_greater: $minScore, sort: $sort, isAdult: $isAdult,
          genre_not_in: $genreNotIn, tag_not_in: $tagNotIn,
          countryOfOrigin: $countryOfOrigin
        ) { ...MediaFields }
      }
    `).join('\n');
    const query = `query (${[
      ...pageVariables,
      '$perPage: Int!', '$search: String', '$season: MediaSeason', '$seasonYear: Int',
      '$genreIn: [String]', '$tagIn: [String]', '$formatIn: [MediaFormat]', '$status: MediaStatus',
      '$minScore: Int', '$sort: [MediaSort]', '$countryOfOrigin: CountryCode', '$isAdult: Boolean',
      '$genreNotIn: [String]', '$tagNotIn: [String]',
    ].join(', ')}) { ${pageSelections} } ${MEDIA_FIELDS_FRAGMENT}`;
    const data = await runAniListQuery<Record<string, DiscoverPageResult>>(query, {
      ...commonVariables,
      ...Object.fromEntries(Array.from({ length: pageCount }, (_, index) => [`page${index}`, firstPage + index])),
    });
    pages = Array.from({ length: pageCount }, (_, index) => data[`page${index}`] ?? null);
  }

  const unique = new Map<number, AniListMedia>();
  for (const page of pages) {
    for (const media of page?.media ?? []) {
      if (!media) continue;
      if (!isAdultQuery && isHentaiOrAdult(media)) continue;
      if (!unique.has(media.id)) unique.set(media.id, media);
    }
  }
  return {
    items: [...unique.values()],
    hasNextPage: pages[pages.length - 1]?.pageInfo?.hasNextPage === true,
  };
}

const VALID_STUDIO_SORTS = new Set(['POPULARITY_DESC', 'TRENDING_DESC', 'SCORE_DESC', 'TITLE_ROMAJI']);

export async function queryStudiosSearch(search: string, perPage = 15): Promise<AniListStudioSummary[]> {
  const cleanSearch = typeof search === 'string' ? search.trim() : '';
  if (!cleanSearch) return [];

  const data = await runAniListQuery<{
    Page?: {
      studios?: Array<{ id?: number | null; name?: string | null; isAnimationStudio?: boolean | null } | null> | null;
    } | null;
  }>(SEARCH_STUDIOS_QUERY, {
    search: cleanSearch,
    page: 1,
    perPage: clampPerPage(perPage, 15),
  });

  const seen = new Set<number>();
  const allMatches: AniListStudioSummary[] = [];
  for (const node of data.Page?.studios ?? []) {
    if (!node || typeof node.id !== 'number' || node.id <= 0) continue;
    const name = typeof node.name === 'string' ? node.name.trim() : '';
    if (!name || seen.has(node.id)) continue;
    seen.add(node.id);
    allMatches.push({
      id: node.id,
      name,
      isAnimationStudio: node.isAnimationStudio === true,
    });
  }

  const animationOnly = allMatches.filter((studio) => studio.isAnimationStudio);
  return animationOnly.length > 0 ? animationOnly : allMatches;
}

export async function queryStudioMedia(params: {
  studioId?: number;
  studioName?: string;
  page: number;
  perPage: number;
  pageCount?: number;
  sort: string;
}): Promise<{ items: AniListMedia[]; hasNextPage: boolean; studio: { id: number; name: string } | null }> {
  type StudioMediaPageResult = {
    pageInfo?: { hasNextPage?: boolean | null } | null;
    nodes?: (AniListMedia | null)[] | null;
  } | null;

  const hasStudioId = typeof params.studioId === 'number' && Number.isFinite(params.studioId) && params.studioId > 0;
  const studioId = hasStudioId ? Math.floor(params.studioId!) : undefined;
  const studioSearch = !hasStudioId && typeof params.studioName === 'string' ? params.studioName.trim() : '';

  if (!studioId && !studioSearch) {
    return { items: [], hasNextPage: false, studio: null };
  }

  const pageCount = Math.max(1, Math.min(5, Math.floor(Number(params.pageCount) || 1)));
  const firstPage = Math.max(1, Math.floor(params.page));
  const perPage = clampPerPage(params.perPage, 30);
  const sort = VALID_STUDIO_SORTS.has(params.sort) ? params.sort : 'POPULARITY_DESC';

  const studioVarDecl = studioId ? '$studioId: Int' : '$studioSearch: String';
  const studioArg = studioId ? 'id: $studioId' : 'search: $studioSearch';

  let studioData: ({ id?: number | null; name?: string | null; media?: StudioMediaPageResult } & Record<string, unknown>) | null = null;

  try {
    if (pageCount === 1) {
      const query = `
        query (${studioVarDecl}, $page: Int, $perPage: Int, $sort: [MediaSort]) {
          Studio(${studioArg}) {
            id
            name
            media(isMain: true, sort: $sort, page: $page, perPage: $perPage) {
              pageInfo { hasNextPage }
              nodes { ...MediaFields }
            }
          }
        }
        ${MEDIA_FIELDS_FRAGMENT}
      `;
      const data = await runAniListQuery<{
        Studio?: ({ id?: number | null; name?: string | null; media?: StudioMediaPageResult } & Record<string, unknown>) | null;
      }>(query, {
        ...(studioId ? { studioId } : { studioSearch }),
        page: firstPage,
        perPage,
        sort: [sort],
      });
      studioData = data.Studio ?? null;
    } else {
      const pageVariables = Array.from({ length: pageCount }, (_, index) => `$page${index}: Int!`);
      const mediaSelections = Array.from({ length: pageCount }, (_, index) => `
        page${index}: media(isMain: true, sort: $sort, page: $page${index}, perPage: $perPage) {
          pageInfo { hasNextPage }
          nodes { ...MediaFields }
        }
      `).join('\n');
      const query = `
        query (${[studioVarDecl, ...pageVariables, '$perPage: Int!', '$sort: [MediaSort]'].join(', ')}) {
          Studio(${studioArg}) {
            id
            name
            ${mediaSelections}
          }
        }
        ${MEDIA_FIELDS_FRAGMENT}
      `;
      const data = await runAniListQuery<{
        Studio?: ({ id?: number | null; name?: string | null } & Record<string, unknown>) | null;
      }>(query, {
        ...(studioId ? { studioId } : { studioSearch }),
        perPage,
        sort: [sort],
        ...Object.fromEntries(Array.from({ length: pageCount }, (_, index) => [`page${index}`, firstPage + index])),
      });
      studioData = data.Studio ?? null;
    }
  } catch (err: any) {
    if (/not found/i.test(String(err?.message || ''))) {
      return { items: [], hasNextPage: false, studio: null };
    }
    throw err;
  }

  if (!studioData) {
    return { items: [], hasNextPage: false, studio: null };
  }

  const pages: StudioMediaPageResult[] = pageCount === 1
    ? [studioData.media ?? null]
    : Array.from({ length: pageCount }, (_, index) => (studioData?.[`page${index}`] as StudioMediaPageResult) ?? null);

  const unique = new Map<number, AniListMedia>();
  for (const page of pages) {
    for (const media of page?.nodes ?? []) {
      if (!media || isHentaiOrAdult(media)) continue;
      if (!unique.has(media.id)) unique.set(media.id, media);
    }
  }

  const studio = typeof studioData.id === 'number' && typeof studioData.name === 'string' && studioData.name.trim()
    ? { id: studioData.id, name: studioData.name.trim() }
    : null;

  return {
    items: [...unique.values()],
    hasNextPage: pages[pages.length - 1]?.pageInfo?.hasNextPage === true,
    studio,
  };
}

/**
 * Fetches randomized genre candidate pages with one AniList request. The page
 * for each genre is selected by the caller so the pool changes on refresh.
 */
export async function queryGenreCandidates(genres: { genre: string; page: number }[], perPage = 50): Promise<Record<string, AniListMedia[]>> {
  const selections = genres.map((_, index) => `
    genre${index}: Page(page: $page${index}, perPage: $perPage) {
      media(type: ANIME, genre_in: [$genre${index}], sort: POPULARITY_DESC, isAdult: false, countryOfOrigin: JP) {
        ...MediaFields
      }
    }
  `).join('\n');
  const variables = [
    ...genres.map((_, index) => `$page${index}: Int!`),
    ...genres.map((_, index) => `$genre${index}: String!`),
    '$perPage: Int!',
  ];
  const query = `query (${variables.join(', ')}) { ${selections} } ${MEDIA_FIELDS_FRAGMENT}`;
  const data = await runAniListQuery<Record<string, { media?: (AniListMedia | null)[] | null } | null>>(
    query,
    {
      perPage: clampPerPage(perPage, 50),
      ...Object.fromEntries(genres.flatMap((entry, index) => [[`page${index}`, entry.page], [`genre${index}`, entry.genre]])),
    },
    { priority: 'normal' },
  );
  return Object.fromEntries(genres.map((entry, index) => [
    entry.genre,
    (data[`genre${index}`]?.media ?? []).filter((media): media is AniListMedia => !!media),
  ]));
}

/**
 * Fetches currently trending anime sorted by TRENDING_DESC.
 */
export async function queryTrending(perPage = 24): Promise<AniListMedia[]> {
  const data = await runAniListQuery<PageMediaResult>(TRENDING_QUERY, {
    page: 1,
    perPage: clampPerPage(perPage, 24),
    countryOfOrigin: 'JP',
  });
  return (data.Page?.media ?? []).filter((m): m is AniListMedia => !!m);
}

/**
 * Fetches the most popular anime of a given season/year (POPULARITY_DESC).
 */
export async function queryPopularSeason(season: AniListSeason, seasonYear: number, perPage = 24): Promise<AniListMedia[]> {
  const data = await runAniListQuery<PageMediaResult>(POPULAR_SEASON_QUERY, {
    season,
    seasonYear,
    page: 1,
    perPage: clampPerPage(perPage, 24),
    countryOfOrigin: 'JP',
  });
  return (data.Page?.media ?? []).filter((m): m is AniListMedia => !!m);
}

/**
 * Fetches all-time popular anime (POPULARITY_DESC, no season filter).
 */
export async function queryAllTimePopular(perPage = 24): Promise<AniListMedia[]> {
  const data = await runAniListQuery<PageMediaResult>(
    ALL_TIME_POPULAR_QUERY,
    {
      page: 1,
      perPage: clampPerPage(perPage, 24),
      countryOfOrigin: 'JP',
    },
    { priority: 'normal' },
  );
  return (data.Page?.media ?? []).filter((m): m is AniListMedia => !!m);
}

/**
 * Fetches airing schedule entries in the [fromUnix, toUnix] window (seconds),
 * paginating automatically (50/page, up to 20 pages / 1000 entries) since a
 * full week of airings routinely exceeds a single page.
 */
export async function queryAiringSchedule(fromUnix: number, toUnix: number, perPage = 50): Promise<AniListAiringScheduleEntry[]> {
  type AiringSchedulePage = {
    pageInfo?: { hasNextPage?: boolean | null } | null;
    airingSchedules?: (AniListAiringScheduleEntry | null)[] | null;
  } | null;
  const pageSize = clampPerPage(perPage, 50);
  const all: AniListAiringScheduleEntry[] = [];
  for (let basePage = 1; basePage <= MAX_AIRING_SCHEDULE_PAGES; basePage += 4) {
    const data = await runAniListQuery<{
      Page?: AiringSchedulePage;
      p1?: AiringSchedulePage;
      p2?: AiringSchedulePage;
      p3?: AiringSchedulePage;
    }>(
      AIRING_SCHEDULE_BATCH_QUERY,
      {
        airingAt_greater: Math.floor(fromUnix),
        airingAt_lesser: Math.ceil(toUnix),
        page: basePage,
        page1: basePage + 1,
        page2: basePage + 2,
        page3: basePage + 3,
        perPage: pageSize,
      },
      { priority: 'normal' },
    );
    const pages = [data.Page, data.p1, data.p2, data.p3];
    let done = false;
    for (const p of pages) {
      if (!p) {
        done = true;
        break;
      }
      const entries = p.airingSchedules ?? [];
      for (const entry of entries) {
        if (entry && entry.media) all.push(entry);
      }
      if (entries.length < pageSize || p.pageInfo?.hasNextPage === false) {
        done = true;
        break;
      }
    }
    if (done) break;
  }
  return all;
}

/**
 * Fetches recently completed anime (status: FINISHED) sorted newest-finished first
 * across 3 aliased pages (up to 150 entries in one HTTP request).
 */
export async function queryRecentlyFinished(
  endDateLesser: number,
  perPage = 50,
): Promise<AniListMedia[]> {
  type FinishedPage = {
    media?: (AniListMedia | null)[] | null;
  } | null;
  const pageSize = clampPerPage(perPage, 50);
  const data = await runAniListQuery<{
    Page?: FinishedPage;
    p1?: FinishedPage;
    p2?: FinishedPage;
  }>(
    RECENTLY_FINISHED_BATCH_QUERY,
    {
      endDateLesser: Math.floor(endDateLesser),
      perPage: pageSize,
    },
    { priority: 'normal' },
  );
  const all: AniListMedia[] = [];
  for (const p of [data.Page, data.p1, data.p2]) {
    for (const media of p?.media ?? []) {
      if (media) all.push(media);
    }
  }
  return all;
}

/**
 * Fetches media recommended for the given seed AniList IDs (flattened across
 * all seeds; seeds are chunked in groups of 50 because of the perPage cap).
 */
export async function queryRecommendations(seedAnilistIds: number[]): Promise<AniListMedia[]> {
  const ids = (Array.isArray(seedAnilistIds) ? seedAnilistIds : []).filter((id) => Number.isFinite(id) && id > 0);
  if (ids.length === 0) return [];

  const results: AniListMedia[] = [];
  for (let offset = 0; offset < ids.length; offset += MAX_PER_PAGE) {
    const chunk = ids.slice(offset, offset + MAX_PER_PAGE);
    const data = await runAniListQuery<{
      Page?: { media?: { recommendations?: { nodes?: (AniListRecommendation | null)[] | null } | null }[] | null } | null;
    }>(
      RECOMMENDATIONS_QUERY,
      {
        ids: chunk,
        page: 1,
        perPage: clampPerPage(chunk.length, 24),
      },
      { priority: 'low' },
    );
    const media = data.Page?.media ?? [];
    for (const m of media) {
      const nodes = m?.recommendations?.nodes ?? [];
      for (const node of nodes) {
        const rec = node?.mediaRecommendation;
        if (rec && rec.id) {
          results.push(rec);
        }
      }
    }
  }
  return results;
}

/**
 * Searches AniList for anime matching `search` (SEARCH_MATCH sort).
 */
export async function querySearch(search: string, perPage = 24): Promise<AniListMedia[]> {
  const data = await runAniListQuery<PageMediaResult>(SEARCH_QUERY, {
    search,
    page: 1,
    perPage: clampPerPage(perPage, 24),
  });
  return (data.Page?.media ?? []).filter((m): m is AniListMedia => !!m);
}

/**
 * Fetches a single anime's full details by AniList ID (null if not found).
 */
export async function queryDetails(
  id: number,
  options?: { priority?: AniListRequestPriority },
): Promise<AniListMedia | null> {
  const data = await runAniListQuery<{ Media?: AniListMedia | null } | null>(
    DETAILS_QUERY,
    { id },
    { priority: options?.priority ?? 'high' },
  );
  return data?.Media ?? null;
}

const franchiseNodeInFlight = new Map<number, Promise<AniListFranchiseNode | null>>();

export async function queryFranchise(id: number): Promise<AniListFranchiseNode | null> {
  const existing = franchiseNodeInFlight.get(id);
  if (existing) return existing;
  const task = runAniListQuery<{ Media?: AniListFranchiseNode | null } | null>(
    FRANCHISE_GRAPH_QUERY,
    { id },
    { priority: 'normal' },
  )
    .then((data) => data?.Media ?? null)
    .finally(() => {
      if (franchiseNodeInFlight.get(id) === task) {
        franchiseNodeInFlight.delete(id);
      }
    });
  franchiseNodeInFlight.set(id, task);
  return task;
}

export async function queryFranchiseGraphBatch(ids: number[], depth: 1 | 2 = 1): Promise<AniListFranchiseNode[]> {
  const unique = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))];
  if (unique.length === 0) return [];
  const query = depth === 2 ? FRANCHISE_GRAPH_BATCH_2HOP_QUERY : FRANCHISE_GRAPH_BATCH_1HOP_QUERY;
  const results: AniListFranchiseNode[] = [];
  for (let offset = 0; offset < unique.length; offset += MAX_PER_PAGE) {
    const chunk = unique.slice(offset, offset + MAX_PER_PAGE);
    const data = await runAniListQuery<{ Page?: { media?: (AniListFranchiseNode | null)[] | null } | null }>(
      query,
      {
        ids: chunk,
        perPage: chunk.length,
      },
      { priority: 'normal' },
    );
    for (const item of data.Page?.media ?? []) {
      if (item) results.push(item);
    }
  }
  return results;
}

export async function queryFranchiseMedia(ids: number[]): Promise<AniListMedia[]> {
  const unique = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))];
  if (unique.length === 0) return [];
  const results: AniListMedia[] = [];
  for (let offset = 0; offset < unique.length; offset += MAX_PER_PAGE) {
    const chunk = unique.slice(offset, offset + MAX_PER_PAGE);
    const data = await runAniListQuery<{ Page?: { media?: (AniListMedia | null)[] | null } | null }>(
      FRANCHISE_MEDIA_QUERY,
      {
        ids: chunk,
        perPage: chunk.length,
      },
      { priority: 'normal' },
    );
    for (const item of data.Page?.media ?? []) {
      if (item) results.push(item);
    }
  }
  return results;
}

import {
  prioritizeCharacters,
  buildInitialPrompt,
  buildHotwords,
  buildFullCharacterNameList,
  RawCharacterEdge,
} from './whisperPrompt';

const CHARACTERS_QUERY = `
  query ($search: String, $id: Int) {
    Media(search: $search, id: $id, type: ANIME) {
      id
      title {
        romaji
        english
        native
      }
      characters(sort: [ROLE, RELEVANCE, ID], perPage: 25) {
        edges {
          role
          node {
            name {
              first
              middle
              last
              full
              native
              alternative
              userPreferred
            }
          }
        }
      }
    }
  }
`;

export interface CharacterQueryResult {
  id: number;
  title: string;
  characters: string[];
  initialPrompt?: string;
  hotwords?: string;
  allCharacterNames?: string[];
}

const charactersCache = new Map<string, CharacterQueryResult>();

/**
 * Automatically retrieves character names for an anime by title or AniList ID.
 * Results are normalized and cached in memory.
 */
export async function queryAnimeCharacters(
  searchOrId: string | number
): Promise<CharacterQueryResult | null> {
  const cacheKey = typeof searchOrId === 'number' ? `id:${searchOrId}` : `search:${searchOrId.toLowerCase().trim()}`;
  if (charactersCache.has(cacheKey)) {
    return charactersCache.get(cacheKey)!;
  }

  const variables = typeof searchOrId === 'number' && Number.isFinite(searchOrId) && searchOrId > 0
    ? { id: searchOrId }
    : { search: String(searchOrId).trim() };

  if (!variables.id && (!variables.search || variables.search.length === 0)) {
    return null;
  }

  try {
    const data = await runAniListQuery<{
      Media?: {
        id: number;
        title?: { romaji?: string | null; english?: string | null; native?: string | null };
        characters?: {
          edges?: RawCharacterEdge[];
        };
      } | null;
    }>(CHARACTERS_QUERY, variables, { priority: 'low' });

    const media = data?.Media;
    if (!media || !media.id) return null;

    const rawEdges: RawCharacterEdge[] = media.characters?.edges || [];
    const prioritized = prioritizeCharacters(rawEdges, 20);

    const title = media.title?.english || media.title?.romaji || variables.search || '';
    const initialPrompt = buildInitialPrompt(prioritized);
    const hotwords = buildHotwords(prioritized, 14);
    const allCharacterNames = buildFullCharacterNameList(prioritized);

    // Display names for UI tags: top characters with spoken or full names
    const names = prioritized.map((c, idx) => (idx < 3 ? c.fullName : c.spokenName));

    const result: CharacterQueryResult = {
      id: media.id,
      title,
      characters: names,
      initialPrompt,
      hotwords,
      allCharacterNames,
    };

    charactersCache.set(cacheKey, result);
    charactersCache.set(`id:${media.id}`, result);
    return result;
  } catch {
    return null;
  }
}
