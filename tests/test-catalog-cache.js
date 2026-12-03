/**
 * Offline test battery for the Phase 2 catalog backend:
 *   electron/anilist.ts, electron/catalog.ts, electron/aniZip.ts, electron/userLibrary.ts
 *
 * No network dependency: global fetch is intercepted (graphql.anilist.co /
 * api.ani.zip) and answered with fixture JSON, and every network call is
 * counted so cache behavior (TTL, in-flight dedup, stale fallback) can be
 * asserted precisely.
 *
 * electron is shimmed through module customization hooks so the real
 * storage.ts chain (used by catalog/aniZip for the metadata cache dir) loads
 * under plain Node. A load hook transpiles .ts via the repo's typescript
 * package because storage.ts has type-only named imports that Node's native
 * type stripping does not elide.
 *
 * Run: node test-catalog-cache.js
 */
import { registerHooks } from 'node:module';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

let passedTests = 0;
let failedTests = 0;
async function runTest(name, fn) {
  try {
    await fn();
    passedTests++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failedTests++;
    console.error(`  [FAIL] ${name}: ${err.message}`);
    process.exitCode = 1;
  }
}

// ---------------------------------------------------------------------------
// Environment: fast-but-real AniList queue spacing (module reads this at load,
// must be set before any electron/* import).
// ---------------------------------------------------------------------------
process.env.ANILIST_MIN_SPACING_MS = '150';

const TEST_USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-catalog-test-'));
const METADATA_CACHE_DIR = path.join(TEST_USER_DATA, 'metadata_cache');

