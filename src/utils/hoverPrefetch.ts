import type { HeroBannerSources, RemoteEpisodesResult } from '../types';
import {
  buildHeroBannerCandidates,
  getCachedResolvedHeroBanner,
  prefetchHeroBanner,
  type HeroBannerCandidate,
} from './heroBanner';
import { isScrollActive } from './scrollState';

export interface HoverPrefetchTarget {
  anilistId: number;
  bannerUrl?: string | null;
  dwellMs?: number;
}

export interface HoverPrefetchCoordinatorDeps {
  warmCatalogDetails?: (anilistId: number) => void;
  warmRemoteEpisodes?: (anilistId: number) => void;
  getFastHeroBannerSources?: (anilistId: number) => Promise<HeroBannerSources | null | undefined>;
  getRemoteEpisodes?: (anilistId: number) => Promise<RemoteEpisodesResult | null | undefined>;
  getCachedResolvedHeroBanner?: (anilistId?: number | null) => string | undefined;
  buildHeroBannerCandidates?: typeof buildHeroBannerCandidates;
  prefetchHeroBanner?: (anilistId: number, candidates: HeroBannerCandidate[]) => Promise<string | null>;
  warmImage?: (url: string, signal: AbortSignal, timeoutMs: number) => Promise<void>;
  isScrollActive?: () => boolean;
  isDocumentVisible?: () => boolean;
  now?: () => number;
  dwellMs?: number;
  stage2DelayMs?: number;
  cooldownMs?: number;
  windowMs?: number;
  maxPrefetchesPerWindow?: number;
  maxWarmedCache?: number;
  warmedTtlMs?: number;
  maxEpisodeThumbs?: number;
  imageConcurrency?: number;
  imageTimeoutMs?: number;
}

const DEFAULT_DWELL_MS = 450;
const DEFAULT_STAGE2_DELAY_MS = 500;
const DEFAULT_COOLDOWN_MS = 1200;
const DEFAULT_WINDOW_MS = 15_000;
const DEFAULT_MAX_PREFETCHES_PER_WINDOW = 4;
const DEFAULT_MAX_WARMED_CACHE = 40;
const DEFAULT_WARMED_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_EPISODE_THUMBS = 6;
const DEFAULT_IMAGE_CONCURRENCY = 2;
const DEFAULT_IMAGE_TIMEOUT_MS = 5000;

function isHttpUrl(url: unknown): url is string {
  return typeof url === 'string' && /^https?:\/\//i.test(url.trim());
}

function defaultWarmImage(url: string, signal: AbortSignal, timeoutMs: number): Promise<void> {
  if (signal.aborted || typeof Image === 'undefined') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    let img: HTMLImageElement | null = new Image();
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      signal.removeEventListener('abort', onAbort);
      if (img) {
        img.onload = null;
        img.onerror = null;
        img = null;
      }
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const onAbort = () => {
      if (img) {
        try {
          img.src = '';
        } catch {}
      }
      finish();
    };

    signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      onAbort();
    }, timeoutMs);

    img.decoding = 'async';
    try {
      (img as HTMLImageElement & { fetchPriority?: string }).fetchPriority = 'low';
    } catch {}
    img.onload = () => {
      if (signal.aborted) {
        finish();
        return;
      }
      if (img && typeof img.decode === 'function') {
        img.decode().then(finish, finish);
      } else {
        finish();
      }
    };
    img.onerror = finish;
    img.src = url;
  });
}

/**
 * Coordinates two-stage speculative preloading of an anime's detail page data
 * (synopsis/details, hero banner, clearlogo, and first episode thumbnails)
 * while enforcing dwell gating, single-slot cancellation, cooldown, sliding
 * rate budget, scroll blocking, and LRU deduplication.
 */
