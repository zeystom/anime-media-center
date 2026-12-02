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
  assert.strictEqual(getDeveloperOverrides(), afterForce);

  setDeveloperOverride('showPerfOverlay', true);
  setDeveloperOverride('fastHeroIdle', true);
  assert.equal(getDeveloperOverrides().showPerfOverlay, true);
  assert.equal(getDeveloperOverrides().fastHeroIdle, true);

  resetDeveloperOverrides();
  assert.deepEqual(getDeveloperOverrides(), {
    forceTrendingHero: false,
    simulateEmptyHome: false,
    showPerfOverlay: false,
    fastHeroIdle: false,
  });

  setDeveloperOverride('simulateEmptyHome', true);
  disableDeveloperMode();
  assert.equal(isDeveloperMode(), false);
  assert.deepEqual(getDeveloperOverrides(), {
    forceTrendingHero: false,
    simulateEmptyHome: false,
    showPerfOverlay: false,
    fastHeroIdle: false,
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

console.log(`\nSummary: ${passCount} passed, ${failCount} failed`);
if (failCount > 0) process.exit(1);