// --- electron mock (temp module outside the repo, resolve hook points at it)
const electronMockFile = path.join(TEST_USER_DATA, 'electron-mock.mjs');
fs.writeFileSync(
  electronMockFile,
  `export const app = { getPath: (name) => ${JSON.stringify(TEST_USER_DATA)} };\nexport default { app };\n`,
  'utf-8'
);
const electronMockUrl = pathToFileURL(electronMockFile).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') {
      return { url: electronMockUrl, shortCircuit: true };
    }
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      // Extensionless relative imports inside the legacy TS graph (storage.ts)
      if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.[a-z]+$/i.test(specifier)) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    const cleanPath = url.split('?')[0];
    if (cleanPath.endsWith('.ts')) {
      const filePath = fileURLToPath(cleanPath);
      const source = fs.readFileSync(filePath, 'utf-8');
      const out = ts.transpileModule(source, {
        fileName: filePath,
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      });
      return { format: 'module', source: out.outputText, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

// ---------------------------------------------------------------------------
// Global fetch mock
// ---------------------------------------------------------------------------
const fetchCalls = [];
let fetchHandler = null;

function jsonResponse(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    json: async () => body,
  };
}

globalThis.fetch = async (url, init = {}) => {
  fetchCalls.push({ url: String(url), init, at: Date.now() });
  if (typeof fetchHandler !== 'function') {
    return jsonResponse(500, { error: 'test fetch handler not configured' });
  }
  return fetchHandler(String(url), init);
};

function anilistCalls() {
  return fetchCalls.filter((c) => c.url.startsWith('https://graphql.anilist.co'));
}
function anizipCalls() {
  return fetchCalls.filter((c) => c.url.startsWith('https://api.ani.zip'));
}
function resetFetchCalls() {
  fetchCalls.length = 0;
}
function resetDiskCache() {
  fs.rmSync(METADATA_CACHE_DIR, { recursive: true, force: true });
}
function diskCacheFile(name) {
  return path.join(METADATA_CACHE_DIR, name);
}
let catalogInstanceId = 0;
async function freshCatalog() {
  catalogInstanceId++;
  return import(`../electron/catalog.ts?instance=${catalogInstanceId}`);
}
let anizipInstanceId = 0;
async function freshAniZip() {
  anizipInstanceId++;
  return import(`../electron/aniZip.ts?instance=${anizipInstanceId}`);
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
function rawMedia(id, overrides = {}) {
  return {
    id,
    idMal: 1000 + id,
    countryOfOrigin: 'JP',
    title: { romaji: `Romaji ${id}`, english: `English ${id}`, native: `Native ${id}` },
    synonyms: [`Alt ${id}`],
    coverImage: { extraLarge: `https://img/poster-${id}-xl.jpg`, large: `https://img/poster-${id}.jpg` },
    bannerImage: `https://img/banner-${id}.jpg`,
    description: `<p>Hello <b>world</b> ${id}!<br>Second line.</p>`,
    genres: ['Action', 'Comedy'],
    tags: [{ name: 'TagA', rank: 90 }, { name: 'TagB', rank: 40 }],
    averageScore: 85,
    episodes: 12,
    duration: 24,
    format: 'TV',
    status: 'RELEASING',
    season: 'FALL',
    seasonYear: 2026,
    nextAiringEpisode: { episode: 3, airingAt: 1799999999, timeUntilAiring: 123456 },
    studios: { nodes: [{ name: 'Studio X' }] },
    ...overrides,
  };
}

const TRENDING_FIXTURE = [rawMedia(11), rawMedia(12), rawMedia(13)];
const POPULAR_SEASON_FIXTURE = [rawMedia(21), rawMedia(22)];
const ALL_TIME_FIXTURE = [rawMedia(31), rawMedia(32)];
const SEARCH_FIXTURE = [rawMedia(41), rawMedia(42)];
const DETAILS_FIXTURE = rawMedia(154587);

let SCHEDULE_FIXTURE = [];
const REC_NODES = {
  101: [
    { rating: 100, mediaRecommendation: rawMedia(201, { averageScore: 88 }) },
    { rating: 10, mediaRecommendation: rawMedia(301, { averageScore: 76 }) },
  ],
  102: [
    { rating: 90, mediaRecommendation: rawMedia(201, { averageScore: 88 }) },
    { rating: 5, mediaRecommendation: rawMedia(401, { averageScore: 70 }) },
  ],
  103: [
    { rating: 70, mediaRecommendation: rawMedia(301, { averageScore: 76 }) },
    { rating: 3, mediaRecommendation: rawMedia(101, { averageScore: 99 }) },
  ],
};

function anilistHandler(url, init) {
  const body = JSON.parse(init.body || '{}');
  const query = body.query || '';
  const vars = body.variables || {};
  const page = vars.page || 1;
  const perPage = vars.perPage || 24;

  if (query.includes('airingSchedules')) {
    const from = vars.airingAt_greater ?? vars.from;
    const to = vars.airingAt_lesser ?? vars.to;
    const filtered = SCHEDULE_FIXTURE.filter((e) => e.airingAt > from && e.airingAt < to);
    const slice = filtered.slice((page - 1) * perPage, page * perPage);
    return jsonResponse(200, {
      data: {
        Page: {
          airingSchedules: slice.map((e) => ({ episode: e.episode, airingAt: e.airingAt, media: e.media })),
        },
      },
    });
  }
  if (query.includes('genre0:')) {
    const data = {};
    for (let g = 0; g < 5; g++) {
      const genre = vars[`genre${g}`] || `Genre${g}`;
      const list = [];
      for (let i = 0; i < 40; i++) {
        const id = 80000 + g * 100 + i;
        const averageScore = i < 30 ? 85 - (i % 15) : i < 36 ? 55 : null;
        list.push(rawMedia(id, { genres: [genre], averageScore }));
      }
      data[`genre${g}`] = { media: list };
    }
    return jsonResponse(200, { data });
  }
  if (query.includes('TRENDING_DESC')) {
    return jsonResponse(200, { data: { Page: { media: TRENDING_FIXTURE.slice((page - 1) * perPage, page * perPage) } } });
  }
  if (query.includes('POPULARITY_DESC') && vars.season) {
    return jsonResponse(200, { data: { Page: { media: POPULAR_SEASON_FIXTURE.slice((page - 1) * perPage, page * perPage) } } });
  }
  if (query.includes('POPULARITY_DESC')) {
    return jsonResponse(200, { data: { Page: { media: ALL_TIME_FIXTURE.slice((page - 1) * perPage, page * perPage) } } });
  }
  if (query.includes('mediaRecommendation')) {
    return jsonResponse(200, {
      data: {
        Page: {
          media: (vars.ids || []).map((id) => ({ id, recommendations: { nodes: REC_NODES[id] || [] } })),
        },
      },
    });
  }
  if (query.includes('relations') && query.includes('Media(id: $id')) {
    return jsonResponse(200, { data: { Media: {
      id: vars.id,
      relations: { edges: [
        { relationType: 'SEQUEL', node: { id: 201, type: 'ANIME', relations: { edges: [] } } },
        // Real AniList data labels every manga->anime edge ADAPTATION.
        { relationType: 'ADAPTATION', node: { id: 900, type: 'MANGA', relations: { edges: [
          { relationType: 'ADAPTATION', node: { id: 202, type: 'ANIME' } },
          { relationType: 'CHARACTER', node: { id: 999, type: 'ANIME' } },
        ] } } },
      ] },
    } } });
  }
  if (query.includes('relations') && query.includes('id_in: $ids')) {
    return jsonResponse(200, {
      data: {
        Page: {
          media: (vars.ids || []).map((id) => ({ id, type: 'ANIME', format: 'TV', isAdult: false, relations: { edges: [] } })),
        },
      },
    });
  }
  if (query.includes('id_in: $ids')) {
    return jsonResponse(200, { data: { Page: { media: (vars.ids || []).map((id) => rawMedia(id, { format: 'TV' })) } } });
  }
  if (query.includes('SEARCH_MATCH')) {
    return jsonResponse(200, { data: { Page: { media: SEARCH_FIXTURE.slice((page - 1) * perPage, page * perPage) } } });
  }
  if (query.includes('Media(id: $id')) {
    return jsonResponse(200, { data: { Media: vars.id === DETAILS_FIXTURE.id ? DETAILS_FIXTURE : null } });
  }
  return jsonResponse(400, { errors: [{ message: 'test handler: unrecognized query' }] });
}

{
  const catalog = await freshCatalog();
  fetchHandler = anilistHandler;
  resetFetchCalls();
  resetDiskCache();
  await runTest('getCatalogFranchise fetches anime relations via compact graph and excludes character links', async () => {
    const related = await catalog.getCatalogFranchise(100);
    assert.deepStrictEqual(related.map((item) => item.anilistId), [201, 202]);
    assert.strictEqual(related.find((item) => item.anilistId === 201)?.relationType, 'SEQUEL');
    // Manga-hop children keep the neutral RELATED label: real manga->anime
    // edges are always ADAPTATION, which is meaningless anime-to-anime.
    assert.strictEqual(related.find((item) => item.anilistId === 202)?.relationType, 'RELATED');
    assert.strictEqual(anilistCalls().length, 3, 'graph IDs, frontier expansion, and media details are fetched in three bounded requests');
  });
}

{
  // Build a reusable graph-backed AniList mock helper for multi-hop franchise tests
  function makeGraphHandler(nodes, mediaOverrides = {}) {
    const isTwoHopQuery = (query) => (query.match(/\brelations\b/g) || []).length >= 2;
    const serializeEdges = (nodeId, depth) => {
      const node = nodes[nodeId];
      if (!node) return [];
      return (node.edges || []).map((edge) => {
        const target = nodes[edge.id];
        const child = {
          id: edge.id,
          type: target?.type || 'ANIME',
          format: target?.format ?? null,
          isAdult: target?.isAdult === true,
        };
        if (depth > 1 && target) {
          child.relations = { edges: serializeEdges(edge.id, depth - 1) };
        }
        return { relationType: edge.relationType, node: child };
      });
    };

    return (_url, init) => {
      const body = JSON.parse(init.body || '{}');
      const query = body.query || '';
      const vars = body.variables || {};

      if (query.includes('relations') && query.includes('Media(id: $id')) {
        const node = nodes[vars.id];
        if (!node) return jsonResponse(200, { data: { Media: null } });
        return jsonResponse(200, {
          data: {
            Media: {
              id: vars.id,
              type: node.type || 'ANIME',
              format: node.format ?? 'TV',
              isAdult: node.isAdult === true,
              relations: { edges: serializeEdges(vars.id, 2) },
            },
          },
        });
      }
      if (query.includes('relations') && query.includes('id_in: $ids')) {
        const depth = isTwoHopQuery(query) ? 2 : 1;
        return jsonResponse(200, {
          data: {
            Page: {
              media: (vars.ids || [])
                .map((id) => {
                  const node = nodes[id];
                  if (!node || node.isAdult === true) return null;
                  return {
                    id,
                    type: node.type || 'ANIME',
                    format: node.format ?? null,
                    isAdult: false,
                    relations: { edges: serializeEdges(id, depth) },
                  };
                })
                .filter(Boolean),
            },
          },
        });
      }
      if (query.includes('id_in: $ids')) {
        return jsonResponse(200, {
          data: {
            Page: {
              media: (vars.ids || [])
                .filter((id) => nodes[id]?.isAdult !== true)
                .map((id) => rawMedia(id, { format: nodes[id]?.format || 'TV', ...(mediaOverrides[id] || {}) })),
            },
          },
        });
      }
      return jsonResponse(400, { errors: [{ message: 'unexpected franchise test query' }] });
    };
  }

  await runTest('getCatalogFranchise crawls multi-hop OVA/special/movie/season graphs and shares component cache', async () => {
    const catalog = await freshCatalog();
    resetDiskCache();
    resetFetchCalls();

    const narutoGraph = {
      20: {
        type: 'ANIME', format: 'TV',
        edges: [
          { relationType: 'SEQUEL', id: 1735 },
          { relationType: 'SIDE_STORY', id: 761 },
          { relationType: 'SIDE_STORY', id: 7367 },
          { relationType: 'CHARACTER', id: 162561 },
        ],
      },
      1735: {
        type: 'ANIME', format: 'TV',
        edges: [
          { relationType: 'PREQUEL', id: 20 },
          { relationType: 'SEQUEL', id: 97938 },
          { relationType: 'SIDE_STORY', id: 2472 },
        ],
      },
      97938: {
        type: 'ANIME', format: 'TV',
        edges: [
          { relationType: 'PREQUEL', id: 1735 },
          { relationType: 'SIDE_STORY', id: 21220 },
        ],
      },
      761: { type: 'ANIME', format: 'SPECIAL', edges: [{ relationType: 'PARENT', id: 20 }] },
      7367: { type: 'ANIME', format: 'SPECIAL', edges: [{ relationType: 'PARENT', id: 20 }] },
      2472: { type: 'ANIME', format: 'MOVIE', edges: [{ relationType: 'PARENT', id: 1735 }] },
      21220: { type: 'ANIME', format: 'MOVIE', edges: [{ relationType: 'PARENT', id: 97938 }] },
      162561: { type: 'ANIME', format: 'TV', edges: [{ relationType: 'CHARACTER', id: 20 }] },
    };
    const overrides = {
      20: { seasonYear: 2002, startDate: { year: 2002, month: 10, day: 3 } },
      761: { seasonYear: 2003, startDate: { year: 2003, month: 5, day: 1 } },
      1735: { seasonYear: 2007, startDate: { year: 2007, month: 2, day: 15 } },
      2472: { seasonYear: 2007, startDate: { year: 2007, month: 8, day: 4 } },
      7367: { seasonYear: 2009, startDate: { year: 2009, month: 10, day: 12 } },
      21220: { seasonYear: 2015, startDate: { year: 2015, month: 8, day: 7 } },
      97938: { seasonYear: 2017, startDate: { year: 2017, month: 4, day: 5 } },
    };

    fetchHandler = makeGraphHandler(narutoGraph, overrides);

    // Start from 761 (4 hops away from 21220)
    const fromSpecial = await catalog.getCatalogFranchise(761);
    assert.deepStrictEqual(fromSpecial.map((item) => item.anilistId), [20, 1735, 2472, 7367, 21220, 97938]);
    assert.strictEqual(fromSpecial.find((item) => item.anilistId === 20)?.relationType, 'PARENT');
    for (const indirectId of [1735, 2472, 7367, 21220, 97938]) {
      assert.strictEqual(fromSpecial.find((item) => item.anilistId === indirectId)?.relationType, 'RELATED');
    }
    assert.ok(!fromSpecial.some((item) => item.anilistId === 162561), 'CHARACTER crossovers must stay excluded');

    const callsAfterInitial = anilistCalls().length;
    assert.ok(callsAfterInitial >= 3);

    // Subsequent member lookups hit shared memory cache with 0 network calls & preserve own direct relation types
    const from20 = await catalog.getCatalogFranchise(20);
    assert.deepStrictEqual(from20.map((item) => item.anilistId), [761, 1735, 2472, 7367, 21220, 97938]);
    assert.strictEqual(from20.find((item) => item.anilistId === 1735)?.relationType, 'SEQUEL');
    assert.strictEqual(from20.find((item) => item.anilistId === 761)?.relationType, 'SIDE_STORY');
    assert.strictEqual(from20.find((item) => item.anilistId === 97938)?.relationType, 'RELATED');

    const from1735 = await catalog.getCatalogFranchise(1735);
    assert.deepStrictEqual(from1735.map((item) => item.anilistId), [20, 761, 2472, 7367, 21220, 97938]);
    assert.strictEqual(from1735.find((item) => item.anilistId === 20)?.relationType, 'PREQUEL');
    assert.strictEqual(from1735.find((item) => item.anilistId === 97938)?.relationType, 'SEQUEL');
    assert.strictEqual(from1735.find((item) => item.anilistId === 2472)?.relationType, 'SIDE_STORY');
    assert.strictEqual(from1735.find((item) => item.anilistId === 761)?.relationType, 'RELATED');

    const from7367 = await catalog.getCatalogFranchise(7367);
    assert.deepStrictEqual(from7367.map((item) => item.anilistId), [20, 761, 1735, 2472, 21220, 97938]);
    assert.strictEqual(from7367.find((item) => item.anilistId === 20)?.relationType, 'PARENT');

    const from97938 = await catalog.getCatalogFranchise(97938);
    assert.deepStrictEqual(from97938.map((item) => item.anilistId), [20, 761, 1735, 2472, 7367, 21220]);
    assert.strictEqual(from97938.find((item) => item.anilistId === 1735)?.relationType, 'PREQUEL');
    assert.strictEqual(from97938.find((item) => item.anilistId === 21220)?.relationType, 'SIDE_STORY');

    assert.strictEqual(anilistCalls().length, callsAfterInitial, 'navigating across franchise entries must hit shared cache');

    // Details memory cache is seeded from the franchise media payload
    const details20 = await catalog.getCatalogDetails(20);
    assert.strictEqual(details20?.anilistId, 20);
    assert.strictEqual(anilistCalls().length, callsAfterInitial, 'getCatalogDetails must hit seeded memory cache');

    // Cold memory (new module instance) hits shared disk cache with 0 network calls
    const reloadedCatalog = await freshCatalog();
    const fromDisk7367 = await reloadedCatalog.getCatalogFranchise(7367);
    assert.deepStrictEqual(fromDisk7367.map((item) => item.anilistId), [20, 761, 1735, 2472, 21220, 97938]);
    assert.strictEqual(fromDisk7367.find((item) => item.anilistId === 20)?.relationType, 'PARENT');
    assert.strictEqual(anilistCalls().length, callsAfterInitial, 'cold instance must read shared franchise disk cache');
  });

  await runTest('getCatalogFranchise traverses multi-hop MANGA bridges without crossing MANGA->MANGA or CHARACTER edges', async () => {
    const catalog = await freshCatalog();
    resetDiskCache();
    resetFetchCalls();

    const mangaBridgeGraph = {
      5001: { type: 'ANIME', format: 'OVA', edges: [{ relationType: 'PARENT', id: 5002 }] },
      5002: {
        type: 'ANIME', format: 'TV',
        edges: [
          { relationType: 'SIDE_STORY', id: 5001 },
          { relationType: 'ADAPTATION', id: 9500 },
        ],
      },
      9500: {
        type: 'MANGA', format: 'MANGA',
        edges: [
          { relationType: 'ADAPTATION', id: 5002 },
          { relationType: 'ADAPTATION', id: 5003 },
          { relationType: 'SPIN_OFF', id: 9501 },
          { relationType: 'CHARACTER', id: 5999 },
        ],
      },
      9501: { type: 'MANGA', format: 'MANGA', edges: [{ relationType: 'ADAPTATION', id: 5998 }] },
      5003: {
        type: 'ANIME', format: 'TV',
        edges: [
          { relationType: 'ADAPTATION', id: 9500 },
          { relationType: 'SEQUEL', id: 5004 },
        ],
      },
      5004: { type: 'ANIME', format: 'TV', edges: [{ relationType: 'PREQUEL', id: 5003 }] },
      5998: { type: 'ANIME', format: 'TV', edges: [] },
      5999: { type: 'ANIME', format: 'TV', edges: [] },
    };
    fetchHandler = makeGraphHandler(mangaBridgeGraph);

    const related = await catalog.getCatalogFranchise(5001);
    assert.deepStrictEqual(related.map((item) => item.anilistId), [5002, 5003, 5004]);
    assert.strictEqual(related.find((item) => item.anilistId === 5002)?.relationType, 'PARENT');
    assert.strictEqual(related.find((item) => item.anilistId === 5003)?.relationType, 'RELATED');
    assert.strictEqual(related.find((item) => item.anilistId === 5004)?.relationType, 'RELATED');
  });

  await runTest('getCatalogFranchise handles standalone anime in 1 query and caches empty result', async () => {
    const catalog = await freshCatalog();
    resetDiskCache();
    resetFetchCalls();

    fetchHandler = makeGraphHandler({ 6001: { type: 'ANIME', format: 'TV', edges: [] } });
    const first = await catalog.getCatalogFranchise(6001);
    assert.deepStrictEqual(first, []);
    assert.strictEqual(anilistCalls().length, 1, 'standalone title must skip queryFranchiseMedia');

    const second = await catalog.getCatalogFranchise(6001);
    assert.deepStrictEqual(second, []);
    assert.strictEqual(anilistCalls().length, 1);

    const reloaded = await freshCatalog();
    const fromDisk = await reloaded.getCatalogFranchise(6001);
    assert.deepStrictEqual(fromDisk, []);
    assert.strictEqual(anilistCalls().length, 1);
  });

  await runTest('getCatalogFranchise chunks queryFranchiseMedia for franchises larger than 50 titles', async () => {
    const catalog = await freshCatalog();
    resetDiskCache();
    resetFetchCalls();

    // 3 main seasons (8001 <-> 8002 <-> 8003) with 62 movies/OVAs/specials attached across them = 65 total titles
    const largeGraph = {
      8001: { type: 'ANIME', format: 'TV', edges: [{ relationType: 'SEQUEL', id: 8002 }] },
      8002: { type: 'ANIME', format: 'TV', edges: [{ relationType: 'PREQUEL', id: 8001 }, { relationType: 'SEQUEL', id: 8003 }] },
      8003: { type: 'ANIME', format: 'TV', edges: [{ relationType: 'PREQUEL', id: 8002 }] },
    };
    for (let id = 8004; id <= 8065; id++) {
      const parentId = id <= 8025 ? 8001 : id <= 8045 ? 8002 : 8003;
      largeGraph[parentId].edges.push({ relationType: 'SIDE_STORY', id });
      largeGraph[id] = { type: 'ANIME', format: 'SPECIAL', edges: [{ relationType: 'PARENT', id: parentId }] };
    }
    fetchHandler = makeGraphHandler(largeGraph);

    const related = await catalog.getCatalogFranchise(8001);
    assert.strictEqual(related.length, 64);
    assert.strictEqual(related[0].anilistId, 8002);
    assert.strictEqual(related[63].anilistId, 8065);
    const mediaQueries = anilistCalls().filter((call) => {
      const q = JSON.parse(call.init.body || '{}').query || '';
      return q.includes('id_in: $ids') && !q.includes('relations');
    });
    assert.strictEqual(mediaQueries.length, 2, '65 items must chunk across 2 queryFranchiseMedia requests (50 + 15)');
  });

  await runTest('getCatalogFranchise excludes adult nodes and does not traverse through them', async () => {
    const catalog = await freshCatalog();
    resetDiskCache();
    resetFetchCalls();

    const adultGraph = {
      8501: {
        type: 'ANIME', format: 'TV',
        edges: [
          { relationType: 'SEQUEL', id: 8502 },
          { relationType: 'SIDE_STORY', id: 8504 },
        ],
      },
      8502: { type: 'ANIME', format: 'OVA', isAdult: true, edges: [{ relationType: 'SEQUEL', id: 8503 }] },
      8503: { type: 'ANIME', format: 'TV', edges: [{ relationType: 'PREQUEL', id: 8502 }] },
      8504: { type: 'ANIME', format: 'SPECIAL', edges: [{ relationType: 'PARENT', id: 8501 }] },
    };
    fetchHandler = makeGraphHandler(adultGraph);

    const related = await catalog.getCatalogFranchise(8501);
    assert.deepStrictEqual(related.map((item) => item.anilistId), [8504]);
  });

  await runTest('getCatalogFranchise resilience: 2-hop fallback to 1-hop, 429 partial without cache poisoning, and stale disk fallback', async () => {
    // (a) 2-hop batch non-429 failure falls back to 1-hop and resolves full franchise
    {
      const catalog = await freshCatalog();
      resetDiskCache();
      resetFetchCalls();
      const chainGraph = {
        9101: { type: 'ANIME', format: 'TV', edges: [{ relationType: 'SEQUEL', id: 9102 }] },
        9102: { type: 'ANIME', format: 'TV', edges: [{ relationType: 'PREQUEL', id: 9101 }, { relationType: 'SEQUEL', id: 9103 }] },
        9103: { type: 'ANIME', format: 'TV', edges: [{ relationType: 'PREQUEL', id: 9102 }, { relationType: 'SEQUEL', id: 9104 }] },
        9104: { type: 'ANIME', format: 'TV', edges: [{ relationType: 'PREQUEL', id: 9103 }] },
      };
      const baseHandler = makeGraphHandler(chainGraph);
      fetchHandler = (url, init) => {
        const body = JSON.parse(init.body || '{}');
        const q = body.query || '';
        const isTwoHopBatch = q.includes('relations') && q.includes('id_in: $ids') && (q.match(/\brelations\b/g) || []).length >= 2;
        if (isTwoHopBatch) return jsonResponse(500, { errors: [{ message: 'complexity limit exceeded' }] });
        return baseHandler(url, init);
      };
      const related = await catalog.getCatalogFranchise(9101);
      assert.deepStrictEqual(related.map((item) => item.anilistId), [9102, 9103, 9104]);
    }

    // (b) Round 2 rate-limit (429) returns Round 1 partial results without poisoning 24h cache
    {
      const catalog = await freshCatalog();
      resetDiskCache();
      resetFetchCalls();
      const chainGraph = {
        9201: { type: 'ANIME', format: 'TV', edges: [{ relationType: 'SEQUEL', id: 9202 }] },
        9202: { type: 'ANIME', format: 'TV', edges: [{ relationType: 'PREQUEL', id: 9201 }, { relationType: 'SEQUEL', id: 9203 }] },
        9203: { type: 'ANIME', format: 'TV', edges: [{ relationType: 'PREQUEL', id: 9202 }, { relationType: 'SEQUEL', id: 9204 }] },
        9204: { type: 'ANIME', format: 'TV', edges: [{ relationType: 'PREQUEL', id: 9203 }] },
      };
      const baseHandler = makeGraphHandler(chainGraph);
      let blockBatchWith429 = true;
      fetchHandler = (url, init) => {
        const body = JSON.parse(init.body || '{}');
        const q = body.query || '';
        if (blockBatchWith429 && q.includes('relations') && q.includes('id_in: $ids')) {
          return jsonResponse(429, { errors: [{ message: 'Too Many Requests' }] }, { 'retry-after': '1' });
        }
        return baseHandler(url, init);
      };
      const partial = await catalog.getCatalogFranchise(9201);
      assert.deepStrictEqual(partial.map((item) => item.anilistId), [9202, 9203]);

      // Subsequent lookup on 9201 or 9202 must NOT be stuck with partial results in 24h cache
      blockBatchWith429 = false;
      const recoveredRoot = await catalog.getCatalogFranchise(9201);
      assert.deepStrictEqual(recoveredRoot.map((item) => item.anilistId), [9202, 9203, 9204]);
      const recovered = await catalog.getCatalogFranchise(9202);
      assert.deepStrictEqual(recovered.map((item) => item.anilistId), [9201, 9203, 9204]);
    }

    // (c) Expired disk cache falls back to stale complete component when refresh fails
    {
      const catalog = await freshCatalog();
      resetDiskCache();
      resetFetchCalls();
      const smallGraph = {
        9301: { type: 'ANIME', format: 'TV', edges: [{ relationType: 'SEQUEL', id: 9302 }] },
        9302: { type: 'ANIME', format: 'TV', edges: [{ relationType: 'PREQUEL', id: 9301 }] },
      };
      fetchHandler = makeGraphHandler(smallGraph);
      const initial = await catalog.getCatalogFranchise(9301);
      assert.deepStrictEqual(initial.map((item) => item.anilistId), [9302]);

      // Age the component disk file beyond TTL_DETAILS_MS (24h)
      const compFile = diskCacheFile('catalog_franchise_comp_v3_9301.json');
      const parsed = JSON.parse(fs.readFileSync(compFile, 'utf-8'));
      parsed.fetchedAt = Date.now() - 25 * 60 * 60 * 1000;
      fs.writeFileSync(compFile, JSON.stringify(parsed, null, 2), 'utf-8');

      const reloaded = await freshCatalog();
      fetchHandler = () => { throw new Error('network down'); };
      const stale = await reloaded.getCatalogFranchise(9301);
      assert.deepStrictEqual(stale.map((item) => item.anilistId), [9302]);
    }
  });

  await runTest('getCatalogFranchise excludes MUSIC nodes and non-franchise edges (OTHER/CONTAINS/COMPILATION)', async () => {
    const catalog = await freshCatalog();
    resetDiskCache();
    resetFetchCalls();

    const poisonedGraph = {
      // Apothecary Diaries cluster (10001..10003) + loose OTHER link to Eve MV (10010) -> Chainsaw Man MV (10011) -> Chainsaw Man (10020)
      10001: {
        type: 'ANIME', format: 'TV',
        edges: [
          { relationType: 'SEQUEL', id: 10002 },
          { relationType: 'SIDE_STORY', id: 10004 },
          { relationType: 'SPIN_OFF', id: 10005 },
          { relationType: 'SUMMARY', id: 10006 },
          { relationType: 'ALTERNATIVE', id: 10007 },
        ],
      },
      10002: {
        type: 'ANIME', format: 'TV',
        edges: [
          { relationType: 'PREQUEL', id: 10001 },
          { relationType: 'SEQUEL', id: 10003 },
        ],
      },
      10003: {
        type: 'ANIME', format: 'TV',
        edges: [
          { relationType: 'PREQUEL', id: 10002 },
          { relationType: 'OTHER', id: 10010 },
          { relationType: 'CONTAINS', id: 10030 },
          { relationType: 'COMPILATION', id: 10031 },
          // Even a SIDE_STORY pointing directly to a MUSIC MV must be excluded for TV root
          { relationType: 'SIDE_STORY', id: 10012 },
        ],
      },
      10004: { type: 'ANIME', format: 'ONA', edges: [{ relationType: 'PARENT', id: 10001 }] },
      10005: { type: 'ANIME', format: 'SPECIAL', edges: [{ relationType: 'PARENT', id: 10001 }] },
      10006: { type: 'ANIME', format: 'MOVIE', edges: [{ relationType: 'PARENT', id: 10001 }] },
      10007: { type: 'ANIME', format: 'TV', edges: [{ relationType: 'ALTERNATIVE', id: 10001 }] },
      10010: {
        type: 'ANIME', format: 'MUSIC',
        edges: [
          { relationType: 'OTHER', id: 10003 },
          { relationType: 'SEQUEL', id: 10011 },
        ],
      },
      10011: {
        type: 'ANIME', format: 'MUSIC',
        edges: [
          { relationType: 'PREQUEL', id: 10010 },
          { relationType: 'OTHER', id: 10020 },
        ],
      },
      10012: { type: 'ANIME', format: 'MUSIC', edges: [{ relationType: 'PARENT', id: 10003 }] },
      10020: { type: 'ANIME', format: 'TV', edges: [{ relationType: 'OTHER', id: 10011 }] },
      10030: { type: 'ANIME', format: 'MOVIE', edges: [] },
      10031: { type: 'ANIME', format: 'TV_SHORT', edges: [] },

      // Kaguya-sama cluster (11001..11002) with OTHER -> Oshi no Ko (11010 -> 11011) and OTHER -> Serenade MV (11012)
      11001: {
        type: 'ANIME', format: 'TV',
        edges: [
          { relationType: 'SEQUEL', id: 11002 },
          { relationType: 'OTHER', id: 11010 },
          { relationType: 'ADAPTATION', id: 19001 },
        ],
      },
      11002: { type: 'ANIME', format: 'TV', edges: [{ relationType: 'PREQUEL', id: 11001 }] },
      11010: {
        type: 'ANIME', format: 'TV',
        edges: [
          { relationType: 'OTHER', id: 11001 },
          { relationType: 'SEQUEL', id: 11011 },
          { relationType: 'OTHER', id: 11012 },
        ],
      },
      11011: { type: 'ANIME', format: 'TV', edges: [{ relationType: 'PREQUEL', id: 11010 }] },
      11012: { type: 'ANIME', format: 'MUSIC', edges: [{ relationType: 'OTHER', id: 11010 }] },
      // MANGA bridge that links both a real OVA (11003) and a MUSIC PV (11013) via ADAPTATION
      19001: {
        type: 'MANGA', format: 'MANGA',
        edges: [
          { relationType: 'ADAPTATION', id: 11001 },
          { relationType: 'ADAPTATION', id: 11003 },
          { relationType: 'ADAPTATION', id: 11013 },
        ],
      },
      11003: { type: 'ANIME', format: 'OVA', edges: [{ relationType: 'ADAPTATION', id: 19001 }] },
      11013: { type: 'ANIME', format: 'MUSIC', edges: [{ relationType: 'ADAPTATION', id: 19001 }] },
    };

    fetchHandler = makeGraphHandler(poisonedGraph);

    const apothecaryRelated = await catalog.getCatalogFranchise(10003);
    assert.deepStrictEqual(
      apothecaryRelated.map((item) => item.anilistId),
      [10001, 10002, 10004, 10005, 10006, 10007],
      'must preserve all true franchise relations while excluding MUSIC, OTHER, CONTAINS, and COMPILATION crossovers'
    );

    const kaguyaRelated = await catalog.getCatalogFranchise(11001);
    assert.deepStrictEqual(
      kaguyaRelated.map((item) => item.anilistId),
      [11002, 11003],
      'must exclude Oshi no Ko (OTHER crossover) and MUSIC PVs even across MANGA bridges'
    );
  });

  await runTest('getCatalogFranchise + getCatalogFranchiseSeasons called concurrently share graph with zero extra queries', async () => {
    const catalog = await freshCatalog();
    resetDiskCache();
    resetFetchCalls();

    const seasonGraph = {
      12001: { type: 'ANIME', format: 'TV', edges: [{ relationType: 'SEQUEL', id: 12002 }] },
      12002: {
        type: 'ANIME', format: 'TV',
        edges: [
          { relationType: 'PREQUEL', id: 12001 },
          { relationType: 'SEQUEL', id: 12003 },
          { relationType: 'SIDE_STORY', id: 12004 },
        ],
      },
      12003: { type: 'ANIME', format: 'TV', edges: [{ relationType: 'PREQUEL', id: 12002 }] },
      12004: { type: 'ANIME', format: 'OVA', edges: [{ relationType: 'PARENT', id: 12002 }] },
    };
    fetchHandler = makeGraphHandler(seasonGraph, {
      12001: { title: { romaji: 'Season One', english: 'Season One', native: null } },
      12002: { title: { romaji: 'Season Two', english: 'Season Two', native: null } },
      12003: { title: { romaji: 'Season Three', english: 'Season Three', native: null } },
    });

    const [related, seasons] = await Promise.all([
      catalog.getCatalogFranchise(12002),
      catalog.getCatalogFranchiseSeasons(12002),
    ]);
    assert.deepStrictEqual(related.map((item) => item.anilistId), [12001, 12003, 12004]);
    assert.strictEqual(seasons.ownSeason, 2);
    assert.deepStrictEqual(seasons.chain.map((entry) => [entry.season, entry.anilistId]), [
      [1, 12001],
      [2, 12002],
      [3, 12003],
    ]);
    // 1 graph query + 1 media query = 2 total (0 extra queries for getCatalogFranchiseSeasons)
    assert.strictEqual(anilistCalls().length, 2, `expected 2 AniList calls total, got ${anilistCalls().length}`);
  });

  await runTest('getCatalogFranchise skips ONE_SHOT and MOVIE->NOVEL bridges while preserving TV->NOVEL and MANGA bridges', async () => {
    const catalog = await freshCatalog();
    resetDiskCache();
    resetFetchCalls();

    const novelBridgeGraph = {
      13001: {
        type: 'ANIME', format: 'TV',
        edges: [
          { relationType: 'SIDE_STORY', id: 13002 },
          { relationType: 'ADAPTATION', id: 13501 }, // ONE_SHOT -> skip
          { relationType: 'ADAPTATION', id: 13502 }, // TV -> NOVEL -> allowed
        ],
      },
      13002: {
        type: 'ANIME', format: 'MOVIE',
        edges: [
          { relationType: 'PARENT', id: 13001 },
          { relationType: 'ADAPTATION', id: 13503 }, // MOVIE -> NOVEL -> skip
        ],
      },
      13501: { type: 'MANGA', format: 'ONE_SHOT', edges: [{ relationType: 'ADAPTATION', id: 13901 }] },
      13502: { type: 'MANGA', format: 'NOVEL', edges: [{ relationType: 'ADAPTATION', id: 13003 }] },
      13503: { type: 'MANGA', format: 'NOVEL', edges: [{ relationType: 'ADAPTATION', id: 13902 }] },
      13003: { type: 'ANIME', format: 'TV', edges: [{ relationType: 'ADAPTATION', id: 13502 }] },
      13901: { type: 'ANIME', format: 'TV', edges: [] },
      13902: { type: 'ANIME', format: 'TV', edges: [] },
    };
    fetchHandler = makeGraphHandler(novelBridgeGraph);

    const related = await catalog.getCatalogFranchise(13001);
    assert.deepStrictEqual(related.map((item) => item.anilistId), [13002, 13003]);
  });
}

{
  const catalog = await freshCatalog();
  resetDiskCache();
  const relations = {
    7001: [{ relationType: 'SEQUEL', id: 7002 }],
    7002: [{ relationType: 'PREQUEL', id: 7001 }, { relationType: 'SEQUEL', id: 7003 }],
    7003: [{ relationType: 'PREQUEL', id: 7002 }],
    7004: [{ relationType: 'PREQUEL', id: 7002 }],
  };
  const formats = { 7001: 'TV', 7002: 'TV', 7003: 'TV', 7004: 'OVA' };
  const titles = {
    7001: { romaji: 'K-On!', english: "K-On!", native: 'けいおん！' },
    7002: { romaji: 'K-On!!', english: 'K-On!!', native: 'けいおん！！' },
    7003: { romaji: 'K-On!!!', english: 'K-On!!!', native: 'けいおん！！！' },
  };
  fetchHandler = async (_url, init) => {
    const body = JSON.parse(init.body || '{}');
    const query = body.query || '';
    const id = body.variables?.id;
    if (query.includes('relations') && query.includes('Media(id: $id')) {
      const edges = (relations[id] || []).map((edge) => ({
        relationType: edge.relationType,
        node: { id: edge.id, type: 'ANIME', format: formats[edge.id] || 'TV' },
      }));
      return jsonResponse(200, { data: { Media: { id, format: formats[id] || 'TV', relations: { edges } } } });
    }
    if (query.includes('id_in: $ids')) {
      return jsonResponse(200, { data: { Page: { media: (body.variables?.ids || []).map((mediaId) => rawMedia(mediaId, {
        title: titles[mediaId],
        synonyms: [],
      })) } } });
    }
    return jsonResponse(400, { errors: [{ message: 'unexpected franchise season test query' }] });
  };
  await runTest('getCatalogFranchiseSeasons walks AniList PREQUEL/SEQUEL links and numbers K-On!! as season 2', async () => {
    resetFetchCalls();
    const info = await catalog.getCatalogFranchiseSeasons(7002);
    assert.strictEqual(info.ownSeason, 2);
    assert.deepStrictEqual(info.chain.map((entry) => [entry.season, entry.anilistId]), [[1, 7001], [2, 7002], [3, 7003]]);
    assert.deepStrictEqual(info.chain[0].titles, ['K-On!', 'けいおん！']);
    assert.ok(info.chain[1].titles.includes('K-On!!'));
    assert.strictEqual(anilistCalls().length, 5, 'checks the requested TV format, walks the three graph nodes, then fetches chain titles once');
  });
  await runTest('getCatalogFranchiseSeasons does not number an OVA as a TV season', async () => {
    const info = await catalog.getCatalogFranchiseSeasons(7004);
    assert.deepStrictEqual(info, { ownSeason: null, chain: [] });
  });
  await runTest('getCatalogFranchiseSeasons does not inherit a PARENT TV season onto a MOVIE', async () => {
    const movieCatalog = await freshCatalog();
    resetDiskCache();
    fetchHandler = async (_url, init) => {
      const body = JSON.parse(init.body || '{}');
      const query = body.query || '';
      const id = body.variables?.id;
      if (query.includes('relations') && query.includes('Media(id: $id')) {
        if (id === 204066) {
          return jsonResponse(200, {
            data: {
              Media: {
                id: 204066,
                format: 'MOVIE',
                relations: { edges: [{ relationType: 'PARENT', node: { id: 145064, type: 'ANIME', format: 'TV' } }] },
              },
            },
          });
        }
        return jsonResponse(200, { data: { Media: { id, format: 'TV', relations: { edges: [] } } } });
      }
      return jsonResponse(400, { errors: [{ message: 'unexpected movie franchise query' }] });
    };
    const info = await movieCatalog.getCatalogFranchiseSeasons(204066);
    assert.deepStrictEqual(info, { ownSeason: null, chain: [] });
  });
}

// ---------------------------------------------------------------------------
console.log('================================================================');
console.log('   CATALOG BACKEND TEST BATTERY (offline, mocked fetch)         ');
console.log('================================================================\n');

// --- GROUP 1: pure helpers ---------------------------------------------------
const catalog1 = await freshCatalog();
fetchHandler = anilistHandler;

await runTest('normalizeMedia strips HTML and maps fields', async () => {
  const item = catalog1.normalizeMedia(rawMedia(999));
  assert.strictEqual(item.anilistId, 999);
  assert.strictEqual(item.idMal, 1999);
  assert.strictEqual(item.title.english, 'English 999');
  assert.strictEqual(item.title.romaji, 'Romaji 999');
  assert.strictEqual(item.title.native, 'Native 999');
  assert.deepStrictEqual(item.synonyms, ['Alt 999']);
  assert.strictEqual(item.posterUrl, 'https://img/poster-999-xl.jpg');
  assert.strictEqual(item.bannerUrl, 'https://img/banner-999.jpg');
  assert.ok(!item.description.includes('<'), `description still has HTML: ${item.description}`);
  assert.ok(item.description.includes('Hello world 999!'), `description text missing: ${item.description}`);
  assert.ok(item.description.includes('Second line.'));
  assert.deepStrictEqual(item.genres, ['Action', 'Comedy']);
  assert.deepStrictEqual(item.tags, ['TagA', 'TagB']);
  assert.strictEqual(item.averageScore, 85);
  assert.strictEqual(item.episodesCount, 12);
  assert.strictEqual(item.durationMinutes, 24);
  assert.strictEqual(item.format, 'TV');
  assert.strictEqual(item.status, 'RELEASING');
  assert.strictEqual(item.season, 'FALL');
  assert.strictEqual(item.seasonYear, 2026);
  assert.deepStrictEqual(item.nextAiringEpisode, { episode: 3, airingAt: 1799999999, timeUntilAiring: 123456 });
  assert.deepStrictEqual(item.studios, ['Studio X']);
});

await runTest('normalizeMedia handles null description and missing fields', async () => {
  const item = catalog1.normalizeMedia(rawMedia(998, { description: '', coverImage: null, nextAiringEpisode: null, studios: null, tags: null }));
  assert.strictEqual(item.description, null);
  assert.strictEqual(item.posterUrl, null);
  assert.strictEqual(item.nextAiringEpisode, null);
  assert.deepStrictEqual(item.studios, []);
  assert.deepStrictEqual(item.studioDetails, []);
  assert.deepStrictEqual(item.tags, []);
});

await runTest('normalizeMedia deduplicates studioDetails and falls back to allStudios animation studios', async () => {
  const collab = catalog1.normalizeMedia(rawMedia(997, {
    studios: {
      nodes: [
        { id: 858, name: 'WIT STUDIO', isAnimationStudio: true },
        { id: 1835, name: 'CloverWorks', isAnimationStudio: true },
        { id: 858, name: 'wit studio', isAnimationStudio: true },
      ],
    },
  }));
  assert.deepStrictEqual(collab.studios, ['WIT STUDIO', 'CloverWorks']);
  assert.deepStrictEqual(collab.studioDetails, [
    { id: 858, name: 'WIT STUDIO', isAnimationStudio: true },
    { id: 1835, name: 'CloverWorks', isAnimationStudio: true },
  ]);

  const fallback = catalog1.normalizeMedia(rawMedia(996, {
    studios: { nodes: [] },
    allStudios: {
      nodes: [
        { id: 17, name: 'Aniplex', isAnimationStudio: false },
        { id: 11, name: 'Madhouse', isAnimationStudio: true },
      ],
    },
  }));
  assert.deepStrictEqual(fallback.studios, ['Madhouse']);
  assert.deepStrictEqual(fallback.studioDetails, [
    { id: 11, name: 'Madhouse', isAnimationStudio: true },
  ]);
});

await runTest('getCurrentAniListSeason aligns with 4-day premiere delay across quarters', async () => {
  assert.deepStrictEqual(catalog1.getCurrentAniListSeason(new Date(2026, 11, 3)), { season: 'FALL', year: 2026 });
  assert.deepStrictEqual(catalog1.getCurrentAniListSeason(new Date(2027, 0, 4)), { season: 'FALL', year: 2026 });
  assert.deepStrictEqual(catalog1.getCurrentAniListSeason(new Date(2027, 0, 5)), { season: 'WINTER', year: 2027 });
  assert.deepStrictEqual(catalog1.getCurrentAniListSeason(new Date(2026, 3, 4)), { season: 'WINTER', year: 2026 });
  assert.deepStrictEqual(catalog1.getCurrentAniListSeason(new Date(2026, 3, 5)), { season: 'SPRING', year: 2026 });
  assert.deepStrictEqual(catalog1.getCurrentAniListSeason(new Date(2026, 6, 4)), { season: 'SPRING', year: 2026 });
  assert.deepStrictEqual(catalog1.getCurrentAniListSeason(new Date(2026, 6, 5)), { season: 'SUMMER', year: 2026 });
  assert.deepStrictEqual(catalog1.getCurrentAniListSeason(new Date(2026, 9, 4)), { season: 'SUMMER', year: 2026 });
  assert.deepStrictEqual(catalog1.getCurrentAniListSeason(new Date(2026, 9, 5)), { season: 'FALL', year: 2026 });
});

await runTest('getAiringWeekRange math (Monday 00:00 local, 7 days, offset)', async () => {
  const r0 = catalog1.getAiringWeekRange(0);
  const r1 = catalog1.getAiringWeekRange(1);
  const rm1 = catalog1.getAiringWeekRange(-1);
  assert.strictEqual(r0.to - r0.from, 7 * 24 * 60 * 60);
  const start = new Date(r0.from * 1000);
  assert.strictEqual(start.getDay(), 1, 'week must start on Monday');
  assert.strictEqual(start.getHours(), 0);
  assert.strictEqual(start.getMinutes(), 0);
  assert.strictEqual(start.getSeconds(), 0);
  assert.strictEqual(r1.from, r0.from + 7 * 24 * 60 * 60);
  assert.strictEqual(rm1.from, r0.from - 7 * 24 * 60 * 60);
});

// --- GROUP 2: AniList request queue spacing ----------------------------------
{
  const catalog = await freshCatalog();
  fetchHandler = anilistHandler;
  resetFetchCalls();
  resetDiskCache();
  await runTest('serialized queue spaces requests (ANILIST_MIN_SPACING_MS honored)', async () => {
    await catalog.getPopularSeason();
    await catalog.getTrending();
    const calls = anilistCalls();
    assert.strictEqual(calls.length, 2, `expected 2 anilist calls, got ${calls.length}`);
    const delta = calls[1].at - calls[0].at;
    assert.ok(delta >= 140, `second request started only ${delta}ms after the first (want >= 140ms spacing)`);
    assert.ok(delta < 5000, `spacing suspiciously large: ${delta}ms`);
  });
}

// --- GROUP 3: TTL cache -------------------------------------------------------
{
  const catalog = await freshCatalog();
  fetchHandler = anilistHandler;
  resetFetchCalls();
  resetDiskCache();
  await runTest('getTrending caches: second call within TTL hits no network', async () => {
    const first = await catalog.getTrending();
    assert.strictEqual(first.length, TRENDING_FIXTURE.length);
    assert.strictEqual(first[0].anilistId, 11);
    assert.strictEqual(anilistCalls().length, 1);

    const second = await catalog.getTrending();
    assert.strictEqual(second.length, TRENDING_FIXTURE.length);
    assert.strictEqual(anilistCalls().length, 1, 'TTL cache must prevent the second network call');
    assert.deepStrictEqual(second, first);

    assert.ok(fs.existsSync(diskCacheFile('catalog_trending_jp.json')), 'disk cache file must be written');
    const raw = JSON.parse(fs.readFileSync(diskCacheFile('catalog_trending_jp.json'), 'utf-8'));
    assert.ok(typeof raw.fetchedAt === 'number');
    assert.ok(Array.isArray(raw.data) && raw.data[0].anilistId === 11);
  });
}

// --- GROUP 4: in-flight dedup --------------------------------------------------
{
  const catalog = await freshCatalog();
  fetchHandler = anilistHandler;
  resetFetchCalls();
  resetDiskCache();
  await runTest('in-flight dedup: two concurrent calls trigger 1 network call', async () => {
    const [a, b] = await Promise.all([catalog.getPopularSeason(), catalog.getPopularSeason()]);
    assert.strictEqual(anilistCalls().length, 1, `concurrent calls must dedup, got ${anilistCalls().length} calls`);
    assert.deepStrictEqual(a, b);
    assert.strictEqual(a[0].anilistId, 21);
  });
}

// --- GROUP 5: airing schedule window math -------------------------------------
{
  const catalog = await freshCatalog();
  fetchHandler = anilistHandler;
  resetFetchCalls();
  resetDiskCache();

  const r0 = catalog.getAiringWeekRange(0);
  const r1 = catalog.getAiringWeekRange(1);
  SCHEDULE_FIXTURE = [
    { episode: 1, airingAt: r0.from + 50, media: rawMedia(701) },
    { episode: 2, airingAt: r0.from + 200, media: rawMedia(702) },
    { episode: 3, airingAt: r0.to - 10, media: rawMedia(703, { title: { romaji: 'RomajiOnly 703', english: null, native: 'n' } }) },
    // Out of window for offset 0:
    { episode: 9, airingAt: r0.from, media: rawMedia(790) }, // exactly at from (excluded: strict >)
    { episode: 9, airingAt: r0.from - 100, media: rawMedia(791) },
    { episode: 9, airingAt: r0.to + 50, media: rawMedia(792) },
    // In window for offset 1 only:
    { episode: 4, airingAt: r1.from + 1000, media: rawMedia(711) },
  ];

  await runTest('getAiringSchedule buckets into the week window and sorts by airingAt', async () => {
    const items = await catalog.getAiringSchedule(0);
    assert.strictEqual(items.length, 3, `expected only in-window entries, got ${JSON.stringify(items.map((i) => i.airingAt))}`);
    const times = items.map((i) => i.airingAt);
    assert.deepStrictEqual(times, [...times].sort((a, b) => a - b), 'entries must be sorted by airingAt');
    assert.ok(times.every((t) => t > r0.from && t < r0.to));

    // Last network call must have used the computed window
    const lastBody = JSON.parse(anilistCalls().at(-1).init.body);
    assert.strictEqual(lastBody.variables.airingAt_greater, r0.from);
    assert.strictEqual(lastBody.variables.airingAt_lesser, r0.to);

    // AiringEntry mapping
    assert.strictEqual(items[0].anilistId, 701);
    assert.strictEqual(items[0].idMal, 1701);
    assert.strictEqual(items[0].title, 'English 701');
    assert.strictEqual(items[0].posterUrl, 'https://img/poster-701-xl.jpg');
    assert.strictEqual(items[0].episode, 1);
    assert.strictEqual(items[2].title, 'RomajiOnly 703', 'title must fall back to romaji when english is missing');
    assert.strictEqual(items[2].episode, 3);

    // Cached second call: no new network
    resetFetchCalls();
    const again = await catalog.getAiringSchedule(0);
    assert.strictEqual(anilistCalls().length, 0);
    assert.deepStrictEqual(again, items);
  });

  await runTest('getAiringSchedule(weekOffset=1) uses the shifted window', async () => {
    resetFetchCalls();
    const items = await catalog.getAiringSchedule(1);
    const lastBody = JSON.parse(anilistCalls().at(-1).init.body);
    assert.strictEqual(lastBody.variables.airingAt_greater, r1.from);
    assert.strictEqual(lastBody.variables.airingAt_lesser, r1.to);
    // r0.to + 50 === r1.from + 50 (in window for offset 1) and r1.from + 1000
    assert.strictEqual(items.length, 2);
    assert.deepStrictEqual(
      items.map((i) => i.anilistId),
      [792, 711],
      'offset-1 week must contain exactly its own entries, sorted by airingAt'
    );
    assert.strictEqual(items[1].airingAt, r1.from + 1000);
  });

  await runTest('queryAiringSchedule batches up to 4 aliased pages per request and stops on partial page', async () => {
    const { queryAiringSchedule } = await import('../electron/anilist.ts');
    const savedHandler = fetchHandler;
    resetFetchCalls();
    try {
      fetchHandler = () =>
        jsonResponse(200, {
          data: {
            Page: {
              pageInfo: { hasNextPage: true },
              airingSchedules: [
                { episode: 1, airingAt: r0.from + 10, media: rawMedia(1501) },
                { episode: 2, airingAt: r0.from + 20, media: rawMedia(1502) },
              ],
            },
            p1: {
              pageInfo: { hasNextPage: true },
              airingSchedules: [
                { episode: 3, airingAt: r0.from + 30, media: rawMedia(1503) },
                { episode: 4, airingAt: r0.from + 40, media: rawMedia(1504) },
              ],
            },
            p2: {
              pageInfo: { hasNextPage: false },
              airingSchedules: [
                { episode: 5, airingAt: r0.from + 50, media: rawMedia(1505) },
              ],
            },
            p3: {
              pageInfo: { hasNextPage: false },
              airingSchedules: [],
            },
          },
        });
      const entries = await queryAiringSchedule(r0.from, r0.to, 2);
      assert.strictEqual(anilistCalls().length, 1, '3 pages must complete in a single batched AniList request');
      assert.deepStrictEqual(
        entries.map((entry) => entry.media?.id),
        [1501, 1502, 1503, 1504, 1505],
      );
    } finally {
      fetchHandler = savedHandler;
      resetFetchCalls();
    }
  });

  await runTest('getAiringSchedule rejects previous-week disk cache, avoids caching empty schedules, and emits catalog update events', async () => {
    const prevWeekCatalog = await freshCatalog();
    resetDiskCache();
    resetFetchCalls();

    // Seed a cache file that is still inside the 10-min TTL, but contains last week's timestamps.
    fs.mkdirSync(METADATA_CACHE_DIR, { recursive: true });
    fs.writeFileSync(
      diskCacheFile('catalog_schedule_jp_0.json'),
      JSON.stringify({
        fetchedAt: Date.now() - 60_000,
        data: [
          {
            anilistId: 699,
            idMal: 1699,
            title: 'Previous Week Show',
            posterUrl: null,
            episode: 12,
            airingAt: r0.from - 3600,
          },
        ],
      }),
      'utf-8'
    );

    const events = [];
    prevWeekCatalog.setCatalogUpdatedListener((ev) => events.push(ev));
    try {
      const rolled = await prevWeekCatalog.getAiringSchedule(0);
      assert.ok(anilistCalls().length >= 1, 'previous-week disk cache must be ignored in favor of a live fetch');
      assert.ok(rolled.every((item) => item.airingAt >= r0.from && item.airingAt < r0.to));
      assert.strictEqual(rolled.length, 3, 'live current-week entries must replace stale previous-week cache');
      assert.deepStrictEqual(events, [{ section: 'schedule', weekOffset: 0 }]);

      // Empty schedule fetch must NOT be cached cleanly and must NOT emit an update event.
      const savedScheduleFixture = SCHEDULE_FIXTURE;
      try {
        const emptyCatalog = await freshCatalog();
        resetDiskCache();
        resetFetchCalls();
        SCHEDULE_FIXTURE = [];
        const emptyEvents = [];
        emptyCatalog.setCatalogUpdatedListener((ev) => emptyEvents.push(ev));
        const firstEmpty = await emptyCatalog.getAiringSchedule(0);
        assert.deepStrictEqual(firstEmpty, []);
        assert.strictEqual(emptyEvents.length, 0);
        const callsAfterFirstEmpty = anilistCalls().length;
        await emptyCatalog.getAiringSchedule(0);
        assert.ok(anilistCalls().length > callsAfterFirstEmpty, 'empty schedule must not be cached for 10 min');
        emptyCatalog.setCatalogUpdatedListener(null);
      } finally {
        SCHEDULE_FIXTURE = savedScheduleFixture;
      }

      // Stale-while-revalidate refresh with valid current-week cache notifies listener when refresh lands.
      const swrCatalog = await freshCatalog();
      resetDiskCache();
      resetFetchCalls();
      fs.mkdirSync(METADATA_CACHE_DIR, { recursive: true });
      fs.writeFileSync(
        diskCacheFile('catalog_schedule_jp_0.json'),
        JSON.stringify({
          fetchedAt: Date.now() - 15 * 60 * 1000, // stale (>10m) but valid for current week [r0.from, r0.to)
          data: [
            {
              anilistId: 701,
              idMal: 1701,
              title: 'Cached This Week Show',
              posterUrl: null,
              episode: 1,
              airingAt: r0.from + 50,
            },
          ],
        }),
        'utf-8'
      );
      const swrEvents = [];
      let resolveSwr;
      const swrDone = new Promise((resolve) => {
        resolveSwr = resolve;
      });
      swrCatalog.setCatalogUpdatedListener((ev) => {
        swrEvents.push(ev);
        resolveSwr();
      });
      const immediate = await swrCatalog.getAiringSchedule(0);
      assert.strictEqual(immediate[0].anilistId, 701, 'SWR should return current-week stale cache immediately');
      assert.strictEqual(anilistCalls().length, 0, 'SWR must defer refresh without blocking initial render');
      await Promise.race([swrDone, new Promise((resolve) => setTimeout(resolve, 6000))]);
      assert.deepStrictEqual(swrEvents, [{ section: 'schedule', weekOffset: 0 }]);
      swrCatalog.setCatalogUpdatedListener(null);
    } finally {
      prevWeekCatalog.setCatalogUpdatedListener(null);
    }
  });
}

// --- GROUP 6: stale-cache fallback + graceful empty results --------------------
{
  const catalog = await freshCatalog();
  resetFetchCalls();
  resetDiskCache();

  // Seed a STALE disk cache entry (fetchedAt older than the 30min TTL)
  const staleItem = catalog.normalizeMedia(rawMedia(111));
  fs.mkdirSync(METADATA_CACHE_DIR, { recursive: true });
  fs.writeFileSync(
    diskCacheFile('catalog_trending_jp.json'),
    JSON.stringify({ data: [staleItem], fetchedAt: Date.now() - 31 * 60 * 1000 }),
    'utf-8'
  );

  await runTest('network failure serves stale disk cache instead of throwing', async () => {
    fetchHandler = () => {
      throw new Error('network down');
    };
    const items = await catalog.getTrending();
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0].anilistId, 111);
  });

  await runTest('network failure with no cache returns empty/null, never throws', async () => {
    const search = await catalog.searchCatalog('query with no cache');
    assert.deepStrictEqual(search, []);
    const details = await catalog.getCatalogDetails(424242);
    assert.strictEqual(details, null);
  });
}

