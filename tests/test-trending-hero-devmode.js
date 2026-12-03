import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');

function resolveTsCandidate(basePath) {
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    path.join(basePath, 'index.ts'),
    path.join(basePath, 'index.tsx'),
  ];
  if (basePath.endsWith('.js')) {
    const withoutJs = basePath.slice(0, -3);
    candidates.push(`${withoutJs}.ts`, `${withoutJs}.tsx`);
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore invalid path checks
    }
  }
  return null;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const candidate = resolveTsCandidate(path.resolve(parentDir, specifier));
      if (candidate) {
        return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith('file:') && (url.endsWith('.ts') || url.endsWith('.tsx'))) {
      const filePath = fileURLToPath(url);
      const raw = fs.readFileSync(filePath, 'utf8');
      const { outputText } = ts.transpileModule(raw, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: 'module', source: outputText, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const {
  TRENDING_HERO_LIMIT,
  HERO_IDLE_TIMEOUT_MS,
  HERO_FAST_DEV_IDLE_TIMEOUT_MS,
  HERO_POINTER_MOVE_THRESHOLD_PX,
  selectTrendingHeroSlides,
  buildHomeHeroSlides,
  hasSignificantPointerMove,
  cleanHeroSynopsis,
  formatHeroMediaFormat,
} = await import('../src/utils/trendingHero.ts');

const {
  isDeveloperMode,
  enableDeveloperMode,
  disableDeveloperMode,
  getDeveloperOverrides,
  setDeveloperOverride,
  resetDeveloperOverrides,
} = await import('../src/utils/devMode.ts');

const {
  hexToHue,
} = await import('../src/utils/color.ts');

const {
  buildHeroBannerCandidates,
  getCachedResolvedHeroBanner,
  prefetchHeroBanner,
  probeCandidatesSmart,
  resetHeroBannerCaches,
} = await import('../src/utils/heroBanner.ts');

let passCount = 0;
let failCount = 0;

function runCase(name, fn) {
  try {
    fn();
    passCount += 1;
    console.log(`PASS: ${name}`);
  } catch (err) {
    failCount += 1;
    console.error(`FAIL: ${name}`);
    console.error(err);
  }
}

async function runAsyncCase(name, fn) {
  try {
    await fn();
    passCount += 1;
    console.log(`PASS: ${name}`);
  } catch (err) {
    failCount += 1;
    console.error(`FAIL: ${name}`);
    console.error(err);
  }
}

function makeItem(id, overrides = {}) {
  return {
    anilistId: id,
    title: `Anime ${id}`,
    posterUrl: `https://cdn.example.com/poster/${id}.jpg`,
    bannerUrl: `https://cdn.example.com/banner/${id}.jpg`,
    averageScore: 84,
    episodesCount: 12,
    format: 'TV',
    status: 'RELEASING',
    isAdult: false,
    genres: ['Action', 'Fantasy'],
    ...overrides,
  };
}

runCase('selectTrendingHeroSlides selects 6 slides by default and preserves trending rank order among banner items', () => {
  assert.equal(TRENDING_HERO_LIMIT, 6);
  const trending = Array.from({ length: 12 }, (_, idx) => makeItem(idx + 1));
  const slides = selectTrendingHeroSlides(trending);
  assert.equal(slides.length, 6);
  assert.deepEqual(
    slides.map((item) => item.anilistId),
    [1, 2, 3, 4, 5, 6],
  );
});

runCase('selectTrendingHeroSlides excludes adult entries, deduplicates IDs, and prioritizes bannerUrl over poster-only items', () => {
  const withSixBanners = [
    makeItem(1, { isAdult: true }),
    makeItem(2, { bannerUrl: null }),
    makeItem(3),
    makeItem(3), // duplicate
    makeItem(4, { bannerUrl: '   ' }),
    makeItem(5),
    makeItem(6),
    makeItem(7),
    makeItem(8),
    makeItem(9),
  ];
  assert.deepEqual(
    selectTrendingHeroSlides(withSixBanners).map((item) => item.anilistId),
    [3, 5, 6, 7, 8, 9],
  );

  // When fewer than 6 banner-backed items exist, poster-only items top up the carousel.
  const sparseBanners = [
    makeItem(1, { isAdult: true }),
    makeItem(2, { bannerUrl: null }),
    makeItem(3),
    makeItem(4, { bannerUrl: '   ' }),
    makeItem(5),
    makeItem(6),
    makeItem(7),
  ];
  assert.deepEqual(
    selectTrendingHeroSlides(sparseBanners).map((item) => item.anilistId),
    [3, 5, 6, 7, 2, 4],
  );
});

runCase('selectTrendingHeroSlides falls back to seasonal items when trending is empty and handles completely empty input', () => {
  const season = [makeItem(101), makeItem(102), makeItem(103)];
  const slides = selectTrendingHeroSlides([], season);
  assert.deepEqual(
    slides.map((item) => item.anilistId),
    [101, 102, 103],
  );
  assert.deepEqual(selectTrendingHeroSlides([], []), []);
});

runCase('cleanHeroSynopsis strips HTML tags and Source notes; formatHeroMediaFormat formats media enums', () => {
  assert.equal(
    cleanHeroSynopsis('<b>Hello</b> <i>World</i><br>(Source: AniList)'),
    'Hello World',
  );
  assert.equal(cleanHeroSynopsis('   '), null);
  assert.equal(cleanHeroSynopsis(null), null);
  assert.equal(formatHeroMediaFormat('TV_SHORT'), 'TV Short');
  assert.equal(formatHeroMediaFormat('MOVIE'), 'Movie');
  assert.equal(formatHeroMediaFormat(''), null);
});

runCase('devMode store maintains stable snapshot identities and resets overrides on disable', () => {
  disableDeveloperMode();
  assert.equal(isDeveloperMode(), false);

  const initialSnap = getDeveloperOverrides();
  assert.deepEqual(initialSnap, {
    forceTrendingHero: false,
    simulateEmptyHome: false,
    showPerfOverlay: false,
    fastHeroIdle: false,
    previewDownloadAnimation: false,
  });
  assert.strictEqual(getDeveloperOverrides(), initialSnap, 'Unchanged snapshot must be referentially stable');

  assert.equal(enableDeveloperMode(), true);
  assert.equal(enableDeveloperMode(), false, 'Second enableDeveloperMode() returns false when already active');
  assert.equal(isDeveloperMode(), true);

  setDeveloperOverride('forceTrendingHero', true);
  const afterForce = getDeveloperOverrides();
  assert.notStrictEqual(afterForce, initialSnap);
  assert.equal(afterForce.forceTrendingHero, true);
  assert.equal(afterForce.simulateEmptyHome, false);
  assert.equal(afterForce.fastHeroIdle, false);
  assert.equal(afterForce.previewDownloadAnimation, false);
  assert.strictEqual(getDeveloperOverrides(), afterForce);

  setDeveloperOverride('showPerfOverlay', true);
  setDeveloperOverride('fastHeroIdle', true);
  setDeveloperOverride('previewDownloadAnimation', true);
  assert.equal(getDeveloperOverrides().showPerfOverlay, true);
  assert.equal(getDeveloperOverrides().fastHeroIdle, true);
  assert.equal(getDeveloperOverrides().previewDownloadAnimation, true);

  resetDeveloperOverrides();
  assert.deepEqual(getDeveloperOverrides(), {
    forceTrendingHero: false,
    simulateEmptyHome: false,
    showPerfOverlay: false,
    fastHeroIdle: false,
    previewDownloadAnimation: false,
  });

  setDeveloperOverride('simulateEmptyHome', true);
  setDeveloperOverride('previewDownloadAnimation', true);
  disableDeveloperMode();
  assert.equal(isDeveloperMode(), false);
  assert.deepEqual(getDeveloperOverrides(), {
    forceTrendingHero: false,
    simulateEmptyHome: false,
    showPerfOverlay: false,
    fastHeroIdle: false,
    previewDownloadAnimation: false,
  });
});

runCase('selectTrendingHeroSlides deduplicates active anime by anilistId or exact normalized title', () => {
  const trending = Array.from({ length: 10 }, (_, idx) =>
    makeItem(idx + 1, { title: idx === 1 ? 'Solo Leveling' : idx === 2 ? 'Solo Leveling Season 2' : `Anime ${idx + 1}` }),
  );
  assert.deepEqual(
    selectTrendingHeroSlides(trending, [], 6, { excludeAnilistId: 2 }).map((item) => item.anilistId),
    [1, 3, 4, 5, 6, 7],
  );
  assert.deepEqual(
    selectTrendingHeroSlides(trending, [], 6, { excludeTitle: 'Solo Leveling!' }).map((item) => item.anilistId),
    [1, 3, 4, 5, 6, 7],
  );
});

runCase('buildHomeHeroSlides returns 6 trending slides without Up Next and 7 distinct slides with Up Next first', () => {
  const trending = Array.from({ length: 10 }, (_, idx) =>
    makeItem(idx + 1, { title: idx === 0 ? 'Local Only Show' : `Anime ${idx + 1}` }),
  );

  const sixSlides = buildHomeHeroSlides(null, trending);
  assert.equal(sixSlides.length, 6);
  assert.equal(sixSlides.every((s) => s.kind === 'trending'), true);
  assert.deepEqual(
    sixSlides.map((s) => s.trendingRank),
    [1, 2, 3, 4, 5, 6],
  );

  const sevenSlides = buildHomeHeroSlides(
    {
      anilistId: 3,
      seasonName: 'Anime 3',
      episode: { filePath: 'D:/Anime/Show/ep05.mkv' },
      isUpNext: true,
    },
    trending,
  );
  assert.equal(sevenSlides.length, 7);
  assert.equal(sevenSlides[0].kind, 'upNext');
  assert.equal(sevenSlides[0].anilistId, 3);
  const trailingIds = sevenSlides.slice(1).map((s) => s.anilistId);
  assert.deepEqual(trailingIds, [1, 2, 4, 5, 6, 7]);
  assert.equal(trailingIds.includes(3), false);
  assert.deepEqual(
    sevenSlides.slice(1).map((s) => s.trendingRank),
    [1, 2, 3, 4, 5, 6],
  );

  // Local-only Up Next (anilistId == null) still deduplicates by normalized title & builds 7 slides
  const localSevenSlides = buildHomeHeroSlides(
    {
      anilistId: null,
      seasonName: 'Local Only Show',
      episode: { filePath: 'D:/Anime/LocalOnly/ep01.mkv' },
      isUpNext: false,
    },
    trending,
  );
  assert.equal(localSevenSlides.length, 7);
  assert.equal(localSevenSlides[0].kind, 'upNext');
  assert.equal(localSevenSlides[0].anilistId, null);
  assert.deepEqual(
    localSevenSlides.slice(1).map((s) => s.anilistId),
    [2, 3, 4, 5, 6, 7],
  );
});

runCase('idle threshold constants and pointer micro-jitter filter behave cleanly', () => {
  assert.equal(HERO_IDLE_TIMEOUT_MS, 120_000);
  assert.equal(HERO_FAST_DEV_IDLE_TIMEOUT_MS, 5_000);
  assert.equal(HERO_POINTER_MOVE_THRESHOLD_PX, 12);

  assert.equal(hasSignificantPointerMove(null, { x: 100, y: 100 }), false);
  assert.equal(hasSignificantPointerMove({ x: 100, y: 100 }, { x: 105, y: 106 }), false);
  assert.equal(hasSignificantPointerMove({ x: 100, y: 100 }, { x: 112, y: 100 }), true);
  assert.equal(hasSignificantPointerMove({ x: 100, y: 100 }, { x: 110, y: 110 }), true);
});

runCase('hexToHue extracts hue for saturated colors and rejects invalid or gray hex values', () => {
  assert.equal(hexToHue('#ff0000'), 0);
  assert.equal(hexToHue('#0f0'), 120);
  assert.equal(hexToHue('#0000ff'), 240);
  assert.equal(hexToHue('#808080'), null);
  assert.equal(hexToHue('#ffffff'), null);
  assert.equal(hexToHue('#050505'), null);
  assert.equal(hexToHue('invalid'), null);
  assert.equal(hexToHue(null), null);
});

await runAsyncCase('probeCandidatesSmart exits early on first HD widescreen winner without probing remaining candidates', async () => {
  resetHeroBannerCaches();
  const started = [];
  const released = [];
  const candidates = buildHeroBannerCandidates(
    ['https://cdn.example.com/s1.jpg', 'https://cdn.example.com/s2.jpg'],
    ['https://cdn.example.com/b1.jpg', 'https://cdn.example.com/b2.jpg'],
  );
  const res = await probeCandidatesSmart(candidates, {
    staggerMs: 50,
    maxConcurrent: 2,
    probeFn: (url) => {
      started.push(url);
      return {
        promise: new Promise((resolve) => {
          setTimeout(() => {
            if (url.endsWith('s1.jpg')) resolve({ dim: { w: 1920, h: 1080 }, timedOut: false });
            else resolve({ dim: { w: 1920, h: 1080 }, timedOut: false });
          }, 10);
        }),
        release: () => released.push(url),
      };
    },
  });
  assert.equal(res.winner, 'https://cdn.example.com/s1.jpg');
  assert.equal(res.winnerIsClean, true);
  assert.deepEqual(started, ['https://cdn.example.com/s1.jpg']);
  assert.deepEqual(released, []);
});

await runAsyncCase('probeCandidatesSmart falls back to next HD candidate when earlier candidate is 404 or boxy', async () => {
  resetHeroBannerCaches();
  const started = [];
  const candidates = buildHeroBannerCandidates(
    ['https://cdn.example.com/404.jpg', 'https://cdn.example.com/boxy.jpg', 'https://cdn.example.com/hd.jpg'],
    ['https://cdn.example.com/unused.jpg'],
  );
  const res = await probeCandidatesSmart(candidates, {
    staggerMs: 80,
    maxConcurrent: 2,
    probeFn: (url) => {
      started.push(url);
      return {
        promise: new Promise((resolve) => {
          setTimeout(() => {
            resolve(
              url.endsWith('404.jpg')
                ? { dim: null, timedOut: false }
                : url.endsWith('boxy.jpg')
                  ? { dim: { w: 800, h: 600 }, timedOut: false }
                  : { dim: { w: 1920, h: 1080 }, timedOut: false },
            );
          }, 10);
        }),
        release: () => {},
      };
    },
  });
  assert.equal(res.winner, 'https://cdn.example.com/hd.jpg');
  assert.equal(res.winnerIsClean, true);
  assert.equal(started.includes('https://cdn.example.com/unused.jpg'), false);
});

await runAsyncCase('probeCandidatesSmart never marks non-HD 1900x400 strip fallback as winnerIsClean (uncached or cached)', async () => {
  resetHeroBannerCaches();
  const prevWindow = globalThis.window;
  const prevImage = globalThis.Image;
  const saved = [];
  globalThis.window = {
    setTimeout,
    clearTimeout,
    electronAPI: {
      getCachedHeroBanners: async () => ({}),
      saveCachedHeroBanner: async (id, url) => {
        saved.push({ id, url });
      },
    },
  };
  globalThis.Image = class MockImage {
    set src(url) {
      queueMicrotask(() => {
        if (url.includes('strip-1900x400')) {
          this.naturalWidth = 1900;
          this.naturalHeight = 400;
        } else {
          this.naturalWidth = 1920;
          this.naturalHeight = 1080;
        }
        this.onload?.();
      });
    }
  };
  try {
    const stripOnly = buildHeroBannerCandidates(['https://cdn.example.com/strip-1900x400.jpg'], []);
    const first = await probeCandidatesSmart(stripOnly, { staggerMs: 10, maxConcurrent: 2 });
    assert.equal(first.winner, 'https://cdn.example.com/strip-1900x400.jpg');
    assert.equal(first.winnerIsClean, false, 'uncached 1900x400 strip must NOT be treated as cache-worthy clean winner');

    const second = await probeCandidatesSmart(stripOnly, { staggerMs: 10, maxConcurrent: 2 });
    assert.equal(second.winner, 'https://cdn.example.com/strip-1900x400.jpg');
    assert.equal(second.winnerIsClean, false, 'cached 1900x400 strip must still return winnerIsClean: false');

    // prefetchHeroBanner displays the 1900x400 fallback without locking RAM or persisting to disk,
    // and later upgrades seamlessly to HD when richer candidates arrive.
    const fallbackWinner = await prefetchHeroBanner(4242, stripOnly);
    assert.equal(fallbackWinner, 'https://cdn.example.com/strip-1900x400.jpg');
    assert.equal(getCachedResolvedHeroBanner(4242), undefined);
    assert.deepEqual(saved, []);

    const upgradedCandidates = buildHeroBannerCandidates(
      ['https://cdn.example.com/hd-season.jpg', 'https://cdn.example.com/strip-1900x400.jpg'],
      ['https://cdn.example.com/hd-series.jpg'],
    );
    const hdWinner = await prefetchHeroBanner(4242, upgradedCandidates);
    assert.equal(hdWinner, 'https://cdn.example.com/hd-season.jpg');
    assert.equal(getCachedResolvedHeroBanner(4242), 'https://cdn.example.com/hd-season.jpg');
    assert.deepEqual(saved, [{ id: 4242, url: 'https://cdn.example.com/hd-season.jpg' }]);
  } finally {
    resetHeroBannerCaches();
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevImage === undefined) delete globalThis.Image;
    else globalThis.Image = prevImage;
  }
});

await runAsyncCase('probeCandidatesSmart marks winnerIsClean false when higher-priority season candidate times out', async () => {
  resetHeroBannerCaches();
  const candidates = buildHeroBannerCandidates(
    ['https://cdn.example.com/slow-season.jpg'],
    ['https://cdn.example.com/fast-series-hd.jpg'],
  );
  const res = await probeCandidatesSmart(candidates, {
    staggerMs: 10,
    maxConcurrent: 2,
    probeFn: (url) => ({
      promise: Promise.resolve(
        url.includes('slow-season')
          ? { dim: null, timedOut: true }
          : { dim: { w: 1920, h: 1080 }, timedOut: false },
      ),
      release: () => {},
    }),
  });
  assert.equal(res.winner, 'https://cdn.example.com/fast-series-hd.jpg');
  assert.equal(res.winnerIsClean, false);
});

const { createHoverPrefetchCoordinator } = await import('../src/utils/hoverPrefetch.ts');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

await runAsyncCase('hoverPrefetch skips work on rapid cursor sweeps cancelled before dwellMs', async () => {
  let detailsCalls = 0;
  let episodesCalls = 0;
  let fastSourcesCalls = 0;
  let remoteCalls = 0;
  let imgCalls = 0;

  const coord = createHoverPrefetchCoordinator({
    dwellMs: 40,
    stage2DelayMs: 40,
    cooldownMs: 0,
    isDocumentVisible: () => true,
    isScrollActive: () => false,
    warmCatalogDetails: () => { detailsCalls += 1; },
    warmRemoteEpisodes: () => { episodesCalls += 1; },
    getFastHeroBannerSources: async () => { fastSourcesCalls += 1; return {}; },
    getRemoteEpisodes: async () => { remoteCalls += 1; return { episodes: [] }; },
    getCachedResolvedHeroBanner: () => undefined,
    warmImage: async () => { imgCalls += 1; },
  });

  // Simulate dragging quickly across 6 cards without resting.
  for (const id of [101, 102, 103, 104, 105, 106]) {
    coord.schedule({ anilistId: id, bannerUrl: `https://cdn.example.com/${id}.jpg` });
    await sleep(8);
  }
  coord.cancel(106);
  await sleep(90);

  assert.equal(detailsCalls, 0);
  assert.equal(episodesCalls, 0);
  assert.equal(fastSourcesCalls, 0);
  assert.equal(remoteCalls, 0);
  assert.equal(imgCalls, 0);
  coord.reset();
});

await runAsyncCase('hoverPrefetch blocks all warming while scroll is active', async () => {
  let stage1Calls = 0;
  const coord = createHoverPrefetchCoordinator({
    dwellMs: 25,
    stage2DelayMs: 25,
    cooldownMs: 0,
    isDocumentVisible: () => true,
    isScrollActive: () => true,
    warmCatalogDetails: () => { stage1Calls += 1; },
    warmRemoteEpisodes: () => { stage1Calls += 1; },
    getFastHeroBannerSources: async () => { stage1Calls += 1; return {}; },
    getRemoteEpisodes: async () => { stage1Calls += 1; return { episodes: [] }; },
    getCachedResolvedHeroBanner: () => undefined,
    warmImage: async () => { stage1Calls += 1; },
  });

  coord.schedule({ anilistId: 201, bannerUrl: 'https://cdn.example.com/201.jpg' });
  await sleep(80);
  assert.equal(stage1Calls, 0);
  coord.reset();
});

await runAsyncCase('hoverPrefetch warms Stage 1 & bounded Stage 2 (logo + max 6 thumbs, concurrency 2) and deduplicates repeats', async () => {
  const events = [];
  let activeImgs = 0;
  let maxActiveImgs = 0;

  const coord = createHoverPrefetchCoordinator({
    dwellMs: 25,
    stage2DelayMs: 30,
    cooldownMs: 0,
    isDocumentVisible: () => true,
    isScrollActive: () => false,
    getCachedResolvedHeroBanner: () => undefined,
    warmCatalogDetails: (id) => events.push(`details:${id}`),
    warmRemoteEpisodes: (id) => events.push(`epWarm:${id}`),
    getFastHeroBannerSources: async (id) => {
      events.push(`fastBanner:${id}`);
      return {
        kitsuBannerUrl: 'https://cdn.example.com/kitsu-hd.jpg',
        logoUrl: 'https://cdn.example.com/logo.png',
      };
    },
    prefetchHeroBanner: async (id, candidates) => {
      events.push(`heroProbe:${id}:${candidates.length}`);
      return candidates[0]?.url ?? null;
    },
    getRemoteEpisodes: async (id) => {
      events.push(`remoteEps:${id}`);
      return {
        logoUrl: 'https://cdn.example.com/logo.png',
        episodes: Array.from({ length: 12 }, (_, idx) => ({
          episode: idx + 1,
          thumbnailUrl: `https://cdn.example.com/ep-${idx + 1}.jpg`,
        })),
      };
    },
    warmImage: async (url) => {
      activeImgs += 1;
      if (activeImgs > maxActiveImgs) maxActiveImgs = activeImgs;
      events.push(`img:${url}`);
      await sleep(8);
      activeImgs -= 1;
    },
  });

  coord.schedule({ anilistId: 301, bannerUrl: 'https://cdn.example.com/fallback.jpg' });
  await sleep(160);

  assert.ok(events.includes('details:301'));
  assert.ok(events.includes('epWarm:301'));
  assert.ok(events.includes('fastBanner:301'));
  assert.ok(events.includes('heroProbe:301:2'));
  assert.ok(events.includes('remoteEps:301'));

  const imgEvents = events.filter((e) => e.startsWith('img:'));
  assert.equal(imgEvents.length, 7, 'Must warm deduplicated clearlogo + first 6 episode thumbnails only');
  assert.ok(maxActiveImgs <= 2, `Image concurrency exceeded 2: ${maxActiveImgs}`);

  // Repeat hover within TTL performs zero additional work.
  const countBeforeRepeat = events.length;
  coord.schedule({ anilistId: 301, bannerUrl: 'https://cdn.example.com/fallback.jpg' });
  await sleep(120);
  assert.equal(events.length, countBeforeRepeat);
  coord.reset();
});

await runAsyncCase('hoverPrefetch enforces cooldown, aborts previous thumbs on switch, and caps sliding-window bursts', async () => {
  let fakeNow = 10_000;
  const started = [];
  const abortedUrls = [];

  const coord = createHoverPrefetchCoordinator({
    now: () => fakeNow,
    dwellMs: 15,
    stage2DelayMs: 20,
    cooldownMs: 1200,
    windowMs: 15_000,
    maxPrefetchesPerWindow: 4,
    isDocumentVisible: () => true,
    isScrollActive: () => false,
    getCachedResolvedHeroBanner: () => 'already-cached',
    warmCatalogDetails: (id) => started.push({ id, at: fakeNow }),
    warmRemoteEpisodes: () => {},
    getRemoteEpisodes: async (id) => ({
      episodes: [{ episode: 1, thumbnailUrl: `https://cdn.example.com/${id}-ep1.jpg` }],
    }),
    warmImage: (url, signal) => new Promise((resolve) => {
      if (signal.aborted) {
        abortedUrls.push(url);
        resolve();
        return;
      }
      signal.addEventListener('abort', () => {
        abortedUrls.push(url);
        resolve();
      }, { once: true });
    }),
  });

  // Start card 401 -> enters Stage 2 and sits in-flight warming thumb
  coord.schedule({ anilistId: 401 });
  await sleep(60);
  assert.deepEqual(started.map((s) => s.id), [401]);

  // Hop immediately inside cooldown window -> waits out cooldown instead of firing immediately
  fakeNow += 400;
  coord.schedule({ anilistId: 402 });
  assert.ok(abortedUrls.includes('https://cdn.example.com/401-ep1.jpg'), 'Switching cards must abort previous in-flight thumbnail warm');
  await sleep(30);
  assert.equal(started.length, 1, 'Must wait out remaining cooldown instead of firing inside 1200ms');
  coord.cancel(402);

  // Trigger 4 total prefetches spaced > cooldown within 15s window; 5th must be rejected by sliding budget.
  for (const id of [402, 403, 404, 405]) {
    fakeNow += 1500;
    coord.schedule({ anilistId: id });
    await sleep(35);
  }
  assert.deepEqual(started.map((s) => s.id), [401, 402, 403, 404], 'Sliding window must cap new prefetches to 4 per 15s');
  coord.reset();
});

console.log(`\nSummary: ${passCount} passed, ${failCount} failed`);
if (failCount > 0) process.exit(1);