export function createHoverPrefetchCoordinator(deps: HoverPrefetchCoordinatorDeps = {}) {
  const nowFn = deps.now ?? (() => Date.now());
  const defaultDwellMs = deps.dwellMs ?? DEFAULT_DWELL_MS;
  const stage2DelayMs = deps.stage2DelayMs ?? DEFAULT_STAGE2_DELAY_MS;
  const cooldownMs = deps.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  const windowMs = deps.windowMs ?? DEFAULT_WINDOW_MS;
  const maxPrefetchesPerWindow = deps.maxPrefetchesPerWindow ?? DEFAULT_MAX_PREFETCHES_PER_WINDOW;
  const maxWarmedCache = deps.maxWarmedCache ?? DEFAULT_MAX_WARMED_CACHE;
  const warmedTtlMs = deps.warmedTtlMs ?? DEFAULT_WARMED_TTL_MS;
  const maxEpisodeThumbs = deps.maxEpisodeThumbs ?? DEFAULT_MAX_EPISODE_THUMBS;
  const imageConcurrency = Math.max(1, deps.imageConcurrency ?? DEFAULT_IMAGE_CONCURRENCY);
  const imageTimeoutMs = deps.imageTimeoutMs ?? DEFAULT_IMAGE_TIMEOUT_MS;

  const isScrollBlocked = () => (deps.isScrollActive ? deps.isScrollActive() : isScrollActive());
  const isVisible = () => {
    if (deps.isDocumentVisible) return deps.isDocumentVisible();
    return typeof document === 'undefined' || document.visibilityState === 'visible';
  };
  const checkHeroBannerCache = deps.getCachedResolvedHeroBanner ?? getCachedResolvedHeroBanner;
  const buildCandidates = deps.buildHeroBannerCandidates ?? buildHeroBannerCandidates;
  const runHeroPrefetch = deps.prefetchHeroBanner ?? prefetchHeroBanner;
  const warmImageFn = deps.warmImage ?? defaultWarmImage;

  const warmedAtById = new Map<number, number>();
  const recentStarts: number[] = [];
  let lastStartAt = 0;

  let activeGeneration = 0;
  let activeAnilistId: number | null = null;
  let stage1Timer: ReturnType<typeof setTimeout> | null = null;
  let stage2Timer: ReturnType<typeof setTimeout> | null = null;
  let activeAbort: AbortController | null = null;

  function pruneWindow(now: number): void {
    while (recentStarts.length > 0 && now - recentStarts[0] >= windowMs) {
      recentStarts.shift();
    }
  }

  function isRecentlyWarmed(anilistId: number, now: number): boolean {
    const ts = warmedAtById.get(anilistId);
    if (ts === undefined) return false;
    if (now - ts >= warmedTtlMs) {
      warmedAtById.delete(anilistId);
      return false;
    }
    return true;
  }

  function markWarmed(anilistId: number, now: number): void {
    warmedAtById.delete(anilistId);
    if (warmedAtById.size >= maxWarmedCache) {
      const oldestKey = warmedAtById.keys().next().value;
      if (oldestKey !== undefined) warmedAtById.delete(oldestKey);
    }
    warmedAtById.set(anilistId, now);
  }

  function clearPendingWork(): void {
    activeGeneration += 1;
    activeAnilistId = null;
    if (stage1Timer !== null) {
      clearTimeout(stage1Timer);
      stage1Timer = null;
    }
    if (stage2Timer !== null) {
      clearTimeout(stage2Timer);
      stage2Timer = null;
    }
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
  }

  async function warmImagesBounded(urls: string[], generation: number, signal: AbortSignal): Promise<boolean> {
    if (urls.length === 0) return true;
    let cursor = 0;
    const workerCount = Math.min(imageConcurrency, urls.length);

    const runWorker = async () => {
      while (!signal.aborted && generation === activeGeneration) {
        if (isScrollBlocked() || !isVisible()) {
          activeAbort?.abort();
          return;
        }
        const index = cursor++;
        if (index >= urls.length) return;
        const url = urls[index];
        await warmImageFn(url, signal, imageTimeoutMs).catch(() => {});
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    return !signal.aborted && generation === activeGeneration;
  }

  function schedule(target: HoverPrefetchTarget): void {
    const anilistId = Math.trunc(Number(target?.anilistId));
    if (!Number.isFinite(anilistId) || anilistId <= 0) return;

    const now = nowFn();
    if (isRecentlyWarmed(anilistId, now)) {
      return;
    }

    if (activeAnilistId === anilistId && (stage1Timer !== null || stage2Timer !== null || activeAbort !== null)) {
      return;
    }

    clearPendingWork();
    const generation = activeGeneration;
    activeAnilistId = anilistId;
    const dwellMs = typeof target.dwellMs === 'number' && target.dwellMs >= 0 ? target.dwellMs : defaultDwellMs;

    const stillActive = () =>
      generation === activeGeneration &&
      activeAnilistId === anilistId &&
      !isScrollBlocked() &&
      isVisible();

    const tryStartStage1 = () => {
      stage1Timer = null;
      if (!stillActive()) {
        if (generation === activeGeneration) clearPendingWork();
        return;
      }

      const startNow = nowFn();
      if (isRecentlyWarmed(anilistId, startNow)) {
        clearPendingWork();
        return;
      }

      pruneWindow(startNow);
      if (recentStarts.length >= maxPrefetchesPerWindow) {
        // Sliding-window cap reached: drop gracefully instead of queuing burst work.
        clearPendingWork();
        return;
      }

      const elapsedSinceLast = lastStartAt > 0 ? startNow - lastStartAt : cooldownMs;
      if (elapsedSinceLast < cooldownMs) {
        const remaining = cooldownMs - elapsedSinceLast;
        stage1Timer = setTimeout(tryStartStage1, remaining);
        return;
      }

      lastStartAt = startNow;
      recentStarts.push(startNow);

      const abortController = new AbortController();
      activeAbort = abortController;

      const api = typeof window !== 'undefined' ? window.electronAPI : undefined;
      const warmDetails = deps.warmCatalogDetails ?? api?.warmCatalogDetails;
      const warmEpisodes = deps.warmRemoteEpisodes ?? api?.warmRemoteEpisodes;
      const fetchFastSources = deps.getFastHeroBannerSources ?? api?.getFastHeroBannerSources;
      const fetchRemoteEpisodes = deps.getRemoteEpisodes ?? api?.getRemoteEpisodes;

      try {
        warmDetails?.(anilistId);
      } catch {}
      try {
        warmEpisodes?.(anilistId);
      } catch {}

      let resolvedLogoUrl: string | null = null;
      const fastSourcesPromise: Promise<HeroBannerSources | null | undefined> =
        checkHeroBannerCache(anilistId) === undefined && fetchFastSources
          ? fetchFastSources(anilistId)
              .then((sources) => {
                if (isHttpUrl(sources?.logoUrl)) {
                  resolvedLogoUrl = sources!.logoUrl!.trim();
                }
                if (!stillActive() || !sources) return sources;
                const candidates = buildCandidates(
                  [
                    sources.kitsuBannerUrl,
                    sources.tvdbSeasonBannerUrl,
                    sources.aniListBannerUrl,
                    target.bannerUrl,
                  ],
                  [sources.bannerUrl, sources.fallbackBannerUrl],
                );
                if (candidates.length > 0) {
                  void runHeroPrefetch(anilistId, candidates).catch(() => null);
                }
                return sources;
              })
              .catch(() => null)
          : Promise.resolve(null);

      stage2Timer = setTimeout(() => {
        stage2Timer = null;
        if (!stillActive() || abortController.signal.aborted) return;

        void (async () => {
          await fastSourcesPromise;
          if (!stillActive() || abortController.signal.aborted) return;

          const remoteResult = fetchRemoteEpisodes
            ? await fetchRemoteEpisodes(anilistId).catch(() => null)
            : null;
          if (!stillActive() || abortController.signal.aborted) return;

          const imageUrls: string[] = [];
          const seen = new Set<string>();
          const pushUrl = (candidate: unknown) => {
            if (!isHttpUrl(candidate)) return;
            const trimmed = candidate.trim();
            if (seen.has(trimmed)) return;
            seen.add(trimmed);
            imageUrls.push(trimmed);
          };

          pushUrl(resolvedLogoUrl);
          pushUrl(remoteResult?.logoUrl);
          const episodes = Array.isArray(remoteResult?.episodes) ? remoteResult!.episodes : [];
          for (const ep of episodes.slice(0, maxEpisodeThumbs)) {
            pushUrl(ep?.thumbnailUrl);
          }

          const finished = await warmImagesBounded(imageUrls, generation, abortController.signal);
          if (finished && generation === activeGeneration && activeAnilistId === anilistId) {
            markWarmed(anilistId, nowFn());
          }
        })();
      }, stage2DelayMs);
    };

    stage1Timer = setTimeout(tryStartStage1, dwellMs);
  }

  function cancel(anilistId?: number): void {
    if (anilistId !== undefined && activeAnilistId !== anilistId) {
      return;
    }
    clearPendingWork();
  }

  function reset(): void {
    clearPendingWork();
    warmedAtById.clear();
    recentStarts.length = 0;
    lastStartAt = 0;
  }

  return {
    schedule,
    cancel,
    reset,
  };
}

const defaultCoordinator = createHoverPrefetchCoordinator();

export function scheduleHoverDetailPrefetch(target: HoverPrefetchTarget): void {
  defaultCoordinator.schedule(target);
}

export function cancelHoverDetailPrefetch(anilistId?: number): void {
  defaultCoordinator.cancel(anilistId);
}