// --- GROUP 7: recommendations ---------------------------------------------------
{
  // Fresh instance so `limit` (applied at fetch time) is exercised separately
  const catalog = await freshCatalog();
  fetchHandler = anilistHandler;
  resetFetchCalls();
  resetDiskCache();
  await runTest('getRecommendations honors the limit parameter', async () => {
    const limited = await catalog.getRecommendations([101, 102, 103], 2);
    assert.deepStrictEqual(
      limited.map((r) => r.anilistId),
      [201, 301],
      'limit must keep the top-ranked items'
    );
  });
}
{
  const catalog = await freshCatalog();
  fetchHandler = anilistHandler;
  resetFetchCalls();
  resetDiskCache();
  await runTest('getRecommendations excludes seeds, ranks by seed count then score', async () => {
    const recs = await catalog.getRecommendations([101, 102, 103]);
    const ids = recs.map((r) => r.anilistId);
    assert.deepStrictEqual(ids, [201, 301, 401], `unexpected ranking: ${JSON.stringify(ids)}`);
    assert.ok(!ids.includes(101), 'seed itself must be excluded');
    assert.ok(!ids.includes(102) && !ids.includes(103), 'seeds must be excluded');

    // second call within TTL: no new network
    const callsAfterFirst = anilistCalls().length;
    await catalog.getRecommendations([103, 102, 101]); // order must not matter (sorted hash key)
    assert.strictEqual(anilistCalls().length, callsAfterFirst, 'sorted-seed cache key must hit memory cache');
  });

  await runTest('getRecommendations with empty seeds returns [] without network', async () => {
    resetFetchCalls();
    const recs = await catalog.getRecommendations([], 24);
    assert.deepStrictEqual(recs, []);
    assert.strictEqual(anilistCalls().length, 0);
  });
}

