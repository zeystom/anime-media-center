import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MOCK_USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'kaiko-new-features-'));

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
    if (specifier === 'electron') {
      return { url: 'electron:mock', shortCircuit: true };
    }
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
    if (url === 'electron:mock') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          const userDataPath = ${JSON.stringify(MOCK_USER_DATA)};
          export const app = {
            getPath: () => userDataPath,
            isPackaged: false,
            getVersion: () => '0.0.0-test',
          };
          export class BrowserWindow {}
          export class Notification { static isSupported() { return true; } }
          export const ipcMain = { handle() {}, on() {} };
          export default { app, BrowserWindow, Notification, ipcMain };
        `,
      };
    }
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
  computeTaskbarProgress,
  TaskbarProgressController,
  isWindowBackgrounded,
  createDesktopNotifier,
} = await import('../electron/taskbarAndNotifications.ts');
const { normalizeMedia, getAnimeTrailer } = await import('../electron/catalog.ts');
const { LocalStreamServer } = await import('../electron/server.ts');
const { classifyRelease } = await import('../src/lib/releaseParser/releaseClassification.ts');
const {
  stripHtmlDescription,
  formatSeasonLabel,
  formatMediaKind,
  computeHoverCardPosition,
  computeAbsoluteHoverCardPosition,
  normalizeWheelDelta,
} = await import('../src/utils/hoverCard.ts');
const {
  resolveMediaBadge,
  resolveFolderMediaBadge,
  resolveEpisodeSubtitleBadge,
} = await import('../src/utils/mediaBadges.ts');

let passCount = 0;
let failCount = 0;

async function runCase(name, fn) {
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

function makeJob(overrides = {}) {
  return {
    infoHash: 'a'.repeat(40),
    name: 'Test Anime',
    title: 'Test Anime',
    anilistId: 1001,
    targetFolder: path.join(MOCK_USER_DATA, 'Test Anime'),
    magnetUri: 'magnet:?xt=urn:btih:' + 'a'.repeat(40),
    status: 'downloading',
    progress: 0,
    downloadedBytes: 0,
    totalBytes: 1000,
    downloadSpeed: 0,
    uploadSpeed: 0,
    peers: 1,
    episode: 1,
    addedAt: Date.now(),
    ...overrides,
  };
}

const originalFetch = globalThis.fetch;

try {
  await runCase('computeTaskbarProgress handles idle, indeterminate connecting, active downloading, paused, Whisper, combined, and error states', () => {
    assert.deepStrictEqual(computeTaskbarProgress({ jobs: [], whisper: null }), {
      progress: -1,
      mode: 'none',
    });

    assert.deepStrictEqual(
      computeTaskbarProgress({
        jobs: [makeJob({ status: 'connecting', progress: 0, totalBytes: 0, downloadedBytes: 0 })],
        whisper: null,
      }),
      { progress: 0.5, mode: 'indeterminate' },
    );

    const active = computeTaskbarProgress({
      jobs: [makeJob({ status: 'downloading', progress: 40, totalBytes: 1000, downloadedBytes: 400 })],
      whisper: null,
    });
    assert.strictEqual(active.mode, 'normal');
    assert.ok(Math.abs(active.progress - 0.4) < 0.001, `expected ~0.4, got ${active.progress}`);

    const paused = computeTaskbarProgress({
      jobs: [makeJob({ status: 'paused', progress: 65, totalBytes: 1000, downloadedBytes: 650 })],
      whisper: null,
    });
    assert.strictEqual(paused.mode, 'paused');
    assert.ok(Math.abs(paused.progress - 0.65) < 0.001, `expected ~0.65, got ${paused.progress}`);

    const whisperStarting = computeTaskbarProgress({
      jobs: [],
      whisper: {
        isRunning: true,
        currentProgress: 0,
        queue: [{ status: 'processing' }, { status: 'pending' }],
      },
    });
    assert.deepStrictEqual(whisperStarting, { progress: 0.5, mode: 'indeterminate' });

    const whisperOnly = computeTaskbarProgress({
      jobs: [],
      whisper: {
        isRunning: true,
        currentProgress: 50,
        queue: [{ status: 'completed' }, { status: 'processing' }],
      },
    });
    assert.strictEqual(whisperOnly.mode, 'normal');
    assert.ok(Math.abs(whisperOnly.progress - 0.75) < 0.001, `expected ~0.75, got ${whisperOnly.progress}`);

    const combined = computeTaskbarProgress({
      jobs: [makeJob({ status: 'downloading', progress: 60, totalBytes: 1000, downloadedBytes: 600 })],
      whisper: {
        isRunning: true,
        currentProgress: 40,
        queue: [{ status: 'processing' }, { status: 'pending' }],
      },
    });
    assert.strictEqual(combined.mode, 'normal');
    assert.ok(Math.abs(combined.progress - 0.4) < 0.001, `expected combined progress 0.4, got ${combined.progress}`);

    const erroredOrCompleted = computeTaskbarProgress({
      jobs: [
        makeJob({ status: 'error', progress: 20, totalBytes: 1000, downloadedBytes: 200 }),
        makeJob({ infoHash: 'b'.repeat(40), status: 'completed', progress: 100, totalBytes: 1000, downloadedBytes: 1000 }),
      ],
      whisper: null,
    });
    assert.deepStrictEqual(erroredOrCompleted, { progress: -1, mode: 'none' });
  });

  await runCase('TaskbarProgressController deduplicates small deltas and supports reapply and clear', () => {
    const calls = [];
    const fakeWin = {
      isDestroyed: () => false,
      setProgressBar(value, options) {
        calls.push({ value, mode: options?.mode });
      },
    };
    const ctrl = new TaskbarProgressController(() => fakeWin);
    ctrl.updateTorrents([makeJob({ status: 'downloading', progress: 50, totalBytes: 1000, downloadedBytes: 500 })]);
    assert.strictEqual(calls.length, 1);
    assert.ok(Math.abs(calls[0].value - 0.5) < 0.001);
    assert.strictEqual(calls[0].mode, 'normal');

    // Delta < 0.005 should be deduplicated
    ctrl.updateTorrents([makeJob({ status: 'downloading', progress: 50.2, totalBytes: 1000, downloadedBytes: 502 })]);
    assert.strictEqual(calls.length, 1, 'delta below threshold does not re-emit setProgressBar');

    ctrl.reapply();
    assert.strictEqual(calls.length, 2, 'reapply forces setProgressBar call');

    ctrl.updateTorrents([makeJob({ status: 'downloading', progress: 55, totalBytes: 1000, downloadedBytes: 550 })]);
    assert.strictEqual(calls.length, 3);
    assert.ok(Math.abs(calls[2].value - 0.55) < 0.001);

    ctrl.clear();
    assert.deepStrictEqual(calls.at(-1), { value: -1, mode: 'none' });
  });

  await runCase('isWindowBackgrounded and createDesktopNotifier respect focus, settings toggle, and click restore navigation', () => {
    const baseWin = {
      isDestroyed: () => false,
      isMinimized: () => false,
      isVisible: () => true,
      isFocused: () => true,
      restored: false,
      shown: false,
      focused: false,
      restore() { this.restored = true; },
      show() { this.shown = true; },
      focus() { this.focused = true; },
    };
    assert.strictEqual(isWindowBackgrounded(baseWin), false);
    assert.strictEqual(isWindowBackgrounded({ ...baseWin, isFocused: () => false }), true);
    assert.strictEqual(isWindowBackgrounded({ ...baseWin, isMinimized: () => true }), true);
    assert.strictEqual(isWindowBackgrounded({ ...baseWin, isVisible: () => false }), true);

    const createdNotifications = [];
    class FakeNotification {
      static isSupported() { return true; }
      constructor(opts) {
        this.opts = opts;
        this.handlers = {};
        this.showCalled = false;
        createdNotifications.push(this);
      }
      on(event, fn) {
        this.handlers[event] = fn;
      }
      show() {
        this.showCalled = true;
      }
    }

    let currentWin = { ...baseWin };
    let settings = { desktopNotifications: true };
    const clickPayloads = [];

    const notifier = createDesktopNotifier({
      getWindow: () => currentWin,
      getSettings: () => settings,
      NotificationCtor: FakeNotification,
      getIconPath: () => path.join(ROOT_DIR, 'build', 'icon.png'),
      onClicked: (payload) => clickPayloads.push(payload),
    });

    // Focused window should suppress toast notifications
    notifier.notifyTorrentComplete(makeJob({ title: 'Fool Night', status: 'completed' }));
    notifier.notifyWhisperComplete({ completedCount: 2, failedCount: 0, folderPath: 'D:/Anime/Fool Night', folderName: 'Fool Night' });
    assert.strictEqual(createdNotifications.length, 0, 'focused window suppresses OS notifications');

    // Minimized window emits torrent notification and click restores + focuses + emits payload
    currentWin = { ...baseWin, isMinimized: () => true, isFocused: () => false };
    notifier.notifyTorrentComplete(makeJob({ title: 'Fool Night', status: 'completed', targetFolder: 'D:/Anime/Fool Night', anilistId: 171111 }));
    assert.strictEqual(createdNotifications.length, 1);
    assert.strictEqual(createdNotifications[0].showCalled, true);
    assert.ok(createdNotifications[0].opts.icon);

    createdNotifications[0].handlers.click();
    assert.strictEqual(currentWin.restored, true);
    assert.strictEqual(currentWin.shown, true);
    assert.strictEqual(currentWin.focused, true);
    assert.deepStrictEqual(clickPayloads.at(-1), {
      kind: 'torrent-complete',
      title: 'Fool Night',
      folderPath: 'D:/Anime/Fool Night',
      anilistId: 171111,
    });

    // Unfocused window emits Whisper notification with click navigation
    currentWin = { ...baseWin, isFocused: () => false };
    notifier.notifyWhisperComplete({ completedCount: 3, failedCount: 1, folderPath: 'D:/Anime/Fool Night', folderName: 'Fool Night' });
    assert.strictEqual(createdNotifications.length, 2);
    createdNotifications[1].handlers.click();
    assert.deepStrictEqual(clickPayloads.at(-1), {
      kind: 'whisper-complete',
      title: 'Fool Night',
      folderPath: 'D:/Anime/Fool Night',
      anilistId: null,
    });

    // Setting toggle false disables notifications even when minimized
    settings = { desktopNotifications: false };
    currentWin = { ...baseWin, isMinimized: () => true, isFocused: () => false };
    notifier.notifyTorrentComplete(makeJob({ title: 'Fool Night' }));
    assert.strictEqual(createdNotifications.length, 2, 'desktopNotifications: false suppresses notifications');
  });

  await runCase('LocalStreamServer serves safe /trailer embed HTML and rejects invalid video IDs', async () => {
    const server = new LocalStreamServer();
    const port = await server.start();
    try {
      const okRes = await originalFetch(`http://127.0.0.1:${port}/trailer?id=dQw4w9WgXcQ&site=youtube`);
      assert.strictEqual(okRes.status, 200);
      assert.ok((okRes.headers.get('content-type') || '').includes('text/html'));
      assert.strictEqual(okRes.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
      const html = await okRes.text();
      assert.ok(html.includes('https://www.youtube.com/embed/dQw4w9WgXcQ'), 'embed iframe targets sanitized YouTube embed URL');

      const badRes = await originalFetch(`http://127.0.0.1:${port}/trailer?id=bad!id<script>&site=youtube`);
      assert.strictEqual(badRes.status, 400);
    } finally {
      await server.stop();
    }
  });

  await runCase('normalizeMedia extracts trailer and dubLanguages, and getAnimeTrailer falls back via Jikan and Kitsu', async () => {
    const withChars = normalizeMedia({
      id: 101,
      idMal: 202,
      countryOfOrigin: 'JP',
      title: { romaji: 'Fool Night', english: 'Fool Night' },
      trailer: { id: 'abc123XYZ_-', site: 'youtube', thumbnail: 'https://img.example/thumb.jpg' },
      characters: {
        edges: [
          { role: 'MAIN', voiceActors: [{ languageV2: 'Japanese' }, { languageV2: 'English' }, { languageV2: 'German' }] },
        ],
      },
    });
    assert.deepStrictEqual(withChars.trailer, {
      id: 'abc123XYZ_-',
      site: 'youtube',
      thumbnail: 'https://img.example/thumb.jpg',
    });
    assert.ok(Array.isArray(withChars.dubLanguages));
    assert.strictEqual(withChars.dubLanguages.includes('en'), true);
    assert.strictEqual(withChars.dubLanguages.includes('de'), true);
    assert.strictEqual(withChars.dubLanguages.includes('ja'), false, 'original Japanese VA excluded from dubLanguages for JP origin');

    const withoutChars = normalizeMedia({
      id: 102,
      title: { romaji: 'List Only Show' },
      trailer: null,
    });
    assert.strictEqual(withoutChars.dubLanguages, null);
    assert.strictEqual(withoutChars.trailer, null);

    // Mock AniList -> null, Jikan -> youtube trailer
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes('graphql.anilist.co')) {
        return new Response(JSON.stringify({ data: { Media: { trailer: null } } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (target.includes('api.jikan.moe/v4/anime/555001')) {
        return new Response(
          JSON.stringify({
            data: {
              trailer: {
                youtube_id: 'jikanVid111',
                images: { maximum_image_url: 'https://img.example/jikan.jpg' },
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (target.includes('kitsu.io/api/edge/anime')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                attributes: {
                  youtubeVideoId: 'kitsuVid222',
                  canonicalTitle: 'Kitsu Only Show',
                  posterImage: { large: 'https://img.example/kitsu.jpg' },
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    };

    const jikanTrailer = await getAnimeTrailer({ anilistId: 999001, idMal: 555001, title: 'Jikan Fallback Show' });
    assert.strictEqual(jikanTrailer?.site, 'youtube');
    assert.strictEqual(jikanTrailer?.id, 'jikanVid111');

    const kitsuTrailer = await getAnimeTrailer({ anilistId: 999002, idMal: null, title: 'Kitsu Only Show' });
    assert.strictEqual(kitsuTrailer?.site, 'youtube');
    assert.strictEqual(kitsuTrailer?.id, 'kitsuVid222');
  });

  await runCase('classifyRelease accurately separates Dual/Dub releases from Japanese Sub-only releases', () => {
    const dual = classifyRelease('[Judas] Fool Night (Dual Audio) [1080p][HEVC x265 10bit]');
    assert.strictEqual(dual.isDualAudio, true);
    assert.strictEqual(dual.audioLanguageCodes.includes('en'), true);

    const engDub = classifyRelease('[Anime Time] Cowboy Bebop [1080p][English Dub]');
    assert.strictEqual(engDub.audioLanguageCodes.includes('en'), true);

    const subOnly = classifyRelease('[SubsPlease] Fool Night - 01 (1080p) [ABC12345].mkv');
    assert.strictEqual(subOnly.isDualAudio, false);
    assert.strictEqual(subOnly.audioLanguageCodes.includes('en'), false);
  });

  await runCase('hoverCard helpers sanitize HTML descriptions, format metadata labels, and clamp preview coordinates', () => {
    assert.strictEqual(
      stripHtmlDescription('On the surface, Satoko has it all.<br><br><i>Only</i> a &quot;short&quot; time&#039;s left &amp; waiting.'),
      'On the surface, Satoko has it all. Only a "short" time\'s left & waiting.',
    );
    assert.strictEqual(stripHtmlDescription(null), '');

    assert.strictEqual(formatSeasonLabel('FALL', 2026), 'Fall 2026');
    assert.strictEqual(formatSeasonLabel(null, 2026), '2026');
    assert.strictEqual(formatSeasonLabel('WINTER', null), 'Winter');
    assert.strictEqual(formatSeasonLabel(null, null), null);

    assert.strictEqual(formatMediaKind('TV'), 'TV Series');
    assert.strictEqual(formatMediaKind('TV_SHORT'), 'TV Short');
    assert.strictEqual(formatMediaKind('MOVIE'), 'Movie');
    assert.strictEqual(formatMediaKind('OVA'), 'OVA');
    assert.strictEqual(formatMediaKind(null), null);

    const card = { width: 348, height: 396 };
    const viewport = { width: 1280, height: 800 };

    // Centered normally above the anchor card
    const mid = computeHoverCardPosition({ left: 500, top: 260, width: 192, height: 288 }, viewport, card, 76);
    assert.strictEqual(mid.left, 422);
    assert.strictEqual(mid.top, 192);

    // Clamped near top-left edge respecting 12px margin and 76px navbar topInset
    const topLeft = computeHoverCardPosition({ left: 10, top: 40, width: 180, height: 270 }, viewport, card, 76);
    assert.strictEqual(topLeft.left, 12);
    assert.strictEqual(topLeft.top, 76);

    // Clamped near bottom-right edge respecting 12px margin
    const bottomRight = computeHoverCardPosition({ left: 1120, top: 620, width: 192, height: 288 }, viewport, card, 76);
    assert.strictEqual(bottomRight.left, viewport.width - card.width - 12);
    assert.strictEqual(bottomRight.top, viewport.height - card.height - 12);

    // Wheel delta normalization across pixel, line, and page modes
    assert.strictEqual(normalizeWheelDelta(100, 0, 600), 100);
    assert.strictEqual(normalizeWheelDelta(3, 1, 600), 96);
    assert.strictEqual(normalizeWheelDelta(-1, 2, 600), -600);
    assert.strictEqual(normalizeWheelDelta(0, 1, 600), 0);

    // Container-relative absolute placement respects scrollTop, scrollbar clientWidth, and scrollHeight
    const absMid = computeAbsoluteHoverCardPosition(
      { left: 500, top: 260, width: 192, height: 288 },
      { left: 0, top: 0 },
      { left: 0, top: 600 },
      { clientWidth: 1265, clientHeight: 800, scrollHeight: 2400 },
      viewport,
      card,
      76,
    );
    assert.strictEqual(absMid.left, 422);
    assert.strictEqual(absMid.top, 792);

    const absEdge = computeAbsoluteHoverCardPosition(
      { left: 1120, top: 650, width: 192, height: 288 },
      { left: 0, top: 0 },
      { left: 0, top: 1800 },
      { clientWidth: 1265, clientHeight: 800, scrollHeight: 2400 },
      viewport,
      card,
      76,
    );
    assert.strictEqual(absEdge.left, 1265 - card.width - 12);
    assert.strictEqual(absEdge.top, 2400 - card.height - 8);
  });

  await runCase('mediaBadges consolidates overlapping dub/sub flags cleanly without duplicate labels across all 32 permutations', async () => {
    const allowedLabels = new Set(['Dub + AI Sub', 'Dub + CC', 'Dub + Sub', 'Dub', 'AI Sub', 'CC', 'Sub']);
    const allowedShortLabels = new Set(['DUB + AI SUB', 'DUB + CC', 'DUB + SUB', 'DUB', 'AI SUB', 'CC', 'SUB']);

    for (let mask = 0; mask < 32; mask += 1) {
      const flags = {
        hasDubAudio: Boolean(mask & 16),
        hasWhisperSrt: Boolean(mask & 8),
        hasEmbeddedDubtitles: Boolean(mask & 4),
        hasExternalSrt: Boolean(mask & 2),
        hasEmbeddedSubtitles: Boolean(mask & 1),
      };
      const badge = resolveMediaBadge(flags);
      const anySub = flags.hasWhisperSrt || flags.hasEmbeddedDubtitles || flags.hasExternalSrt || flags.hasEmbeddedSubtitles;

      if (!flags.hasDubAudio && !anySub) {
        assert.strictEqual(badge, null);
        continue;
      }

      assert.ok(badge, `Expected non-null badge for mask ${mask}`);
      assert.ok(allowedLabels.has(badge.label), `Unexpected label: ${badge.label}`);
      assert.ok(allowedShortLabels.has(badge.shortLabel), `Unexpected shortLabel: ${badge.shortLabel}`);
      assert.ok(!badge.label.includes('Dub Sub') && !badge.label.includes('Ext Sub'));
      if (flags.hasWhisperSrt) assert.ok(badge.tooltip.includes('Whisper AI (.whisper.srt)'));
      if (flags.hasEmbeddedDubtitles) assert.ok(badge.tooltip.includes('dub-synced CC/SDH'));
      if (flags.hasExternalSrt) assert.ok(badge.tooltip.includes('external .srt'));
      if (flags.hasEmbeddedSubtitles) assert.ok(badge.tooltip.includes('embedded'));
    }

    // Fool Night regression check: hasDubAudio + dubtitles + embedded subtitles -> single "Dub + CC" / "DUB + CC"
    const foolNightBadge = resolveFolderMediaBadge({
      hasDubAudio: true,
      hasEmbeddedDubtitles: true,
      hasEmbeddedSubtitles: true,
      hasDubtitlesCount: 12,
      hasSubtitlesCount: 12,
      hasExtSubCount: 0,
      hasWhisperCount: 0,
    });
    assert.strictEqual(foolNightBadge?.label, 'Dub + CC');
    assert.strictEqual(foolNightBadge?.shortLabel, 'DUB + CC');
    assert.strictEqual(foolNightBadge?.tone, 'cc');
    assert.strictEqual(foolNightBadge?.hasCcSub, true);
    assert.ok(foolNightBadge?.tooltip.includes('dub-synced CC/SDH'));
    assert.ok(foolNightBadge?.tooltip.includes('embedded'));

    // K-ON! Season 2 contrast check: hasDubAudio + regular JP subs only (no dubtitles) -> "Dub + Sub" / "DUB + SUB"
    const kOnBadge = resolveFolderMediaBadge({
      hasDubAudio: true,
      hasEmbeddedDubtitles: false,
      hasEmbeddedSubtitles: true,
      hasDubtitlesCount: 0,
      hasSubtitlesCount: 26,
      hasExtSubCount: 0,
      hasWhisperCount: 0,
    });
    assert.strictEqual(kOnBadge?.label, 'Dub + Sub');
    assert.strictEqual(kOnBadge?.shortLabel, 'DUB + SUB');
    assert.strictEqual(kOnBadge?.tone, 'dub');
    assert.strictEqual(kOnBadge?.hasCcSub, false);

    // Episode-level badges distinguish AI Sub, CC dubtitles, and regular Sub without repeating Dub
    const epCcBadge = resolveEpisodeSubtitleBadge({ hasEmbeddedDubtitles: true });
    assert.strictEqual(epCcBadge?.label, 'CC');
    assert.strictEqual(epCcBadge?.tone, 'cc');
    assert.strictEqual(resolveEpisodeSubtitleBadge({ hasExternalSrt: true })?.label, 'Sub');
    assert.strictEqual(resolveEpisodeSubtitleBadge({ hasWhisperSrt: true, hasEmbeddedDubtitles: true })?.label, 'AI Sub');
    assert.strictEqual(resolveEpisodeSubtitleBadge(undefined), null);
  });
} finally {
  globalThis.fetch = originalFetch;
  try {
    fs.rmSync(MOCK_USER_DATA, { recursive: true, force: true });
  } catch {
    // ignore cleanup error
  }
}

console.log(`\nNew features tests: ${passCount} passed, ${failCount} failed`);
if (failCount > 0) {
  process.exit(1);
}