// --- GROUP 8: search (memory only) + details -----------------------------------
{
  const catalog = await freshCatalog();
  fetchHandler = anilistHandler;
  resetFetchCalls();
  resetDiskCache();
  await runTest('searchCatalog caches in memory only (5 min TTL), no disk file', async () => {
    const first = await catalog.searchCatalog('Frieren Test');
    assert.strictEqual(first.length, SEARCH_FIXTURE.length);
    assert.strictEqual(anilistCalls().length, 1);

    const second = await catalog.searchCatalog('Frieren Test');
    assert.deepStrictEqual(second, first);
    assert.strictEqual(anilistCalls().length, 1, 'memory cache must prevent second network call');

    const files = fs.existsSync(METADATA_CACHE_DIR)
      ? fs.readdirSync(METADATA_CACHE_DIR).filter((f) => f.startsWith('catalog_search_'))
      : [];
    assert.strictEqual(files.length, 0, 'search must not write disk cache');
  });

  await runTest('getCatalogDetails caches with TTL and writes disk cache', async () => {
    resetFetchCalls();
    const details = await catalog.getCatalogDetails(154587);
    assert.strictEqual(details.anilistId, 154587);
    assert.strictEqual(details.title.english, 'English 154587');
    assert.strictEqual(anilistCalls().length, 1);

    await catalog.getCatalogDetails(154587);
    assert.strictEqual(anilistCalls().length, 1, 'details must be cached within TTL');
    assert.ok(fs.existsSync(diskCacheFile('catalog_details_154587.json')));
  });

  await runTest('getCatalogDetails auto-expires ongoing entries once nextAiringEpisode has passed while FINISHED stays cached', async () => {
    const prevFetchHandler = fetchHandler;
    try {
      const ongoingCatalog = await freshCatalog();
      resetDiskCache();
      let callNum = 0;
      const pastAiringSec = Math.floor((Date.now() - 120_000) / 1000);
      fetchHandler = (url, init) => {
        const bodyText = typeof init?.body === 'string' ? init.body : '';
        if (bodyText.includes('777002')) {
          return jsonResponse(200, {
            data: {
              Media: rawMedia(777002, {
                status: 'FINISHED',
                nextAiringEpisode: { episode: 12, airingAt: pastAiringSec, timeUntilAiring: 0 },
              }),
            },
          });
        }
        callNum += 1;
        return jsonResponse(200, {
          data: {
            Media: rawMedia(777001, {
              status: 'RELEASING',
              nextAiringEpisode: { episode: callNum === 1 ? 5 : 6, airingAt: callNum === 1 ? pastAiringSec : pastAiringSec + 7 * 86400, timeUntilAiring: 0 },
            }),
          },
        });
      };
      resetFetchCalls();
      const first = await ongoingCatalog.getCatalogDetails(777001);
      assert.strictEqual(first.nextAiringEpisode.episode, 5);
      assert.strictEqual(anilistCalls().length, 1);

      const second = await ongoingCatalog.getCatalogDetails(777001);
      assert.strictEqual(second.nextAiringEpisode.episode, 6, 'passed nextAiringEpisode must bypass 24h TTL');
      assert.strictEqual(anilistCalls().length, 2);

      const third = await ongoingCatalog.getCatalogDetails(777001);
      assert.strictEqual(third.nextAiringEpisode.episode, 6, 'future nextAiringEpisode stays cached');
      assert.strictEqual(anilistCalls().length, 2);

      const finishedFirst = await ongoingCatalog.getCatalogDetails(777002);
      assert.strictEqual(finishedFirst.status, 'FINISHED');
      assert.strictEqual(anilistCalls().length, 3);
      await ongoingCatalog.getCatalogDetails(777002);
      assert.strictEqual(anilistCalls().length, 3, 'FINISHED entries stay cached for normal TTL');
    } finally {
      fetchHandler = prevFetchHandler;
    }
  });

  await runTest('searchCatalog with empty query returns [] without network', async () => {
    resetFetchCalls();
    assert.deepStrictEqual(await catalog.searchCatalog('   '), []);
    assert.strictEqual(anilistCalls().length, 0);
  });

  await runTest('getGenrePicks returns 24 unique items per genre rail for wide horizontal scrolling', async () => {
    resetFetchCalls();
    const rails = await catalog.getGenrePicks();
    assert.strictEqual(rails.length, 5);
    const seenIds = new Set();
    for (const rail of rails) {
      assert.strictEqual(rail.items.length, 24, `expected 24 items in ${rail.genre} rail`);
      for (const item of rail.items) {
        assert.ok(!seenIds.has(item.anilistId), `duplicate anilistId ${item.anilistId} across genre rails`);
        seenIds.add(item.anilistId);
      }
    }
    assert.ok(fs.existsSync(diskCacheFile('catalog_home_genre_picks_v2.json')), 'genre picks cache v2 file must be written');
  });

  await runTest('getDiscoverCatalog studio query filters adult titles, maps sort, and reuses cached studio batch across filters', async () => {
    const studioCatalog = await freshCatalog();
    resetDiskCache();
    resetFetchCalls();
    const prevFetchHandler = fetchHandler;
    const seenSortVars = [];
    const studioNodes = [
      rawMedia(9101, {
        title: { romaji: 'Frieren', english: 'Frieren: Beyond Journey\'s End', native: '葬送のフリーレン' },
        format: 'TV',
        genres: ['Adventure', 'Fantasy'],
        averageScore: 91,
        studios: { nodes: [{ id: 11, name: 'Madhouse', isAnimationStudio: true }] },
      }),
      rawMedia(9102, {
        title: { romaji: 'Redline', english: 'Redline', native: 'REDLINE' },
        format: 'MOVIE',
        genres: ['Action', 'Sci-Fi'],
        averageScore: 83,
        studios: { nodes: [{ id: 11, name: 'Madhouse', isAnimationStudio: true }] },
      }),
      rawMedia(9103, {
        title: { romaji: 'Adult Entry', english: 'Adult Entry', native: 'Adult' },
        format: 'OVA',
        isAdult: true,
        genres: ['Hentai'],
        averageScore: 70,
        studios: { nodes: [{ id: 11, name: 'Madhouse', isAnimationStudio: true }] },
      }),
    ];

    try {
      fetchHandler = (_url, init) => {
        const body = JSON.parse(init?.body || '{}');
        const q = String(body.query || '');
        const vars = body.variables || {};
        if (q.includes('Studio(id: $studioId)')) {
          seenSortVars.push(vars.sort);
          return jsonResponse(200, {
            data: {
              Studio: {
                id: vars.studioId,
                name: 'Madhouse',
                page0: { pageInfo: { hasNextPage: false }, nodes: studioNodes },
                page1: { pageInfo: { hasNextPage: false }, nodes: [] },
                page2: { pageInfo: { hasNextPage: false }, nodes: [] },
                page3: { pageInfo: { hasNextPage: false }, nodes: [] },
                media: { pageInfo: { hasNextPage: false }, nodes: studioNodes },
              },
            },
          });
        }
        return jsonResponse(400, { errors: [{ message: 'unexpected query in studio test' }] });
      };

      // Unfiltered studio fetch
      const allByStudio = await studioCatalog.getDiscoverCatalog({
        mode: 'popular',
        studioId: 11,
        studioName: 'Madhouse',
        sort: 'POPULARITY_DESC',
        page: 1,
      });
      assert.deepStrictEqual(allByStudio.items.map((i) => i.anilistId), [9101, 9102], 'adult/hentai entry must be stripped');
      assert.strictEqual(anilistCalls().length, 1);

      // With extra filters + SEARCH_MATCH sort -> maps sort to POPULARITY_DESC and caches batch across subsequent filter changes
      const moviesOnly = await studioCatalog.getDiscoverCatalog({
        mode: 'search',
        studioId: 11,
        studioName: 'Madhouse',
        format: 'MOVIE',
        sort: 'SEARCH_MATCH',
        page: 1,
      });
      assert.deepStrictEqual(moviesOnly.items.map((i) => i.anilistId), [9102]);
      assert.deepStrictEqual(seenSortVars[1], ['POPULARITY_DESC'], 'SEARCH_MATCH must map to POPULARITY_DESC for Studio.media');
      assert.strictEqual(anilistCalls().length, 2);

      const fantasyHighScore = await studioCatalog.getDiscoverCatalog({
        mode: 'popular',
        studioId: 11,
        studioName: 'Madhouse',
        genres: ['Fantasy'],
        minScore: 90,
        page: 1,
      });
      assert.deepStrictEqual(fantasyHighScore.items.map((i) => i.anilistId), [9101]);
      assert.strictEqual(anilistCalls().length, 2, 'changing extra studio filters must reuse cached studio batch');

      const searchInsideStudio = await studioCatalog.getDiscoverCatalog({
        mode: 'search',
        studioId: 11,
        studioName: 'Madhouse',
        search: 'redline',
        sort: 'SEARCH_MATCH',
        page: 1,
      });
      assert.deepStrictEqual(searchInsideStudio.items.map((i) => i.anilistId), [9102]);
      assert.strictEqual(anilistCalls().length, 2, 'searching inside cached studio batch must not issue extra API calls');
    } finally {
      fetchHandler = prevFetchHandler;
    }
  });

  await runTest('searchStudios prioritizes animation studios, falls back when unflagged, and caches results', async () => {
    const studioCatalog = await freshCatalog();
    resetDiskCache();
    resetFetchCalls();
    const prevFetchHandler = fetchHandler;

    try {
      assert.deepStrictEqual(await studioCatalog.searchStudios('   '), []);
      assert.strictEqual(anilistCalls().length, 0);

      fetchHandler = (_url, init) => {
        const body = JSON.parse(init?.body || '{}');
        const vars = body.variables || {};
        if (String(body.query || '').includes('studios(search: $search')) {
          if (vars.search === 'map') {
            return jsonResponse(200, {
              data: {
                Page: {
                  studios: [
                    { id: 10, name: 'MAPPA Music', isAnimationStudio: false },
                    { id: 569, name: 'MAPPA', isAnimationStudio: true },
                  ],
                },
              },
            });
          }
          return jsonResponse(200, {
            data: {
              Page: {
                studios: [
                  { id: 901, name: 'Unflagged Studio', isAnimationStudio: false },
                ],
              },
            },
          });
        }
        return jsonResponse(400, { errors: [{ message: 'unexpected query in searchStudios test' }] });
      };

      const prioritized = await studioCatalog.searchStudios('map');
      assert.deepStrictEqual(prioritized, [{ id: 569, name: 'MAPPA', isAnimationStudio: true }]);
      assert.strictEqual(anilistCalls().length, 1);

      const cached = await studioCatalog.searchStudios('  MAP  ');
      assert.deepStrictEqual(cached, [{ id: 569, name: 'MAPPA', isAnimationStudio: true }]);
      assert.strictEqual(anilistCalls().length, 1, 'repeated studio search must hit cache');

      const fallback = await studioCatalog.searchStudios('unflagged');
      assert.deepStrictEqual(fallback, [{ id: 901, name: 'Unflagged Studio', isAnimationStudio: false }]);
      assert.strictEqual(anilistCalls().length, 2);
    } finally {
      fetchHandler = prevFetchHandler;
    }
  });
}

// --- GROUP 9: ani.zip ------------------------------------------------------------
const FRIEREN_PAYLOAD = {
  titles: { en: 'Frieren: Beyond Journey`s End', ja: '葬送のフリーレン' },
  episodeCount: 28,
  specialCount: 25,
  episodes: {
    // Key order intentionally out of order to verify sorting
    '2': {
      episodeNumber: 2,
      episode: '2',
      title: { en: 'Ep Two', 'x-jat': 'Ep Two Jat', ja: '二人' },
      airdate: '2023-10-06',
      airDate: '2023-10-06',
      runtime: 26,
      image: 'https://img/ep2.jpg',
    },
    '1': {
      episodeNumber: 1,
      episode: '1',
      title: { en: 'The Journey`s End', 'x-jat': 'Bouken no Owari' },
      airDate: '2023-09-29',
      runtime: 26,
      image: 'https://img/ep1.jpg',
    },
    '3': {
      episode: '3',
      title: 'Plain String Title',
      airDateUtc: '2023-10-13T14:00:00Z',
      length: 30,
      image: 'https://img/ep3.jpg',
    },
  },
};

{
  const aniZip = await freshAniZip();
  fetchHandler = (url) => {
    if (url.startsWith('https://api.ani.zip/mappings?anilist_id=154587')) {
      return jsonResponse(200, FRIEREN_PAYLOAD);
    }
    return jsonResponse(404, {});
  };
  resetFetchCalls();
  resetDiskCache();

  await runTest('fetchAniZipMappings normalizes episodes map, sorted, locale titles', async () => {
    const eps = await aniZip.fetchAniZipMappings(154587);
    assert.strictEqual(eps.length, 3);
    assert.deepStrictEqual(eps.map((e) => e.number), [1, 2, 3], 'episodes must be sorted by number');
    assert.strictEqual(eps[0].title, 'The Journey`s End');
    assert.strictEqual(eps[0].airDate, '2023-09-29');
    assert.strictEqual(eps[0].runtime, 26);
    assert.strictEqual(eps[0].thumbnailUrl, 'https://img/ep1.jpg');
    assert.strictEqual(eps[2].title, 'Plain String Title', 'string titles must pass through');
    assert.strictEqual(eps[2].airDate, '2023-10-13T14:00:00Z', 'airDateUtc fallback');
    assert.strictEqual(eps[2].runtime, 30, 'length is a valid runtime fallback');

    assert.ok(fs.existsSync(diskCacheFile('anizip_154587.json')), 'ani.zip disk cache must be written');

    // TTL/memory: second call within TTL -> no network
    resetFetchCalls();
    const again = await aniZip.fetchAniZipMappings(154587);
    assert.strictEqual(anizipCalls().length, 0);
    assert.deepStrictEqual(again, eps);
  });
}

{
  const aniZip = await freshAniZip();

  await runTest('dropInterleavedShortRows drops ~3-min specials interleaved into main numbering', async () => {
    // Real-world poisoned snapshot (K-On! S1, ani.zip 2026-11): slots 2-7 held
    // ~3-minute chibi shorts with monthly air dates, real episodes kept runtime 25.
    const poisoned = [
      { number: 1, title: 'Disband the Club!', thumbnailUrl: 'i1', airDate: '2009-04-02', runtime: 25 },
      { number: 2, title: "Ricchan`s Kodak Moment Series: Mio / Yui", thumbnailUrl: 'i2', airDate: '2009-08-18', runtime: 3 },
      { number: 3, title: "Mio`s Panties: Stripe Sketch Show", thumbnailUrl: 'i3', airDate: '2009-09-15', runtime: 2 },
      { number: 4, title: 'Little Yui-chan: Christmas', thumbnailUrl: 'i4', airDate: '2009-10-20', runtime: 3 },
      { number: 5, title: 'Uninhabited Island Series', thumbnailUrl: 'i5', airDate: '2009-11-17', runtime: 3 },
      { number: 6, title: 'The Animal Series', thumbnailUrl: 'i6', airDate: '2009-12-15', runtime: 3 },
      { number: 7, title: 'Winter... Chapter', thumbnailUrl: 'i7', airDate: '2010-01-19', runtime: 3 },
      { number: 8, title: 'Freshman Reception!', thumbnailUrl: 'i8', airDate: '2009-05-21', runtime: 25 },
      { number: 9, title: 'New Club Member!', thumbnailUrl: 'i9', airDate: '2009-05-28', runtime: 25 },
      { number: 10, title: 'Training Camp Again!', thumbnailUrl: 'i10', airDate: '2009-06-04', runtime: 25 },
      { number: 11, title: 'Crisis!?', thumbnailUrl: 'i11', airDate: '2009-06-11', runtime: 25 },
      { number: 12, title: 'Light Music!', thumbnailUrl: 'i12', airDate: '2009-06-18', runtime: 25 },
      { number: 13, title: 'Winter Days!', thumbnailUrl: 'i13', airDate: '2009-06-25', runtime: 25 },
    ];
    const { kept, dropped } = aniZip.dropInterleavedShortRows(poisoned);
    assert.strictEqual(dropped, 6, 'all six interleaved shorts must be dropped');
    assert.deepStrictEqual(kept.map((e) => e.number), [1, 8, 9, 10, 11, 12, 13]);

    // The clean live payload must be untouched.
    const clean = poisoned.filter((e) => e.runtime === 25).map((e, i) => ({ ...e, number: i + 1 }));
    assert.strictEqual(aniZip.dropInterleavedShortRows(clean).dropped, 0);
  });

  await runTest('dropInterleavedShortRows keeps shorts-only shows and sparse runtime data', async () => {
    // A shorts-only series: the median itself is small -> nothing qualifies.
    const shortsOnly = Array.from({ length: 8 }, (_, i) => ({
      number: i + 1, title: `Short ${i + 1}`, thumbnailUrl: `s${i}`, airDate: null, runtime: 3,
    }));
    assert.strictEqual(aniZip.dropInterleavedShortRows(shortsOnly).dropped, 0);

    // Too few runtime-bearing rows to judge: never drop.
    const sparse = [
      { number: 1, title: 'A', thumbnailUrl: 'a', airDate: null, runtime: 25 },
      { number: 2, title: 'B', thumbnailUrl: 'b', airDate: null, runtime: 2 },
    ];
    assert.strictEqual(aniZip.dropInterleavedShortRows(sparse).dropped, 0);

    // No runtime data at all: never drop.
    const noRuntime = Array.from({ length: 5 }, (_, i) => ({
      number: i + 1, title: `Ep ${i + 1}`, thumbnailUrl: null, airDate: null, runtime: null,
    }));
    assert.strictEqual(aniZip.dropInterleavedShortRows(noRuntime).dropped, 0);
  });

  await runTest('dropInterleavedShortRows removes runtime-less Ura-On sketch compilations from K-On!!', async () => {
    const rows = [
      { number: 10, title: 'Teacher!', thumbnailUrl: null, airDate: null, runtime: null },
      { number: 11, title: 'Childhood Memories: Yui’s Dream / Nodoka, Ritsu, Mio, Tsumugi / Sawako’s Dream', thumbnailUrl: null, airDate: null, runtime: null },
      { number: 12, title: 'Summer Festival!', thumbnailUrl: null, airDate: null, runtime: null },
      { number: 16, title: 'To the Rescue! Yui-chanman: Sticker / Sweet Bean Paste / Pain No More / Extra: Light Music Club Rap', thumbnailUrl: null, airDate: null, runtime: null },
    ];
    const { kept, dropped } = aniZip.dropInterleavedShortRows(rows);
    assert.strictEqual(dropped, 2);
    assert.deepStrictEqual(kept.map((episode) => episode.number), [10, 12]);
  });
}

{
  const aniZip = await freshAniZip();
  fetchHandler = (url) => {
    if (url.includes('anilist_id=206814')) {
      return jsonResponse(200, { episodes: {}, mappings: { anilist_id: 206814, kitsu_id: 50497 } });
    }
    if (url.startsWith('https://graphql.anilist.co')) {
      return jsonResponse(200, { data: { Media: {
        episodes: 2,
        title: { english: 'The God of Destruction', romaji: 'The God of Destruction', native: null },
        synonyms: [],
        streamingEpisodes: [],
      } } });
    }
    if (url.endsWith('/anime/50497')) {
      return jsonResponse(200, { data: { attributes: {
        canonicalTitle: 'The God of Destruction',
        titles: { en: 'The God of Destruction', en_jp: 'The God of Destruction' },
        abbreviatedTitles: [],
        episodeCount: 2,
      } } });
    }
    if (url.includes('/anime/50497/episodes')) {
      return jsonResponse(200, {
        data: [
          { attributes: { number: 1, titles: { en: 'The God Who Destroys' }, canonicalTitle: 'The God Who Destroys', airdate: '2026-10-11', length: 23, thumbnail: { large: 'https://img/kitsu-1.jpg' } } },
          { attributes: { number: 2, titles: { en: 'The God of Destruction Heads to the Planet of the Kai' }, airdate: '2026-10-18', length: 23, thumbnail: { large: 'https://img/kitsu-2.jpg' } } },
          { attributes: { number: 3, titles: {}, canonicalTitle: null, airdate: null, length: 23, thumbnail: null } },
        ],
        links: { next: null },
      });
    }
    return jsonResponse(404, {});
  };
  resetFetchCalls();
  resetDiskCache();

  await runTest('fetchRemoteEpisodes accepts only a verified Kitsu mapping and excludes out-of-range episodes', async () => {
    // The payload shape is { episodes, airedThrough, nextAiringAt, ... } — the
    // airing context rides along with the list (consumed by AnimeDetailView).
    const { episodes } = await aniZip.fetchRemoteEpisodes(206814);
    assert.deepStrictEqual(episodes.map((episode) => episode.number), [1, 2]);
    assert.strictEqual(episodes[0].title, 'The God Who Destroys');
    assert.strictEqual(episodes[0].thumbnailUrl, 'https://img/kitsu-1.jpg');
    assert.strictEqual(episodes[1].title, 'The God of Destruction Heads to the Planet of the Kai');
    assert.strictEqual(anizipCalls().length, 1);
    assert.strictEqual(fetchCalls.filter((call) => call.url.includes('kitsu.io/api/edge/anime/50497/episodes')).length, 1);
    assert.strictEqual(anilistCalls().length, 1, 'AniList identity/count is checked before using Kitsu metadata');
    const cached = JSON.parse(fs.readFileSync(diskCacheFile('anizip_206814.json'), 'utf-8'));
    assert.strictEqual(String(cached.kitsuId), '50497');
    assert.strictEqual(cached.episodes.length, 2);
  });
}

{
  const aniZip = await freshAniZip();
  fetchHandler = (url) => {
    if (url.startsWith('https://api.ani.zip/mappings?anilist_id=210001')) {
      return jsonResponse(200, {
        titles: { en: 'Phantom Cap Test' },
        episodeCount: 3,
        episodes: {
          '1': { episode: '1', title: 'Slot One', airDate: '2026-01-03', runtime: 24, image: 'https://img/p1.jpg' },
          '2': { episode: '2', title: 'Slot Two', airDate: '2026-01-10', runtime: 24, image: 'https://img/p2.jpg' },
          // Franchise extra numbered beyond the season (ani.zip crosswalks
          // list OVAs this way — observed live: K-On!'s OVA arrived as ep 19).
          '5': { episode: '5', title: 'Franchise OVA Extra', airDate: '2026-03-01', runtime: 25, image: 'https://img/p5.jpg' },
        },
      });
    }
    // The live AniList query must never fire while the persisted context
    // stands — anilistCalls().length is asserted to stay at 0.
    return jsonResponse(404, {});
  };
  resetFetchCalls();
  resetDiskCache();
  // Pre-persist the airing context (as a previous view-open of this title
  // would have written it): identityEpisodeCount is the persisted official
  // episode count that must cap every source when the live context query is
  // skipped (context still stands).
  fs.mkdirSync(METADATA_CACHE_DIR, { recursive: true });
  fs.writeFileSync(diskCacheFile('anicontext_210001.json'), JSON.stringify({
    airedThrough: null,
    nextAiringAt: null,
    seasonStartAt: null,
    bannerUrl: null,
    posterUrl: null,
    identityTitles: ['Phantom Cap Test'],
    identitySeason: null,
    identityEpisodeCount: 2,
    streamEpisodes: [],
    schedule: [],
    fetchedAt: Date.now(),
  }, null, 2), 'utf-8');

  await runTest('persisted identityEpisodeCount caps franchise extras when the context query is skipped', async () => {
    const { episodes } = await aniZip.fetchRemoteEpisodes(210001);
    assert.deepStrictEqual(episodes.map((episode) => episode.number), [1, 2], 'phantom rows beyond the persisted count must not leak into the grid');
    assert.strictEqual(episodes[0].title, 'Slot One');
    assert.strictEqual(episodes[1].title, 'Slot Two');
    assert.strictEqual(anilistCalls().length, 0, 'served-from-cache context must skip the live AniList query');
    // The rewritten context must carry the persisted count forward.
    const rewritten = JSON.parse(fs.readFileSync(diskCacheFile('anicontext_210001.json'), 'utf-8'));
    assert.strictEqual(rewritten.identityEpisodeCount, 2);
    const anizipCache = JSON.parse(fs.readFileSync(diskCacheFile('anizip_210001.json'), 'utf-8'));
    assert.deepStrictEqual(anizipCache.episodes.map((e) => e.number), [1, 2], 'the disk cache must only hold in-range rows');
  });
}

{
  const haruhiChronological = Array.from({ length: 28 }, (_, i) => {
    const num = i + 1;
    let title = `Haruhi Chronological ${num}`;
    if (num === 1) title = 'The Melancholy of Haruhi Suzumiya I';
    else if (num === 8) title = 'Bamboo Leaf Rhapsody';
    else if (num === 14) title = 'Endless Eight III';
    else if (num === 28) title = 'Someday in the Rain';
    return { title: `Episode ${num} - ${title}`, thumbnail: `https://img/chron-${num}.jpg` };
  });
  const haruhiS2OnlyKitsu = Array.from({ length: 14 }, (_, i) => {
    const num = i + 1;
    const title = num === 1 ? 'Bamboo Leaf Rhapsody' : `Season Two Ep ${num}`;
    return {
      attributes: {
        number: num,
        titles: { en: title },
        canonicalTitle: title,
        airdate: `2009-05-${String(num).padStart(2, '0')}`,
        length: 24,
        thumbnail: { large: `https://img/kitsu-s2-${num}.jpg` },
      },
    };
  });

  const aniZip = await freshAniZip();
  fetchHandler = (url) => {
    if (url.includes('anilist_id=4382')) {
      return jsonResponse(200, { episodes: {}, mappings: { anilist_id: 4382, kitsu_id: 3579 } });
    }
    if (url.startsWith('https://graphql.anilist.co')) {
      return jsonResponse(200, {
        data: {
          Media: {
            episodes: 28,
            status: 'FINISHED',
            title: { english: 'The Melancholy of Haruhi Suzumiya (2009)', romaji: 'Suzumiya Haruhi no Yuuutsu (2009)', native: null },
            synonyms: [],
            streamingEpisodes: haruhiChronological,
          },
        },
      });
    }
    if (url.endsWith('/anime/3579')) {
      return jsonResponse(200, {
        data: {
          attributes: {
            canonicalTitle: 'The Melancholy of Haruhi Suzumiya (2009)',
            titles: { en: 'The Melancholy of Haruhi Suzumiya (2009)', en_jp: 'Suzumiya Haruhi no Yuuutsu (2009)' },
            abbreviatedTitles: [],
            episodeCount: 14,
          },
        },
      });
    }
    if (url.includes('/anime/3579/episodes')) {
      return jsonResponse(200, { data: haruhiS2OnlyKitsu, links: { next: null } });
    }
    return jsonResponse(404, {});
  };
  resetFetchCalls();
  resetDiskCache();
  fs.mkdirSync(METADATA_CACHE_DIR, { recursive: true });
  // Simulate poisoned legacy caches (identityEpisodeCount: null and unversioned Kitsu cache).
  fs.writeFileSync(diskCacheFile('anicontext_4382.json'), JSON.stringify({
    airedThrough: null,
    nextAiringAt: null,
    seasonStartAt: null,
    bannerUrl: null,
    posterUrl: null,
    identityTitles: ['The Melancholy of Haruhi Suzumiya (2009)'],
    identitySeason: null,
    identityEpisodeCount: null,
    streamEpisodes: haruhiChronological.map((ep, idx) => ({
      number: idx + 1,
      title: ep.title.replace(/^Episode \d+ - /, ''),
      thumbnailUrl: ep.thumbnail,
    })),
    schedule: [],
    fetchedAt: Date.now(),
  }, null, 2), 'utf-8');
  fs.writeFileSync(diskCacheFile('kitsu_eps_3579.json'), JSON.stringify({
    kitsuId: '3579',
    fetchedAt: Date.now(),
    episodes: haruhiS2OnlyKitsu.map((e) => ({
      number: e.attributes.number,
      title: e.attributes.canonicalTitle,
      thumbnailUrl: e.attributes.thumbnail.large,
      airDate: e.attributes.airdate,
      runtime: 24,
    })),
  }, null, 2), 'utf-8');

  await runTest('fetchRemoteEpisodes rejects 14-episode Kitsu mapping for 28-episode Haruhi 2009 without splicing', async () => {
    const { episodes } = await aniZip.fetchRemoteEpisodes(4382);
    assert.strictEqual(episodes.length, 28, 'all 28 chronological episodes must be preserved');
    assert.strictEqual(episodes[0].title, 'The Melancholy of Haruhi Suzumiya I');
    assert.strictEqual(episodes[0].thumbnailUrl, 'https://img/chron-1.jpg');
    assert.strictEqual(episodes[7].title, 'Bamboo Leaf Rhapsody');
    assert.strictEqual(episodes[13].title, 'Endless Eight III');
    assert.strictEqual(episodes[27].title, 'Someday in the Rain');
    assert.strictEqual(anilistCalls().length, 1, 'legacy context with identityEpisodeCount: null must refresh from AniList');
    assert.strictEqual(fetchCalls.filter((c) => c.url.includes('/anime/3579/episodes')).length, 0, 'mismatched 14-ep Kitsu episodes must not be fetched');

    // Even if another lookup wrote a v2 cache for 3579 with episodeCount: 14, it must not splice into 4382.
    const aniZip2 = await freshAniZip();
    fs.writeFileSync(diskCacheFile('kitsu_eps_3579.json'), JSON.stringify({
      version: 2,
      kitsuId: '3579',
      fetchedAt: Date.now(),
      episodeCount: 14,
      episodes: haruhiS2OnlyKitsu.map((e) => ({
        number: e.attributes.number,
        title: e.attributes.canonicalTitle,
        thumbnailUrl: e.attributes.thumbnail.large,
        airDate: e.attributes.airdate,
        runtime: 24,
      })),
    }, null, 2), 'utf-8');
    fs.rmSync(diskCacheFile('anizip_4382.json'), { force: true });
    const res2 = await aniZip2.fetchRemoteEpisodes(4382);
    assert.strictEqual(res2.episodes.length, 28);
    assert.strictEqual(res2.episodes[0].title, 'The Melancholy of Haruhi Suzumiya I');
    assert.strictEqual(res2.episodes[0].thumbnailUrl, 'https://img/chron-1.jpg');
  });
}

{
  const aniZip = await freshAniZip();
  const haruhi2009Stream = Array.from({ length: 28 }, (_, i) => ({
    title: `Episode ${i + 1} - ${i === 0 ? 'The Melancholy of Haruhi Suzumiya I' : `Chron Ep ${i + 1}`}`,
    thumbnail: `https://wrong-rebroadcast/ep-${i + 1}.jpg`,
  }));
  const haruhi2006AniZip = Object.fromEntries(
    Array.from({ length: 14 }, (_, i) => {
      const n = i + 1;
      const title = n === 1 ? 'The Adventures of Mikuru Asahina Episode 00' : n === 4 ? 'The Boredom of Haruhi Suzumiya' : `Broadcast Ep ${n}`;
      return [String(n), { episode: String(n), title: { en: title }, airDate: `2006-04-${String(n).padStart(2, '0')}`, runtime: 24, image: n === 4 ? null : `https://img/2006-${n}.jpg` }];
    }),
  );

  fetchHandler = (url) => {
    if (url.includes('anilist_id=849')) {
      return jsonResponse(200, { episodeCount: 14, episodes: haruhi2006AniZip, mappings: { anilist_id: 849, kitsu_id: 751 } });
    }
    if (url.startsWith('https://graphql.anilist.co')) {
      return jsonResponse(200, {
        data: {
          Media: {
            episodes: 14,
            status: 'FINISHED',
            title: { english: 'The Melancholy of Haruhi Suzumiya', romaji: 'Suzumiya Haruhi no Yuuutsu', native: null },
            synonyms: [],
            streamingEpisodes: haruhi2009Stream,
          },
        },
      });
    }
    if (url.endsWith('/anime/751')) {
      return jsonResponse(200, {
        data: {
          attributes: {
            canonicalTitle: 'The Melancholy of Haruhi Suzumiya',
            titles: { en: 'The Melancholy of Haruhi Suzumiya', en_jp: 'Suzumiya Haruhi no Yuuutsu' },
            abbreviatedTitles: [],
            episodeCount: 14,
          },
        },
      });
    }
    if (url.includes('/anime/751/episodes')) {
      return jsonResponse(200, {
        data: Array.from({ length: 14 }, (_, i) => {
          const n = i + 1;
          const title = n === 1 ? 'The Adventures of Mikuru Asahina Episode 00' : n === 4 ? 'The Boredom of Haruhi Suzumiya' : `Broadcast Ep ${n}`;
          return {
            attributes: {
              number: n,
              titles: { en: title },
              canonicalTitle: title,
              airdate: `2006-04-${String(n).padStart(2, '0')}`,
              length: 24,
              thumbnail: { large: `https://kitsu-2006/ep-${n}.jpg` },
            },
          };
        }),
        links: { next: null },
      });
    }
    return jsonResponse(404, {});
  };
  resetFetchCalls();
  resetDiskCache();

  await runTest('fetchRemoteEpisodes shields 14-ep Haruhi 2006 from 28-ep rebroadcast streamingEpisodes overflow', async () => {
    const { episodes } = await aniZip.fetchRemoteEpisodes(849);
    assert.strictEqual(episodes.length, 14);
    assert.strictEqual(episodes[0].title, 'The Adventures of Mikuru Asahina Episode 00');
    assert.strictEqual(episodes[3].title, 'The Boredom of Haruhi Suzumiya');
    assert.strictEqual(episodes[3].thumbnailUrl, 'https://kitsu-2006/ep-4.jpg', 'must refill from matching 2006 Kitsu rather than overflowing 2009 stream thumbnail');
  });
}

{
  const { getKitsuMetadata } = await import('../electron/kitsu.ts');
  fetchHandler = (url) => {
    if (url.startsWith('https://graphql.anilist.co')) {
      return jsonResponse(200, {
        data: {
          Page: {
            media: [
              {
                id: 4382,
                idMal: 4382,
                episodes: 28,
                title: { romaji: 'Suzumiya Haruhi no Yuuutsu (2009)', english: 'The Melancholy of Haruhi Suzumiya (2009)' },
                bannerImage: null,
                coverImage: { extraLarge: 'https://img/cover.jpg', large: 'https://img/cover.jpg' },
                description: 'Chronological 2009 broadcast',
                genres: ['Comedy'],
                averageScore: 72,
                streamingEpisodes: Array.from({ length: 28 }, (_, i) => ({
                  title: `Episode ${i + 1} - ${i === 0 ? 'The Melancholy of Haruhi Suzumiya I' : `Chron Ep ${i + 1}`}`,
                  thumbnail: `https://img/al-${i + 1}.jpg`,
                })),
              },
            ],
          },
        },
      });
    }
    if (url.includes('filter[text]=Haruhi+Regression+2009') || url.includes('filter[text]=Haruhi%20Regression%202009')) {
      return jsonResponse(200, {
        data: [
          { id: '3579', attributes: { canonicalTitle: 'Haruhi Regression 2009', titles: { en: 'Haruhi Regression 2009' }, episodeCount: 14 } },
        ],
      });
    }
    if (url.includes('/anime/3579/episodes')) {
      if (url.includes('page[limit]=50')) {
        return jsonResponse(400, { errors: [{ detail: 'Limit exceeds maximum page size of 20' }] });
      }
      return jsonResponse(200, {
        data: Array.from({ length: 14 }, (_, i) => ({
          attributes: {
            number: i + 1,
            titles: { en: i === 0 ? 'Bamboo Leaf Rhapsody' : `S2 Ep ${i + 1}` },
            canonicalTitle: i === 0 ? 'Bamboo Leaf Rhapsody' : `S2 Ep ${i + 1}`,
            synopsis: null,
            thumbnail: { large: `https://img/kitsu-s2-${i + 1}.jpg` },
          },
        })),
        links: {},
      });
    }
    if (url.includes('filter[text]=Kitsu+400+Fallback') || url.includes('filter[text]=Kitsu%20400%20Fallback')) {
      return jsonResponse(200, {
        data: [
          { id: '9901', attributes: { canonicalTitle: 'Kitsu 400 Fallback', titles: { en: 'Kitsu 400 Fallback' }, episodeCount: 25 } },
        ],
      });
    }
    if (url.includes('/anime/9901/episodes')) {
      if (url.includes('page[limit]=50')) {
        return jsonResponse(400, { errors: [{ detail: 'Limit exceeds maximum page size of 20' }] });
      }
      if (url.includes('page[offset]=0')) {
        return jsonResponse(200, {
          data: Array.from({ length: 20 }, (_, i) => ({
            attributes: {
              number: i + 1,
              titles: { en: `Fallback Ep ${i + 1}` },
              canonicalTitle: `Fallback Ep ${i + 1}`,
              synopsis: null,
              thumbnail: { large: `https://img/fb-${i + 1}.jpg` },
            },
          })),
          links: { next: 'https://kitsu.io/api/edge/anime/9901/episodes?page[offset]=20' },
        });
      }
      return jsonResponse(200, {
        data: Array.from({ length: 5 }, (_, i) => ({
          attributes: {
            number: 21 + i,
            titles: { en: `Fallback Ep ${21 + i}` },
            canonicalTitle: `Fallback Ep ${21 + i}`,
            synopsis: null,
            thumbnail: { large: `https://img/fb-${21 + i}.jpg` },
          },
        })),
        links: {},
      });
    }
    return jsonResponse(404, {});
  };
  resetFetchCalls();
  resetDiskCache();

  await runTest('getKitsuMetadata falls back from page[limit]=50 HTTP 400 to limit=20 and skips mismatched Kitsu episode merges', async () => {
    const res = await getKitsuMetadata('Haruhi Regression 2009', 28);
    assert.ok(res);
    assert.strictEqual(Object.keys(res.episodes).length, 28);
    assert.strictEqual(res.episodes[1].title, 'The Melancholy of Haruhi Suzumiya I');
    assert.strictEqual(res.episodes[1].thumbnailUrl, 'https://img/al-1.jpg', 'must not splice Kitsu 14-ep thumbnails onto 28-ep AniList entry');

    // Verify 400 -> limit=20 pagination works across multiple pages (20 + 5 = 25 episodes)
    fetchHandler = (url) => {
      if (url.startsWith('https://graphql.anilist.co')) {
        return jsonResponse(200, {
          data: {
            Page: {
              media: [
                {
                  id: 999901,
                  idMal: 999901,
                  episodes: 25,
                  title: { romaji: 'Kitsu 400 Fallback', english: 'Kitsu 400 Fallback' },
                  bannerImage: null,
                  coverImage: { extraLarge: 'https://img/cover.jpg', large: 'https://img/cover.jpg' },
                  description: 'Fallback pagination test',
                  genres: ['Action'],
                  averageScore: 80,
                  streamingEpisodes: [],
                },
              ],
            },
          },
        });
      }
      if (url.includes('filter[text]=')) {
        return jsonResponse(200, {
          data: [
            { id: '9901', attributes: { canonicalTitle: 'Kitsu 400 Fallback', titles: { en: 'Kitsu 400 Fallback' }, episodeCount: 25 } },
          ],
        });
      }
      if (url.includes('/anime/9901/episodes')) {
        if (url.includes('page[limit]=50')) {
          return jsonResponse(400, { errors: [{ detail: 'Limit exceeds maximum page size of 20' }] });
        }
        if (url.includes('page[offset]=0')) {
          return jsonResponse(200, {
            data: Array.from({ length: 20 }, (_, i) => ({
              attributes: {
                number: i + 1,
                titles: { en: `Fallback Ep ${i + 1}` },
                canonicalTitle: `Fallback Ep ${i + 1}`,
                synopsis: null,
                thumbnail: { large: `https://img/fb-${i + 1}.jpg` },
              },
            })),
            links: { next: 'https://kitsu.io/api/edge/anime/9901/episodes?page[offset]=20' },
          });
        }
        return jsonResponse(200, {
          data: Array.from({ length: 5 }, (_, i) => ({
            attributes: {
              number: 21 + i,
              titles: { en: `Fallback Ep ${21 + i}` },
              canonicalTitle: `Fallback Ep ${21 + i}`,
              synopsis: null,
              thumbnail: { large: `https://img/fb-${21 + i}.jpg` },
            },
          })),
          links: {},
        });
      }
      return jsonResponse(404, {});
    };
    const fb = await getKitsuMetadata('Kitsu 400 Fallback', 25);
    assert.ok(fb);
    assert.strictEqual(Object.keys(fb.episodes).length, 25);
    assert.strictEqual(fb.episodes[1].title, 'Fallback Ep 1');
    assert.strictEqual(fb.episodes[25].title, 'Fallback Ep 25');

    // Verify 14-ep Haruhi 2006 in getKitsuMetadata drops overflowing 28-ep AniList streamingEpisodes in favor of matching 14-ep Kitsu
    fetchHandler = (url) => {
      if (url.startsWith('https://graphql.anilist.co')) {
        return jsonResponse(200, {
          data: {
            Page: {
              media: [
                {
                  id: 849,
                  idMal: 849,
                  episodes: 14,
                  title: { romaji: 'Suzumiya Haruhi no Yuuutsu', english: 'The Melancholy of Haruhi Suzumiya' },
                  bannerImage: null,
                  coverImage: { extraLarge: 'https://img/849.jpg', large: 'https://img/849.jpg' },
                  description: 'Original 2006 broadcast',
                  genres: ['Comedy'],
                  averageScore: 76,
                  streamingEpisodes: Array.from({ length: 28 }, (_, i) => ({
                    title: `Episode ${i + 1} - ${i === 0 ? 'The Melancholy of Haruhi Suzumiya I' : `Chron Ep ${i + 1}`}`,
                    thumbnail: `https://img/chron-${i + 1}.jpg`,
                  })),
                },
              ],
            },
          },
        });
      }
      if (url.includes('filter[text]=')) {
        return jsonResponse(200, {
          data: [
            { id: '751', attributes: { canonicalTitle: 'Haruhi 2006 Kitsu Test', titles: { en: 'Haruhi 2006 Kitsu Test' }, episodeCount: 14 } },
          ],
        });
      }
      if (url.includes('/anime/751/episodes')) {
        if (url.includes('page[limit]=50')) {
          return jsonResponse(400, { errors: [{ detail: 'Limit exceeds maximum page size of 20' }] });
        }
        return jsonResponse(200, {
          data: Array.from({ length: 14 }, (_, i) => ({
            attributes: {
              number: i + 1,
              titles: { en: i === 0 ? 'The Adventures of Mikuru Asahina Episode 00' : `Broadcast Ep ${i + 1}` },
              canonicalTitle: i === 0 ? 'The Adventures of Mikuru Asahina Episode 00' : `Broadcast Ep ${i + 1}`,
              synopsis: null,
              thumbnail: { large: `https://img/2006-kitsu-${i + 1}.jpg` },
            },
          })),
          links: {},
        });
      }
      return jsonResponse(404, {});
    };
    const orig2006 = await getKitsuMetadata('Haruhi 2006 Kitsu Test', 14);
    assert.ok(orig2006);
    assert.strictEqual(Object.keys(orig2006.episodes).length, 14, 'must drop overflowing 28-ep AniList stream when Kitsu matches 14 eps');
    assert.strictEqual(orig2006.episodes[1].title, 'The Adventures of Mikuru Asahina Episode 00');
    assert.strictEqual(orig2006.episodes[1].thumbnailUrl, 'https://img/2006-kitsu-1.jpg');
  });
}

{
  const aniZip = await freshAniZip();
  resetFetchCalls();
  resetDiskCache();
  await runTest('fetchRemoteEpisodes resolves Metahub clearlogo, rejects /icons/, and falls back to TVDB Clearlogo', async () => {
    fetchHandler = (url) => {
      if (url.includes('anime-list-mini.json')) {
        return jsonResponse(200, []);
      }
      if (url.includes('graphql.anilist.co')) {
        return jsonResponse(200, {
          data: {
            Media: {
              id: 999101,
              title: { romaji: 'Logo Test', english: 'Logo Test', native: 'ロゴテスト' },
              episodes: 12,
              season: 'FALL',
              seasonYear: 2025,
              status: 'FINISHED',
              nextAiringEpisode: null,
              bannerImage: null,
              coverImage: { extraLarge: 'https://img/poster.jpg', large: 'https://img/poster.jpg' },
              streamingEpisodes: [],
              airingSchedule: { nodes: [] },
              relations: { edges: [] },
            },
          },
        });
      }
      if (url.includes('anilist_id=999101')) {
        return jsonResponse(200, {
          mappings: { imdb_id: 'tt35769369' },
          images: [
            { coverType: 'Banner', url: 'https://artworks.thetvdb.com/banners/graphical/453057-g.jpg' },
            { coverType: 'Fanart', url: 'https://artworks.thetvdb.com/banners/v4/series/453057/backgrounds/fanart.jpg' },
            { coverType: 'Clearlogo', url: 'https://artworks.thetvdb.com/banners/v4/series/453057/clearlogo/logo.png' },
          ],
          episodes: {
            '1': { episode: '1', title: { en: 'Ep 1' }, runtime: 24, image: 'https://img/e1.jpg', airdate: '2025-10-01' },
          },
        });
      }
      if (url.includes('anilist_id=999102')) {
        return jsonResponse(200, {
          mappings: {},
          images: [
            { coverType: 'Banner', url: 'https://artworks.thetvdb.com/banners/graphical/123-g.jpg' },
            { coverType: 'Clearlogo', url: 'https://artworks.thetvdb.com/banners/v4/series/123/icons/icon.jpg' },
            { coverType: 'ClearLogo', url: 'https://artworks.thetvdb.com/banners/v4/series/123/icons/square.png' },
          ],
          episodes: {
            '1': { episode: '1', title: { en: 'Ep 1' }, runtime: 24, image: 'https://img/e1.jpg', airdate: '2025-10-01' },
          },
        });
      }
      if (url.includes('anilist_id=999103')) {
        return jsonResponse(200, {
          mappings: {},
          images: [
            { coverType: 'Fanart', url: 'https://artworks.thetvdb.com/banners/v4/series/777/backgrounds/fanart777.jpg' },
            { coverType: 'Clearlogo', url: 'https://artworks.thetvdb.com/banners/v4/series/777/clearlogo/67890.png' },
          ],
          episodes: {
            '1': { episode: '1', title: { en: 'Ep 1' }, runtime: 24, image: 'https://img/e1.jpg', airdate: '2025-10-01' },
          },
        });
      }
      return jsonResponse(404, {});
    };

    const withImdb = await aniZip.fetchRemoteEpisodes(999101);
    assert.strictEqual(withImdb.logoUrl, 'https://images.metahub.space/logo/medium/tt35769369/img');
    assert.strictEqual(withImdb.fallbackLogoUrl, 'https://artworks.thetvdb.com/banners/v4/series/453057/clearlogo/logo.png');
    assert.strictEqual(withImdb.bannerUrl, 'https://images.metahub.space/background/large/tt35769369/img');
    assert.strictEqual(withImdb.fallbackBannerUrl, 'https://artworks.thetvdb.com/banners/v4/series/453057/backgrounds/fanart.jpg');

    const iconsOnly = await aniZip.fetchRemoteEpisodes(999102);
    assert.strictEqual(iconsOnly.logoUrl, null);
    assert.strictEqual(iconsOnly.fallbackLogoUrl, null);
    assert.strictEqual(iconsOnly.bannerUrl, null, 'low-res TVDB Banner strips must be rejected');

    const tvdbFallback = await aniZip.fetchRemoteEpisodes(999103);
    assert.strictEqual(tvdbFallback.logoUrl, 'https://artworks.thetvdb.com/banners/v4/series/777/clearlogo/67890.png');
    assert.strictEqual(tvdbFallback.fallbackLogoUrl, null);
    assert.strictEqual(tvdbFallback.bannerUrl, 'https://artworks.thetvdb.com/banners/v4/series/777/backgrounds/fanart777.jpg');
    assert.strictEqual(tvdbFallback.fallbackBannerUrl, null);
  });
}

{
  const aniZip = await freshAniZip();
  resetFetchCalls();
  resetDiskCache();
  await runTest('extractTvdbSeasonNumber, parseTvdbSeasonBackgrounds & getFastHeroBannerSources resolve & cache TVDB official season background', async () => {
    assert.strictEqual(
      aniZip.extractTvdbSeasonNumber({
        episodes: {
          '0': { seasonNumber: 0 },
          S1: { seasonNumber: 0 },
          '1': { seasonNumber: 4 },
          '2': { seasonNumber: 4 },
        },
      }),
      4,
      'must pick dominant regular-episode TVDB seasonNumber and ignore specials'
    );

    const sampleHtml = [
      '<img src="https://artworks.thetvdb.com/banners/series/348545/backgrounds/series-wide.jpg">',
      '<a href="https://artworks.thetvdb.com/banners/v4/season/1987357/backgrounds/thumb_t.jpg"></a>',
      '<a href="https://artworks.thetvdb.com/banners/v4/season/1987357/backgrounds/68e6b0410943d.jpg" rel="artwork_backgrounds"></a>',
      '<a href="https://artworks.thetvdb.com/banners/v4/season/1987357/backgrounds/63de60ea560aa.jpg" rel="artwork_backgrounds"></a>',
    ].join('\n');
    assert.deepStrictEqual(aniZip.parseTvdbSeasonBackgrounds(sampleHtml), [
      'https://artworks.thetvdb.com/banners/v4/season/1987357/backgrounds/68e6b0410943d.jpg',
      'https://artworks.thetvdb.com/banners/v4/season/1987357/backgrounds/63de60ea560aa.jpg',
    ]);

    fetchHandler = (url) => {
      if (url.includes('anime-list-mini.json')) return jsonResponse(200, []);
      if (url.includes('anilist_id=145139')) {
        return jsonResponse(200, {
          mappings: { thetvdb_id: 348545, imdb_id: 'tt9335498', kitsu_id: 45866 },
          images: [
            { coverType: 'Fanart', url: 'https://artworks.thetvdb.com/banners/v4/series/348545/backgrounds/series.jpg' },
            { coverType: 'Clearlogo', url: 'https://artworks.thetvdb.com/banners/v4/series/348545/clearlogo/logo.png' },
          ],
          episodes: { '1': { seasonNumber: 4, episode: '1', title: { en: 'Someone`s Dream' } } },
        });
      }
      if (url.includes('/anime/45866')) {
        return jsonResponse(200, { data: { attributes: { coverImage: { original: 'https://media.kitsu.app/anime/45866/cover_image/s4.jpg' } } } });
      }
      if (url === 'https://thetvdb.com/dereferrer/series/348545') {
        return { ok: true, status: 200, url: 'https://thetvdb.com/series/demon-slayer-kimetsu-no-yaiba', headers: { get: () => null }, text: async () => '' };
      }
      if (url === 'https://thetvdb.com/series/demon-slayer-kimetsu-no-yaiba/seasons/official/4') {
        return { ok: true, status: 200, url, headers: { get: () => null }, text: async () => sampleHtml };
      }
      return jsonResponse(404, {});
    };

    const fast = await aniZip.getFastHeroBannerSources(145139);
    assert.strictEqual(fast.tvdbSeasonBannerUrl, 'https://artworks.thetvdb.com/banners/v4/season/1987357/backgrounds/68e6b0410943d.jpg');
    assert.strictEqual(fast.kitsuBannerUrl, 'https://media.kitsu.app/anime/45866/cover_image/s4.jpg');
    assert.strictEqual(fast.bannerUrl, 'https://images.metahub.space/background/large/tt9335498/img');
    assert.strictEqual(fast.logoUrl, 'https://images.metahub.space/logo/medium/tt9335498/img');
    assert.strictEqual(fast.fallbackLogoUrl, 'https://artworks.thetvdb.com/banners/v4/series/348545/clearlogo/logo.png');
    assert.ok(fs.existsSync(diskCacheFile('tvdb_season_cache_v1.json')), 'TVDB season cache must persist on disk');

    // Second call with offline fetch confirms cached TVDB season banner & metadata
    const reloaded = await freshAniZip();
    resetFetchCalls();
    fetchHandler = () => jsonResponse(404, {});
    const cachedFast = await reloaded.getFastHeroBannerSources(145139);
    assert.strictEqual(cachedFast.tvdbSeasonBannerUrl, 'https://artworks.thetvdb.com/banners/v4/season/1987357/backgrounds/68e6b0410943d.jpg');
    assert.strictEqual(cachedFast.logoUrl, 'https://images.metahub.space/logo/medium/tt9335498/img');
    assert.strictEqual(cachedFast.fallbackLogoUrl, 'https://artworks.thetvdb.com/banners/v4/series/348545/clearlogo/logo.png');
    assert.strictEqual(fetchCalls.filter((c) => c.url.includes('thetvdb.com')).length, 0, 'cached TVDB season banner must hit 0 TVDB requests on reload');
  });
}

{
  const aniZip = await freshAniZip();
  fetchHandler = (url) => {
    if (url.includes('anilist_id=888002')) {
      return jsonResponse(200, { data: { episodes: { '1': { episode: '1', title: { en: 'Wrapped One' }, runtime: 24, image: 'https://img/w1.jpg', airdate: '2020-01-01' } } } });
    }
    return jsonResponse(500, {});
  };
  resetFetchCalls();
  resetDiskCache();
  await runTest('fetchAniZipMappings accepts the documented { data: { episodes } } wrapper', async () => {
    const eps = await aniZip.fetchAniZipMappings(888002);
    assert.strictEqual(eps.length, 1);
    assert.strictEqual(eps[0].number, 1);
    assert.strictEqual(eps[0].title, 'Wrapped One');
  });
}

{
  const aniZip = await freshAniZip();
  fetchHandler = () => {
    throw new Error('network down');
  };
  resetFetchCalls();
  resetDiskCache();
  fs.mkdirSync(METADATA_CACHE_DIR, { recursive: true });
  fs.writeFileSync(
    diskCacheFile('anizip_888003.json'),
    JSON.stringify({
      anilistId: 888003,
      fetchedAt: Date.now() - 8 * 24 * 60 * 60 * 1000, // 8 days old, beyond the 7-day TTL
      episodes: [{ number: 1, title: 'Stale Episode', thumbnailUrl: null, airDate: null, runtime: null }],
    }),
    'utf-8'
  );

  await runTest('fetchAniZipMappings falls back to stale disk cache on failure', async () => {
    const eps = await aniZip.fetchAniZipMappings(888003);
    assert.strictEqual(eps.length, 1);
    assert.strictEqual(eps[0].title, 'Stale Episode');
  });

  await runTest('fetchAniZipMappings returns [] on failure with no cache (never throws)', async () => {
    assert.deepStrictEqual(await aniZip.fetchAniZipMappings(888004), []);
    assert.deepStrictEqual(await aniZip.fetchAniZipMappings(0), []);
    assert.deepStrictEqual(await aniZip.fetchAniZipMappings(-5), []);
  });
}

  await runTest('normalizeAniZipEpisodes skips S1..S12 specials while normalizeAniZipSpecialEpisodes extracts them', async () => {
    const aniZip = await freshAniZip();
    const payload = {
      episodeCount: 2,
      episodes: {
        '1': { seasonNumber: 1, episode: '1', episodeNumber: 1, title: { en: 'Main Ep 1' }, image: 'https://img/m1.jpg', airDate: '2026-10-03' },
        '2': { seasonNumber: 1, episode: '2', episodeNumber: 2, title: { en: 'Main Ep 2' }, image: 'https://img/m2.jpg', airDate: '2026-10-10' },
        S1: { seasonNumber: 0, episode: 'S1', episodeNumber: 1, title: { en: 'Omake Short 1' }, image: 'https://img/s1.jpg', airDate: '2026-10-04' },
        S2: { seasonNumber: 0, episode: 'S2', episodeNumber: 2, title: { en: 'Omake Short 2' }, image: 'https://img/s2.jpg', airDate: '2026-10-11' },
      },
    };
    const mainEps = aniZip.normalizeAniZipEpisodes(payload);
    assert.deepStrictEqual(mainEps.map((e) => e.number), [1, 2]);
    assert.strictEqual(mainEps[0].title, 'Main Ep 1', 'S1 must never overwrite main episode 1');
    assert.strictEqual(mainEps[1].title, 'Main Ep 2', 'S2 must never overwrite main episode 2');

    const specials = aniZip.normalizeAniZipSpecialEpisodes(payload);
    assert.deepStrictEqual(specials.map((e) => e.number), [1, 2]);
    assert.strictEqual(specials[0].title, 'Omake Short 1');
    assert.strictEqual(specials[0].thumbnailUrl, 'https://img/s1.jpg');
    assert.strictEqual(specials[1].title, 'Omake Short 2');
  });

  {
    const aniZip = await freshAniZip();
    fetchHandler = (url) => {
      if (url.startsWith('https://api.ani.zip/mappings?anilist_id=218217')) {
        return jsonResponse(404, {});
      }
      if (url.startsWith('https://api.ani.zip/mappings?anilist_id=208025')) {
        return jsonResponse(200, {
          episodeCount: 2,
          episodes: {
            '1': { seasonNumber: 1, episode: '1', episodeNumber: 1, title: { en: 'Main Ep 1' }, airDate: '2026-10-03', image: 'https://img/m1.jpg' },
            '2': { seasonNumber: 1, episode: '2', episodeNumber: 2, title: { en: 'Main Ep 2' }, airDate: '2026-10-10', image: 'https://img/m2.jpg' },
            S1: { seasonNumber: 0, episode: 'S1', episodeNumber: 1, title: { en: 'Old 2020 Special' }, airDate: '2020-01-01', image: 'https://img/old.jpg' },
            S2: { seasonNumber: 0, episode: 'S2', episodeNumber: 2, title: { en: 'Omake #1' }, airDate: '2026-10-04T12:00:00Z', image: 'https://img/omake1.jpg' },
            S3: { seasonNumber: 0, episode: 'S3', episodeNumber: 3, title: { en: 'Omake #2' }, airDate: '2026-10-11T12:00:00Z', image: 'https://img/omake2.jpg' },
          },
        });
      }
      if (url.startsWith('https://graphql.anilist.co')) {
        return jsonResponse(200, {
          data: {
            Media: {
              episodes: 2,
              status: 'RELEASING',
              startDate: { year: 2026, month: 10, day: 4 },
              nextAiringEpisode: { episode: 3, airingAt: Math.floor(Date.UTC(2026, 9, 18, 12) / 1000) },
              airingSchedule: {
                nodes: [
                  { episode: 1, airingAt: Math.floor(Date.UTC(2026, 9, 4, 12) / 1000) },
                  { episode: 2, airingAt: Math.floor(Date.UTC(2026, 9, 11, 12) / 1000) },
                ],
              },
              title: { english: 'Dark Summoner Omake Shorts', romaji: 'Dark Summoner Omake', native: 'ダーク' },
              synonyms: [],
              streamingEpisodes: [],
              relations: { edges: [{ relationType: 'PARENT', node: { id: 208025, type: 'ANIME' } }] },
            },
          },
        });
      }
      return jsonResponse(404, {});
    };
    resetFetchCalls();
    resetDiskCache();

    await runTest('fetchRemoteEpisodes resolves unmapped spin-off from PARENT specials and rejects prior-era specials', async () => {
      const { episodes } = await aniZip.fetchRemoteEpisodes(218217);
      assert.deepStrictEqual(episodes.map((e) => e.number), [1, 2]);
      assert.strictEqual(episodes[0].title, 'Omake #1', 'prior-era 2020 special must be skipped and air-date aligned onto ep 1');
      assert.strictEqual(episodes[0].thumbnailUrl, 'https://img/omake1.jpg');
      assert.strictEqual(episodes[1].title, 'Omake #2');
      assert.strictEqual(episodes[1].thumbnailUrl, 'https://img/omake2.jpg');

      const priorOnly = aniZip.matchParentSpecialsForChild(
        [{ number: 1, title: 'Ancient 2020 OVA', thumbnailUrl: null, airDate: '2020-02-01', runtime: 24 }],
        { episodeCount: 2, seasonStartAt: Date.UTC(2026, 9, 4) },
      );
      assert.deepStrictEqual(priorOnly, [], 'unrelated prior-era parent specials must be rejected');
    });

    await runTest('acceptPartition preserves existing episode thumbnailUrl when a higher-score retry omits it', async () => {
      const az = await freshAniZip();
      resetDiskCache();
      let aniZipAttempt = 0;
      fetchHandler = (url) => {
        if (url.includes('anime-list-mini.json')) return jsonResponse(200, []);
        if (url.includes('anilist_id=987651')) {
          aniZipAttempt++;
          if (aniZipAttempt === 1) {
            return jsonResponse(200, {
              episodes: {
                '1': { episode: '1', title: { en: 'Ep One' }, image: 'https://img/ep1-good.jpg' },
                '2': { episode: '2', title: {}, image: null },
              },
            });
          }
          return jsonResponse(200, {
            episodes: {
              '1': { episode: '1', title: { en: 'Ep One' }, image: null },
              '2': { episode: '2', title: { en: 'Ep Two Better' }, image: 'https://img/ep2-good.jpg' },
            },
          });
        }
        if (url.startsWith('https://graphql.anilist.co')) {
          return jsonResponse(200, {
            data: {
              Media: {
                episodes: 2,
                status: 'FINISHED',
                title: { english: 'Retry Merge Show', romaji: 'Retry Merge Show', native: null },
                synonyms: [],
                streamingEpisodes: [],
                airingSchedule: { nodes: [] },
                relations: { edges: [] },
              },
            },
          });
        }
        return jsonResponse(404, {});
      };

      const res = await az.fetchRemoteEpisodes(987651);
      assert.strictEqual(res.episodes.length, 2);
      assert.strictEqual(res.episodes[0].thumbnailUrl, 'https://img/ep1-good.jpg');
      assert.strictEqual(res.episodes[1].title, 'Ep Two Better');
      assert.strictEqual(res.episodes[1].thumbnailUrl, 'https://img/ep2-good.jpg');
    });

    await runTest('fetchRemoteEpisodes returns pushed progressive snapshot instead of empty list on deadline', async () => {
      const prevDeadline = process.env.EPISODES_FAST_DEADLINE_MS;
      process.env.EPISODES_FAST_DEADLINE_MS = '250';
      try {
        const az = await freshAniZip();
        resetDiskCache();
        const updates = [];
        let resolveFinalUpdate;
        const finalUpdatePromise = new Promise((resolve) => { resolveFinalUpdate = resolve; });
        az.setRemoteEpisodesUpdateListener((id, payload) => {
          if (id === 987652) {
            updates.push(payload);
            if (payload.episodes?.[1]?.thumbnailUrl === 'https://img/ep2-kitsu.jpg') {
              resolveFinalUpdate(payload);
            }
          }
        });

        fetchHandler = async (url) => {
          if (url.includes('anime-list-mini.json')) return jsonResponse(200, []);
          if (url.includes('anilist_id=987652')) {
            return jsonResponse(200, {
              mappings: { kitsu_id: 99652 },
              episodes: {
                '1': { episode: '1', title: { en: 'Fast Ep 1' }, image: 'https://img/ep1-fast.jpg' },
                '2': { episode: '2', title: {}, image: null },
              },
            });
          }
          if (url.includes('kitsu.io/api/edge/anime/99652/episodes')) {
            await new Promise((resolve) => setTimeout(resolve, 420));
            return jsonResponse(200, {
              data: [
                { id: '1', attributes: { number: 1, titles: { en: 'Fast Ep 1' }, canonicalTitle: 'Fast Ep 1', thumbnail: { original: 'https://img/ep1-fast.jpg' } } },
                { id: '2', attributes: { number: 2, titles: { en: 'Slow Kitsu Ep 2' }, canonicalTitle: 'Slow Kitsu Ep 2', thumbnail: { original: 'https://img/ep2-kitsu.jpg' } } },
              ],
            });
          }
          if (url.includes('kitsu.io/api/edge/anime/99652')) {
            return jsonResponse(200, {
              data: { attributes: { canonicalTitle: 'Deadline Show', titles: { en: 'Deadline Show' }, episodeCount: 2 } },
            });
          }
          if (url.startsWith('https://graphql.anilist.co')) {
            return jsonResponse(200, {
              data: {
                Media: {
                  episodes: 2,
                  status: 'FINISHED',
                  title: { english: 'Deadline Show', romaji: 'Deadline Show', native: null },
                  synonyms: [],
                  streamingEpisodes: [],
                  airingSchedule: { nodes: [] },
                  relations: { edges: [] },
                },
              },
            });
          }
          return jsonResponse(404, {});
        };

        const deadlineResult = await az.fetchRemoteEpisodes(987652);
        assert.ok(deadlineResult.episodes.length >= 1, 'deadline return must preserve progressive episodes instead of wiping to []');
        assert.strictEqual(deadlineResult.episodes[0].thumbnailUrl, 'https://img/ep1-fast.jpg');

        const finalPayload = await Promise.race([
          finalUpdatePromise,
          new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for background final push')), 4000)),
        ]);
        assert.strictEqual(finalPayload.episodes[1].thumbnailUrl, 'https://img/ep2-kitsu.jpg');
      } finally {
        if (prevDeadline === undefined) delete process.env.EPISODES_FAST_DEADLINE_MS;
        else process.env.EPISODES_FAST_DEADLINE_MS = prevDeadline;
      }
    });
  }

// --- GROUP 10: userLibrary ---------------------------------------------------------
{
  const { UserLibrary } = await import('../electron/userLibrary.ts');
  const libDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-library-test-'));
  const libFile = path.join(libDir, 'user-library.json');

  await runTest('userLibrary setStatus/get + 7s debounce (no immediate write) + flush', async () => {
    const lib = new UserLibrary(libDir);
    assert.deepStrictEqual(lib.getAll(), {}, 'fresh library must start empty');

    const entry = lib.setStatus(101, 52991, 'Frieren: Beyond Journey`s End', 'watching');
    assert.strictEqual(entry.status, 'watching');
    assert.strictEqual(lib.get(101).titleSnapshot, 'Frieren: Beyond Journey`s End');
    assert.ok(!fs.existsSync(libFile), 'debounced flush must NOT write immediately');

    lib.flush();
    assert.ok(fs.existsSync(libFile), 'flush() must force the write');
    const persisted = JSON.parse(fs.readFileSync(libFile, 'utf-8'));
    assert.ok(persisted['101'], 'entries keyed by anilistId');
    assert.strictEqual(persisted['101'].status, 'watching');
    assert.strictEqual(persisted['101'].idMal, 52991);
  });

  await runTest('userLibrary setScore/setProgress + unknown-id no-ops', async () => {
    const lib = new UserLibrary(libDir);
    assert.strictEqual(lib.setScore(101, 9).score, 9);
    assert.strictEqual(lib.setProgress(101, 5).progress, 5);
    assert.strictEqual(lib.get(101).score, 9);
    assert.strictEqual(lib.get(101).progress, 5);

    // score: null clears the score; progress clamps negatives to 0
    assert.strictEqual(lib.setScore(101, null).score, null);
    assert.strictEqual(lib.setProgress(101, -3).progress, 0);

    // Unknown ids: no entry is fabricated
    assert.strictEqual(lib.setScore(555, 7), null);
    assert.strictEqual(lib.setProgress(555, 2), null);
    assert.strictEqual(lib.get(555), null);
    lib.flush();
  });

  await runTest('userLibrary reload round-trip + status change preserves score/progress', async () => {
    const reloaded = new UserLibrary(libDir);
    const all = reloaded.getAll();
    assert.strictEqual(Object.keys(all).length, 1);
    assert.strictEqual(all[101].anilistId, 101);
    assert.strictEqual(all[101].status, 'watching');
    assert.strictEqual(all[101].idMal, 52991);

    reloaded.setStatus(101, null, '', 'completed');
    const updated = reloaded.get(101);
    assert.strictEqual(updated.status, 'completed');
    assert.strictEqual(updated.idMal, 52991, 'null idMal param must keep stored value');
    assert.strictEqual(updated.titleSnapshot, 'Frieren: Beyond Journey`s End', 'empty snapshot param must keep stored value');
    reloaded.flush();
  });

  await runTest('userLibrary remove + invalid status throws', async () => {
    const lib = new UserLibrary(libDir);
    assert.strictEqual(lib.remove(101), true);
    assert.strictEqual(lib.get(101), null);
    assert.strictEqual(lib.remove(101), false, 'removing twice must report false');
    lib.flush();

    const reloaded = new UserLibrary(libDir);
    assert.deepStrictEqual(reloaded.getAll(), {}, 'removal must persist across instances');

    assert.throws(() => lib.setStatus(102, null, 'X', 'bing-watching'), /Invalid user list status/);
    assert.strictEqual(lib.get(102), null);
  });
  await runTest('normalizeMedia populates coverColor while preserving extraLarge posterUrl', async () => {
    const withCover = catalog1.normalizeMedia(
      rawMedia(995, {
        coverImage: {
          extraLarge: 'https://img/995-xl.jpg',
          large: 'https://img/995-lg.jpg',
          color: '#e4a15d',
        },
      })
    );
    assert.strictEqual(withCover.posterUrl, 'https://img/995-xl.jpg');
    assert.strictEqual(withCover.coverColor, '#e4a15d');

    const badColor = catalog1.normalizeMedia(
      rawMedia(994, {
        coverImage: { extraLarge: null, large: 'https://img/994-lg.jpg', color: 'not-hex' },
      })
    );
    assert.strictEqual(badColor.posterUrl, 'https://img/994-lg.jpg');
    assert.strictEqual(badColor.coverColor, null);
  });

  await runTest('AniList priority queue runs high-priority queries ahead of queued low-priority queries', async () => {
    const { runAniListQuery } = await import('../electron/anilist.ts');
    const order = [];
    fetchHandler = async (_url, init) => {
      const body = JSON.parse(init.body || '{}');
      order.push(body.variables?.tag);
      return jsonResponse(200, { data: { ok: body.variables?.tag } });
    };
    resetFetchCalls();

    const pLow1 = runAniListQuery('query ($tag: String) { Ping(tag: $tag) }', { tag: 'low-1' }, { priority: 'low' });
    const pLow2 = runAniListQuery('query ($tag: String) { Ping(tag: $tag) }', { tag: 'low-2' }, { priority: 'low' });
    const pHigh = runAniListQuery('query ($tag: String) { Ping(tag: $tag) }', { tag: 'high-1' }, { priority: 'high' });
    const pNormal = runAniListQuery('query ($tag: String) { Ping(tag: $tag) }', { tag: 'normal-1' }, { priority: 'normal' });

    await Promise.all([pLow1, pLow2, pHigh, pNormal]);
    // low-1 starts draining synchronously when queued first; after it finishes, high-1 -> normal-1 -> low-2
    assert.deepStrictEqual(order, ['low-1', 'high-1', 'normal-1', 'low-2']);
    const calls = anilistCalls();
    for (let i = 1; i < calls.length; i++) {
      assert.ok(calls[i].at - calls[i - 1].at >= 135, `spacing violated between calls ${i - 1} and ${i}`);
    }
    fetchHandler = anilistHandler;
  });

  await runTest('queryFranchise and queryFranchiseMedia run ahead of queued low-priority queries', async () => {
    const { runAniListQuery, queryFranchise, queryFranchiseMedia } = await import('../electron/anilist.ts');
    const order = [];
    fetchHandler = async (url, init) => {
      const body = JSON.parse(init.body || '{}');
      const query = body.query || '';
      const vars = body.variables || {};
      if (vars.tag === 'barrier') {
        return jsonResponse(200, { data: { ok: 'barrier' } });
      }
      if (vars.tag) {
        order.push(vars.tag);
        return jsonResponse(200, { data: { ok: vars.tag } });
      }
      if (query.includes('id_in: $ids') && Array.isArray(vars.ids) && vars.ids.includes(14001)) {
        order.push('franchise-media');
        return jsonResponse(200, { data: { Page: { media: [] } } });
      }
      if (vars.id === 14001) {
        order.push(`franchise-node-${vars.id}`);
        return jsonResponse(200, { data: { Media: { id: vars.id, type: 'ANIME', format: 'TV', isAdult: false, relations: { edges: [] } } } });
      }
      return anilistHandler(url, init);
    };
    resetFetchCalls();

    // Drain any queued background SWR work so the priority queue starts idle.
    await runAniListQuery('query ($tag: String) { Ping(tag: $tag) }', { tag: 'barrier' }, { priority: 'low' });

    const pLowStart = runAniListQuery('query ($tag: String) { Ping(tag: $tag) }', { tag: 'low-head' }, { priority: 'low' });
    const pLowQueued = runAniListQuery('query ($tag: String) { Ping(tag: $tag) }', { tag: 'low-tail' }, { priority: 'low' });
    const pNode = queryFranchise(14001);
    const pMedia = queryFranchiseMedia([14001]);

    await Promise.all([pLowStart, pLowQueued, pNode, pMedia]);
    assert.deepStrictEqual(order, ['low-head', 'franchise-node-14001', 'franchise-media', 'low-tail']);
    fetchHandler = anilistHandler;
  });

  await runTest('getCatalogDetails supports low priority ordering and isCatalogDetailsCached reflects memory/disk cache', async () => {
    const catalog = await freshCatalog();
    resetDiskCache();
    resetFetchCalls();
    const { runAniListQuery } = await import('../electron/anilist.ts');

    const order = [];
    fetchHandler = async (url, init) => {
      const body = JSON.parse(init.body || '{}');
      const query = body.query || '';
      const vars = body.variables || {};
      if (vars.tag === 'barrier') {
        return jsonResponse(200, { data: { ok: 'barrier' } });
      }
      if (vars.tag) {
        order.push(vars.tag);
        return jsonResponse(200, { data: { ok: vars.tag } });
      }
      if (query.includes('allStudios') && vars.id === 14555) {
        order.push('details-low-14555');
        return jsonResponse(200, {
          data: {
            Media: rawMedia(14555, {
              status: 'FINISHED',
              trailer: null,
              allStudios: { nodes: [] },
              characters: { edges: [] },
            }),
          },
        });
      }
      return anilistHandler(url, init);
    };

    assert.strictEqual(catalog.isCatalogDetailsCached(14555), false);
    await runAniListQuery('query ($tag: String) { Ping(tag: $tag) }', { tag: 'barrier' }, { priority: 'low' });

    const pHead = runAniListQuery('query ($tag: String) { Ping(tag: $tag) }', { tag: 'high-head' }, { priority: 'high' });
    const pDetailsLow = catalog.getCatalogDetails(14555, { priority: 'low' });
    const pHighQueued = runAniListQuery('query ($tag: String) { Ping(tag: $tag) }', { tag: 'high-queued' }, { priority: 'high' });

    await Promise.all([pHead, pDetailsLow, pHighQueued]);
    assert.deepStrictEqual(order, ['high-head', 'high-queued', 'details-low-14555']);
    assert.strictEqual(catalog.isCatalogDetailsCached(14555), true);

    const reloaded = await freshCatalog();
    assert.strictEqual(reloaded.isCatalogDetailsCached(14555), true);
    fetchHandler = anilistHandler;
  });

  await runTest('rankRecentlyFinishedMedia filters ongoing, shorts, unrated/chibi/obscure filler, preserves full-length TV with Chibi tag, and orders by finish week + quality', async () => {
    const nowMs = Date.UTC(2026, 11, 3, 12, 0, 0); // Dec 3, 2026
    const daysAgoDate = (d) => {
      const dt = new Date(nowMs - d * 86_400_000);
      return { year: dt.getUTCFullYear(), month: dt.getUTCMonth() + 1, day: dt.getUTCDate() };
    };
    const entries = [
      // Ongoing RELEASING -> excluded
      rawMedia(2100, { status: 'RELEASING', format: 'TV', duration: 24, popularity: 80000, averageScore: 85, endDate: daysAgoDate(1) }),
      // MUSIC -> excluded
      rawMedia(2101, { status: 'FINISHED', format: 'MUSIC', duration: 4, popularity: 50000, averageScore: 80, endDate: daysAgoDate(1) }),
      // Micro-short (2m ONA) -> excluded
      rawMedia(2102, { status: 'FINISHED', format: 'ONA', duration: 2, popularity: 1500, averageScore: 70, endDate: daysAgoDate(2) }),
      // Obscure OVA -> excluded
      rawMedia(2103, { status: 'FINISHED', format: 'OVA', duration: 24, popularity: 2000, averageScore: 68, endDate: daysAgoDate(2) }),
      // Unrated/0-score -> excluded (popularity < 20000)
      rawMedia(2104, { status: 'FINISHED', format: 'TV', duration: 24, popularity: 4000, averageScore: null, endDate: daysAgoDate(2) }),
      // Obscure Movie -> excluded (popularity < 10000)
      rawMedia(2105, { status: 'FINISHED', format: 'MOVIE', duration: 95, popularity: 4000, averageScore: 72, endDate: daysAgoDate(2) }),
      // Chibi short (12m ONA) -> excluded
      rawMedia(2106, { status: 'FINISHED', format: 'ONA', duration: 12, popularity: 8000, averageScore: 70, tags: [{ name: 'Chibi', rank: 80 }], endDate: daysAgoDate(2) }),
      // Non-JP donghua -> excluded
      rawMedia(2107, { status: 'FINISHED', countryOfOrigin: 'CN', format: 'ONA', duration: 24, popularity: 35000, averageScore: 80, endDate: daysAgoDate(2) }),
      // Adult -> excluded
      rawMedia(2108, { status: 'FINISHED', isAdult: true, format: 'TV', duration: 24, popularity: 35000, averageScore: 75, endDate: daysAgoDate(2) }),
      // Full-length 24m TV with Chibi tag finished 3d ago (week 0) -> kept
      rawMedia(2109, { status: 'FINISHED', format: 'TV', duration: 24, popularity: 13000, averageScore: 68, trending: 10, tags: [{ name: 'Chibi', rank: 79 }], endDate: daysAgoDate(3) }),
      // Major TV hit finished 4d ago (week 0) -> #1 in week 0 (+ duplicate to test dedup)
      rawMedia(2110, { status: 'FINISHED', format: 'TV', duration: 24, popularity: 60000, averageScore: 83, trending: 40, endDate: daysAgoDate(4) }),
      rawMedia(2110, { status: 'FINISHED', format: 'TV', duration: 24, popularity: 60000, averageScore: 83, trending: 40, endDate: daysAgoDate(4) }),
      // Major MOVIE finished 5d ago (week 0) -> #2 in week 0
      rawMedia(2111, { status: 'FINISHED', format: 'MOVIE', duration: 110, popularity: 45000, averageScore: 79, trending: 15, endDate: daysAgoDate(5) }),
      // Week 1 hit finished 10d ago -> comes after week 0 even with higher popularity
      rawMedia(2112, { status: 'FINISHED', format: 'TV', duration: 24, popularity: 120000, averageScore: 89, trending: 50, endDate: daysAgoDate(10) }),
      // Obscure/low-rated TV filler finished 1d ago -> pushed below mainstream weeks
      rawMedia(2113, { status: 'FINISHED', format: 'TV', duration: 24, popularity: 3500, averageScore: 52, trending: 0, endDate: daysAgoDate(1) }),
    ];

    const ranked = catalog1.rankRecentlyFinishedMedia(entries, nowMs);
    assert.deepStrictEqual(ranked.map((item) => item.anilistId), [2110, 2111, 2109, 2112, 2113]);
    assert.strictEqual(ranked.every((item) => item.status === 'FINISHED'), true);
  });

  await runTest('getJustAired fetches END_DATE_DESC FINISHED titles, caches them, and getDiscoverCatalog(mode=justAired) filters without extra calls', async () => {
    const catalog = await freshCatalog();
    resetDiskCache();
    resetFetchCalls();

    const today = new Date();
    const daysAgoDate = (d) => {
      const dt = new Date(today.getTime() - d * 86_400_000);
      return { year: dt.getUTCFullYear(), month: dt.getUTCMonth() + 1, day: dt.getUTCDate() };
    };
    fetchHandler = (_url, init) => {
      const body = JSON.parse(init.body || '{}');
      const query = body.query || '';
      if (query.includes('END_DATE_DESC') && query.includes('status: FINISHED')) {
        return jsonResponse(200, {
          data: {
            Page: {
              media: [
                rawMedia(2201, { status: 'FINISHED', genres: ['Action', 'Fantasy'], popularity: 55000, averageScore: 81, trending: 30, endDate: daysAgoDate(3) }),
                rawMedia(2202, { status: 'FINISHED', genres: ['Comedy'], popularity: 42000, averageScore: 76, trending: 12, endDate: daysAgoDate(5) }),
                rawMedia(2203, { status: 'FINISHED', format: 'OVA', duration: 4, popularity: 200, averageScore: null, endDate: daysAgoDate(1) }),
              ],
            },
            p1: { media: [] },
            p2: { media: [] },
          },
        });
      }
      return anilistHandler(_url, init);
    };

    const homeFinished = await catalog.getJustAired();
    assert.deepStrictEqual(homeFinished.map((item) => item.anilistId), [2201, 2202]);
    assert.strictEqual(anilistCalls().length, 1);

    // Second call uses TTL cache (0 network calls)
    const cachedHome = await catalog.getJustAired();
    assert.deepStrictEqual(cachedHome.map((item) => item.anilistId), [2201, 2202]);
    assert.strictEqual(anilistCalls().length, 1);

    // Discover filters the cached recently finished pool by genre without extra AniList calls
    const fantasyPage = await catalog.getDiscoverCatalog({ mode: 'justAired', sort: 'RECENTLY_AIRED', genre: 'Fantasy', page: 1 });
    assert.deepStrictEqual(fantasyPage.items.map((item) => item.anilistId), [2201]);
    assert.strictEqual(fantasyPage.hasNextPage, false);
    assert.strictEqual(anilistCalls().length, 1);

    fetchHandler = anilistHandler;
  });
}

// --- GROUP 11: network hygiene -------------------------------------------------------
await runTest('all network calls stayed on the mocked hosts', async () => {
  const foreign = fetchCalls.filter(
    (c) => !c.url.startsWith('https://graphql.anilist.co') && !c.url.startsWith('https://api.ani.zip')
  );
  assert.strictEqual(foreign.length, 0, `unexpected hosts contacted: ${foreign.map((c) => c.url).join(', ')}`);
});

// ---------------------------------------------------------------------------
console.log('\n----------------------------------------------------------------');
console.log(`Results: ${passedTests} passed, ${failedTests} failed`);
console.log(`Test metadata cache dir: ${METADATA_CACHE_DIR}`);
console.log('----------------------------------------------------------------');
if (failedTests > 0) {
  process.exitCode = 1;
} else {
  console.log('All catalog backend tests passed.');
}
