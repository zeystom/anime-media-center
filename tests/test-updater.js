import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

console.log('================================================================');
console.log('   RUNNING COMPREHENSIVE KAIKO UPDATER TEST SUITE               ');
console.log('================================================================');

let totalTests = 0;
let passedTests = 0;

function runTest(name, fn) {
  totalTests++;
  try {
    fn();
    console.log(`  [PASS] ${name}`);
    passedTests++;
  } catch (err) {
    console.error(`  [FAIL] ${name}`);
    console.error(`    ${err.message}`);
    process.exitCode = 1;
  }
}

// ---------------------------------------------------------------------------
// Bundle electron/updater.ts and electron/storage.ts via esbuild
// ---------------------------------------------------------------------------
const bundle = await esbuild.build({
  stdin: {
    contents: `
      export { isNewerVersion, compareVersions, buildAggregatedReleaseNotes, getAppVersion, computeDeltaOperations, parseLatestYmlMeta } from './electron/updater.ts';
      export { StorageService } from './electron/storage.ts';
      export { formatReleaseNotesHtml, convertMarkdownToHtml, sanitizeReleaseNotesHtml } from './src/utils/releaseNotes.ts';
    `,
    resolveDir: rootDir,
    sourcefile: 'test-updater-entry.ts',
  },
  bundle: true,
  format: 'esm',
  write: false,
  platform: 'node',
  external: [
    'electron',
    'electron-updater',
    'fs',
    'path',
    'child_process',
    'crypto',
    'http',
    'url',
    'os',
    'events',
    'zlib',
  ],
  plugins: [
    {
      name: 'mock-electron',
      setup(build) {
        build.onResolve({ filter: /^electron$/ }, () => {
          return { path: path.join(__dirname, 'test-mock-electron.js') };
        });
      },
    },
  ],
});

const tmpBundlePath = path.join(process.cwd(), '.test_updater_bundle.mjs');
fs.writeFileSync(tmpBundlePath, bundle.outputFiles[0].text);

let isNewerVersion, compareVersions, buildAggregatedReleaseNotes, getAppVersion, computeDeltaOperations, parseLatestYmlMeta, StorageService, formatReleaseNotesHtml, convertMarkdownToHtml, sanitizeReleaseNotesHtml;
try {
  const mod = await import(pathToFileURL(tmpBundlePath).href);
  isNewerVersion = mod.isNewerVersion;
  compareVersions = mod.compareVersions;
  buildAggregatedReleaseNotes = mod.buildAggregatedReleaseNotes;
  getAppVersion = mod.getAppVersion;
  computeDeltaOperations = mod.computeDeltaOperations;
  parseLatestYmlMeta = mod.parseLatestYmlMeta;
  StorageService = mod.StorageService;
  formatReleaseNotesHtml = mod.formatReleaseNotesHtml;
  convertMarkdownToHtml = mod.convertMarkdownToHtml;
  sanitizeReleaseNotesHtml = mod.sanitizeReleaseNotesHtml;
} finally {
  try { fs.unlinkSync(tmpBundlePath); } catch {}
}

// 1. Version Comparison Logic Test
console.log('\n--- TEST SUITE 1: Version Comparison Logic (isNewerVersion) ---');

runTest('1.1 Newer patch version detected', () => {
  assert.strictEqual(isNewerVersion('1.0.5', '1.0.4'), true);
  assert.strictEqual(isNewerVersion('v1.0.5', '1.0.4'), true);
  assert.strictEqual(isNewerVersion('1.0.5', 'v1.0.4'), true);
});

runTest('1.2 Newer minor and major versions detected', () => {
  assert.strictEqual(isNewerVersion('1.1.0', '1.0.4'), true);
  assert.strictEqual(isNewerVersion('2.0.0', '1.9.9'), true);
});

runTest('1.3 Same version is not newer', () => {
  assert.strictEqual(isNewerVersion('1.0.4', '1.0.4'), false);
  assert.strictEqual(isNewerVersion('v1.0.4', '1.0.4'), false);
  assert.strictEqual(isNewerVersion('1.0.4', 'v1.0.4'), false);
});

runTest('1.4 Older version is not newer', () => {
  assert.strictEqual(isNewerVersion('1.0.3', '1.0.4'), false);
  assert.strictEqual(isNewerVersion('0.9.9', '1.0.4'), false);
});

runTest('1.5 Edge cases: invalid / empty strings / null / undefined handled gracefully', () => {
  assert.strictEqual(isNewerVersion('', '1.0.4'), false);
  assert.strictEqual(isNewerVersion('1.0.4', ''), true);
  assert.strictEqual(isNewerVersion(null, '1.0.4'), false);
  assert.strictEqual(isNewerVersion(undefined, '1.0.4'), false);
  assert.strictEqual(isNewerVersion('1.0.4', null), true);
  assert.strictEqual(isNewerVersion(null, null), false);
});

// 2. Storage Settings & Defaults Test
console.log('\n--- TEST SUITE 2: Storage Settings & Defaults ---');

const storage = new StorageService();
const settings = storage.getSettings();

runTest('2.1 checkForUpdatesOnStartup defaults to true', () => {
  assert.strictEqual(settings.checkForUpdatesOnStartup, true);
});

runTest('2.2 autoUpdate defaults to true', () => {
  assert.strictEqual(settings.autoUpdate, true);
});

runTest('2.3 updateSettings persists updater preferences', () => {
  const updated = storage.updateSettings({
    checkForUpdatesOnStartup: false,
    autoUpdate: false,
  });
  assert.strictEqual(updated.checkForUpdatesOnStartup, false);
  assert.strictEqual(updated.autoUpdate, false);

  // Read back fresh
  const reloaded = storage.getSettings();
  assert.strictEqual(reloaded.checkForUpdatesOnStartup, false);
  assert.strictEqual(reloaded.autoUpdate, false);

  // Restore defaults
  storage.updateSettings({
    checkForUpdatesOnStartup: true,
    autoUpdate: true,
  });
  const restored = storage.getSettings();
  assert.strictEqual(restored.checkForUpdatesOnStartup, true);
  assert.strictEqual(restored.autoUpdate, true);
});

// 3. Static Analysis of SettingsModal.tsx
console.log('\n--- TEST SUITE 3: SettingsModal.tsx Updater Integration Invariants ---');

const settingsModalSrc = fs.readFileSync(path.join(rootDir, 'src', 'components', 'SettingsModal.tsx'), 'utf-8');

runTest('3.1 SettingsModal renders version inscription in the corner', () => {
  assert(
    settingsModalSrc.includes('v{appVersion}'),
    'SettingsModal must render v{appVersion} badge in the corner'
  );
  assert(
    settingsModalSrc.includes('getAppVersion'),
    'SettingsModal must fetch appVersion via getAppVersion API'
  );
});

runTest('3.2 SettingsModal has toggle for search updates at start', () => {
  assert(
    settingsModalSrc.includes('Check for updates on startup'),
    'SettingsModal must include "Check for updates on startup" label'
  );
  assert(
    settingsModalSrc.includes('checkForUpdatesOnStartup'),
    'SettingsModal must bind checkForUpdatesOnStartup state'
  );
});

runTest('3.3 SettingsModal has toggle for auto-updates', () => {
  assert(
    settingsModalSrc.includes('Auto-updates'),
    'SettingsModal must include "Auto-updates" label'
  );
  assert(
    settingsModalSrc.includes('autoUpdate'),
    'SettingsModal must bind autoUpdate state'
  );
});

runTest('3.4 SettingsModal has button to check for updates', () => {
  assert(
    settingsModalSrc.includes('Check for Updates'),
    'SettingsModal must include "Check for Updates" button'
  );
  assert(
    settingsModalSrc.includes('handleCheckForUpdates'),
    'SettingsModal must have handleCheckForUpdates handler'
  );
});

runTest('3.5 SettingsModal preserves modal accessibility attributes', () => {
  assert(settingsModalSrc.includes('role="dialog"'), 'Must have role="dialog"');
  assert(settingsModalSrc.includes('aria-modal="true"'), 'Must have aria-modal="true"');
  assert(settingsModalSrc.includes('data-modal="true"'), 'Must have data-modal="true"');
});

// 4. Static Analysis of UpdatePromptModal.tsx
console.log('\n--- TEST SUITE 4: UpdatePromptModal.tsx Invariants ---');

const updatePromptModalSrc = fs.readFileSync(path.join(rootDir, 'src', 'components', 'UpdatePromptModal.tsx'), 'utf-8');

runTest('4.1 UpdatePromptModal has choice to update or not', () => {
  assert(updatePromptModalSrc.includes('Update Now'), 'Must have "Update Now" choice button');
  assert(updatePromptModalSrc.includes('Later'), 'Must have "Later" choice button');
});

runTest('4.2 UpdatePromptModal has checkbox to not show again and turn off auto-updates', () => {
  assert(
    updatePromptModalSrc.includes("Don't show again and disable auto-updates"),
    'Must have checkbox with text "Don\'t show again and disable auto-updates"'
  );
  assert(
    updatePromptModalSrc.includes('dontShowAgain'),
    'Must track dontShowAgain state'
  );
  assert(
    updatePromptModalSrc.includes('checkForUpdatesOnStartup: false') &&
    updatePromptModalSrc.includes('autoUpdate: false'),
    'Must set both checkForUpdatesOnStartup: false and autoUpdate: false when checked'
  );
});

runTest('4.3 UpdatePromptModal includes modal accessibility attributes', () => {
  assert(updatePromptModalSrc.includes('role="dialog"'), 'Must have role="dialog"');
  assert(updatePromptModalSrc.includes('aria-modal="true"'), 'Must have aria-modal="true"');
  assert(updatePromptModalSrc.includes('data-modal="true"'), 'Must have data-modal="true"');
});

runTest('4.4 UpdatePromptModal renders release notes with rich HTML / Markdown formatting and safe link handling', () => {
  assert(updatePromptModalSrc.includes('formatReleaseNotesHtml'), 'Must use formatReleaseNotesHtml');
  assert(updatePromptModalSrc.includes('release-notes-content'), 'Must style with release-notes-content class');
  assert(updatePromptModalSrc.includes('dangerouslySetInnerHTML'), 'Must render rich HTML');
  assert(updatePromptModalSrc.includes('openExternalUrl'), 'Must open links externally via electronAPI');
});

// 5. Static Analysis of App.tsx
console.log('\n--- TEST SUITE 5: App.tsx Startup Update Integration ---');

const appSrc = fs.readFileSync(path.join(rootDir, 'src', 'App.tsx'), 'utf-8');

runTest('5.1 App.tsx renders UpdatePromptModal when startup update is found', () => {
  assert(appSrc.includes('UpdatePromptModal'), 'App.tsx must import and render UpdatePromptModal');
  assert(appSrc.includes('onStartupUpdateAvailable'), 'App.tsx must listen to onStartupUpdateAvailable');
});

// 6. Main Process & Preload API Invariants
console.log('\n--- TEST SUITE 6: IPC & Preload Channel Invariants ---');

const preloadSrc = fs.readFileSync(path.join(rootDir, 'electron', 'preload.ts'), 'utf-8');
const mainSrc = fs.readFileSync(path.join(rootDir, 'electron', 'main.ts'), 'utf-8');

runTest('6.1 Preload exposes updater API methods', () => {
  assert(preloadSrc.includes('getAppVersion'), 'Preload must expose getAppVersion');
  assert(preloadSrc.includes('getUpdaterState'), 'Preload must expose getUpdaterState');
  assert(preloadSrc.includes('checkForUpdates'), 'Preload must expose checkForUpdates');
  assert(preloadSrc.includes('downloadUpdate'), 'Preload must expose downloadUpdate');
  assert(preloadSrc.includes('installUpdate'), 'Preload must expose installUpdate');
  assert(preloadSrc.includes('onUpdaterStateChanged'), 'Preload must expose onUpdaterStateChanged');
  assert(preloadSrc.includes('onStartupUpdateAvailable'), 'Preload must expose onStartupUpdateAvailable');
});

runTest('6.2 Main process handles updater IPC channels and startup check', () => {
  assert(mainSrc.includes('updater:get-version'), 'Main must handle updater:get-version');
  assert(mainSrc.includes('updater:get-state'), 'Main must handle updater:get-state');
  assert(mainSrc.includes('updater:check'), 'Main must handle updater:check');
  assert(mainSrc.includes('updater:download'), 'Main must handle updater:download');
  assert(mainSrc.includes('updater:install'), 'Main must handle updater:install');
  assert(mainSrc.includes('checkForUpdates(true)'), 'Main must run startup update check');
});

// 7. Package.json publish configuration
console.log('\n--- TEST SUITE 7: package.json publish configuration ---');

const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf-8'));

runTest('7.1 package.json includes github publish config for zeystom/anime-media-center', () => {
  assert(Array.isArray(pkg.build?.publish), 'build.publish must be an array');
  const gh = pkg.build.publish.find((p) => p.provider === 'github');
  assert(gh, 'Must have github provider');
  assert.strictEqual(gh.owner, 'zeystom');
  assert.strictEqual(gh.repo, 'anime-media-center');
});

runTest('7.2 electron-updater dependency is present', () => {
  assert(pkg.dependencies['electron-updater'], 'electron-updater must be in dependencies');
});

// 8. Robustness & State Synchronization Invariants
console.log('\n--- TEST SUITE 8: Robustness & State Synchronization Invariants ---');

const updaterSrc = fs.readFileSync(path.join(rootDir, 'electron', 'updater.ts'), 'utf-8');

runTest('8.1 dev-app-update.yml exists with GitHub feed config for dev testing', () => {
  const devYmlPath = path.join(rootDir, 'dev-app-update.yml');
  assert(fs.existsSync(devYmlPath), 'dev-app-update.yml must exist');
  const devYml = fs.readFileSync(devYmlPath, 'utf-8');
  assert(devYml.includes('provider: github'), 'dev-app-update.yml must specify github provider');
  assert(devYml.includes('zeystom'), 'dev-app-update.yml must specify zeystom owner');
  assert(devYml.includes('anime-media-center'), 'dev-app-update.yml must specify anime-media-center repo');
});

runTest('8.2 App.tsx synchronizes settings with UpdatePromptModal via onUpdateSettings', () => {
  assert(appSrc.includes('onUpdateSettings={handleSaveSettings}'), 'App.tsx must pass handleSaveSettings to UpdatePromptModal');
  assert(updatePromptModalSrc.includes('onUpdateSettings?:'), 'UpdatePromptModalProps must accept onUpdateSettings');
});

runTest('8.3 updater.ts includes periodic background update check', () => {
  assert(updaterSrc.includes('startPeriodicUpdateCheck'), 'updater.ts must implement startPeriodicUpdateCheck');
  assert(updaterSrc.includes('autoUpdate !== false'), 'updater.ts must respect autoUpdate setting');
});

runTest('8.4 updater.ts implements direct release asset download fallback', () => {
  assert(updaterSrc.includes('downloadDirectAsset'), 'updater.ts must implement downloadDirectAsset fallback');
  assert(updaterSrc.includes('downloadedInstallerPath'), 'updater.ts must track downloadedInstallerPath');
});

runTest('8.5 updater.ts handles non-200 HTTP responses in update check gracefully', () => {
  assert(updaterSrc.includes('GitHub API rate limit exceeded') || updaterSrc.includes('status === 403'), 'updater.ts must handle rate limits');
  assert(updaterSrc.includes('updaterState.status = \'error\''), 'updater.ts must set error status on failure');
});

// 9. Static Analysis & Simulation of Modal Escape Routing Invariants
console.log('\n--- TEST SUITE 9: SettingsModal & AnimeDetailView Escape Routing Invariants ---');

const animeDetailSrc = fs.readFileSync(path.join(rootDir, 'src', 'components', 'AnimeDetail', 'AnimeDetailView.tsx'), 'utf-8');

runTest('9.1 SettingsModal handles Escape in capture phase with stopPropagation', () => {
  assert(
    settingsModalSrc.includes("window.addEventListener('keydown', handleKeyDown, true)"),
    'SettingsModal must attach keydown listener in capture phase (true)'
  );
  assert(
    settingsModalSrc.includes("window.removeEventListener('keydown', handleKeyDown, true)"),
    'SettingsModal must clean up keydown listener in capture phase (true)'
  );
  assert(
    settingsModalSrc.includes('e.stopPropagation()') && settingsModalSrc.includes('e.stopImmediatePropagation()'),
    'SettingsModal must stop event propagation on Escape'
  );
});

runTest('9.2 AnimeDetailView suppresses Escape close when modal dialog is open', () => {
  assert(
    animeDetailSrc.includes("document.querySelector('[role=\"dialog\"]')"),
    'AnimeDetailView must check for role="dialog" before handling Escape'
  );
  assert(
    animeDetailSrc.includes("document.querySelector('[data-modal=\"true\"]')"),
    'AnimeDetailView must check for data-modal="true" before handling Escape'
  );
  assert(
    animeDetailSrc.includes('if (isModalOpen) return'),
    'AnimeDetailView must return early if any modal is open'
  );
});

runTest('9.3 Simulation: pressing Escape with SettingsModal open over AnimeDetailView closes settings without closing detail', () => {
  let settingsClosed = false;
  let detailClosed = false;

  const mockDom = {
    hasDialog: true,
  };

  // SettingsModal handler (runs in capture phase)
  const settingsHandler = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      settingsClosed = true;
    }
  };

  // AnimeDetailView handler (runs in bubbling phase)
  const animeDetailHandler = (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    if (mockDom.hasDialog) return;
    detailClosed = true;
  };

  class FakeEvent {
    constructor(key) {
      this.key = key;
      this.defaultPrevented = false;
      this.propagationStopped = false;
    }
    preventDefault() { this.defaultPrevented = true; }
    stopPropagation() { this.propagationStopped = true; }
    stopImmediatePropagation() { this.propagationStopped = true; }
  }

  const evt = new FakeEvent('Escape');
  settingsHandler(evt);
  if (!evt.propagationStopped) {
    animeDetailHandler(evt);
  }

  assert.strictEqual(settingsClosed, true, 'SettingsModal must have closed');
  assert.strictEqual(detailClosed, false, 'AnimeDetailView must NOT have closed');
});

// 10. Release Notes Formatting & Sanitization
console.log('\n--- TEST SUITE 10: Release Notes HTML / Markdown Formatting & Sanitization ---');

runTest('10.1 Structured HTML from GitHub / electron-updater is preserved and cleaned', () => {
  const htmlInput = `<h2>What's new in v1.0.7</h2>
<h3>👾 Built-in FFmpeg Media Engine</h3>
<ul>
<li><strong>Zero-Setup Playback:</strong> FFmpeg is now automatically bundled directly into Kaiko (<code>bin/ffmpeg.exe</code>).</li>
<li><strong>Clean Settings:</strong> Removed clutter and confusing external configuration.</li>
</ul>`;
  const result = formatReleaseNotesHtml(htmlInput);
  assert(result.includes('<h2>What\'s new in v1.0.7</h2>'), 'Must preserve h2 tag');
  assert(result.includes('<h3>👾 Built-in FFmpeg Media Engine</h3>'), 'Must preserve h3 tag with emoji');
  assert(result.includes('<ul>'), 'Must preserve ul tag');
  assert(result.includes('<li><strong>Zero-Setup Playback:</strong>'), 'Must preserve strong inside li');
  assert(result.includes('<code>bin/ffmpeg.exe</code>'), 'Must preserve code tag');
});

runTest('10.2 Raw Markdown is converted into valid HTML', () => {
  const mdInput = `## What's new in v1.0.7
### 👾 Built-in FFmpeg Media Engine
* **Zero-Setup Playback:** Bundled \`bin/ffmpeg.exe\`
* **Clean Settings:** Removed clutter
For info see [Repo](https://github.com/zeystom/anime-media-center)`;
  const result = formatReleaseNotesHtml(mdInput);
  assert(result.includes('<h2>What\'s new in v1.0.7</h2>'), 'Markdown h2 must become HTML h2');
  assert(result.includes('<h3>👾 Built-in FFmpeg Media Engine</h3>'), 'Markdown h3 must become HTML h3');
  assert(result.includes('<ul>'), 'Markdown list must become ul');
  assert(result.includes('<strong>Zero-Setup Playback:</strong>'), 'Markdown bold must become strong');
  assert(result.includes('<code>bin/ffmpeg.exe</code>'), 'Markdown backticks must become code');
  assert(result.includes('<a href="https://github.com/zeystom/anime-media-center"'), 'Markdown link must become a tag');
  assert(result.includes('target="_blank"'), 'Links must have target="_blank"');
});

runTest('10.3 Sanitization removes dangerous scripts, event handlers and unsafe links', () => {
  const maliciousInput = `<h2>Normal</h2>
<script>alert('xss')</script>
<p onclick="alert('hack')">Text</p>
<a href="javascript:alert(1)">Click</a>
<a href="https://example.com" onmouseover="evil()">Safe Link</a>`;
  const result = formatReleaseNotesHtml(maliciousInput);
  assert(!result.includes('<script>'), 'Must strip script tags');
  assert(!result.includes('onclick'), 'Must strip onclick attributes');
  assert(!result.includes('onmouseover'), 'Must strip onmouseover attributes');
  assert(!result.includes('javascript:alert'), 'Must strip javascript: URLs');
  assert(result.includes('<h2>Normal</h2>'), 'Must keep safe tags');
  assert(result.includes('href="https://example.com"'), 'Must keep safe https URLs');
});

runTest('10.4 Empty, null, or undefined release notes handled gracefully without error', () => {
  assert.strictEqual(formatReleaseNotesHtml(''), '');
  assert.strictEqual(formatReleaseNotesHtml(null), '');
  assert.strictEqual(formatReleaseNotesHtml(undefined), '');
});

// 11. Blockmap Delta Plan & latest.yml Parsing
console.log('\n--- TEST SUITE 11: Blockmap Delta Plan & latest.yml Metadata ---');

runTest('11.1 computeDeltaOperations reuses unchanged chunks, downloads changed chunks, and coalesces tiny copy gaps', () => {
  const oldBm = {
    version: '2',
    files: [{
      name: 'file',
      offset: 0,
      sizes: [50000, 4096, 4096, 80000],
      checksums: ['hashA', 'hashGap', 'hashChangedOld', 'hashD'],
    }],
  };
  const newBm = {
    version: '2',
    files: [{
      name: 'file',
      offset: 0,
      sizes: [50000, 4096, 4096, 4096, 80000],
      checksums: ['hashA', 'hashNew1', 'hashGap', 'hashNew2', 'hashD'],
    }],
  };
  const plan = computeDeltaOperations(oldBm, newBm);
  assert.strictEqual(plan.totalNewBytes, 50000 + 4096 + 4096 + 4096 + 80000);
  // hashNew1 + tiny 4 KiB hashGap + hashNew2 coalesce into one DOWNLOAD range [50000..62288)
  assert.deepStrictEqual(plan.operations, [
    { kind: 'copy', oldStart: 0, oldEnd: 50000, newStart: 0, newEnd: 50000 },
    { kind: 'download', newStart: 50000, newEnd: 62288 },
    { kind: 'copy', oldStart: 58192, oldEnd: 138192, newStart: 62288, newEnd: 142288 },
  ]);
  assert.strictEqual(plan.copyBytes + plan.downloadBytes, plan.totalNewBytes);
});

runTest('11.2 parseLatestYmlMeta extracts sha512, size, and path cleanly', () => {
  const yml = `version: 4.1.3\nfiles:\n  - url: Kaiko-Setup-4.1.3.exe\n    sha512: abc123==\n    size: 112233445\npath: Kaiko-Setup-4.1.3.exe\n`;
  const parsed = parseLatestYmlMeta(yml);
  assert.strictEqual(parsed.sha512, 'abc123==');
  assert.strictEqual(parsed.size, 112233445);
  assert.strictEqual(parsed.path, 'Kaiko-Setup-4.1.3.exe');
});

// 12. Multi-Version Aggregated Release Notes
console.log('\n--- TEST SUITE 12: Multi-Version Aggregated Release Notes ---');

runTest('12.1 Upgrading across multiple versions aggregates all intermediate releases descending and ignores drafts/prereleases', () => {
  const releases = [
    { tag_name: 'v7.0.2-beta', body: 'Prerelease', prerelease: true, published_at: '2026-11-29T00:00:00Z' },
    { tag_name: 'v7.0.1', body: '- Hotfix crash on startup', published_at: '2026-11-28T00:00:00Z' },
    { tag_name: 'v7.0.0', body: '## v7.0.0\n- Major feature', published_at: '2026-11-25T00:00:00Z' },
    { tag_name: 'v6.0.0', body: '- Hover preview cards', published_at: '2026-11-15T00:00:00Z' },
    { tag_name: 'v5.1.0', body: '- Franchise graph', published_at: '2026-11-10T00:00:00Z' },
    { tag_name: 'v5.0.0', body: '- Already installed release', published_at: '2026-11-01T00:00:00Z' },
    { tag_name: 'v4.1.4', body: '- Much older release', published_at: '2026-10-15T00:00:00Z' },
    { tag_name: 'v7.0.3', body: 'Draft release', draft: true, published_at: '2026-11-30T00:00:00Z' },
  ];

  const agg = buildAggregatedReleaseNotes(releases, '7.0.1', '5.0.0');
  assert.deepStrictEqual(
    agg.releaseHistory.map((e) => e.version),
    ['7.0.1', '7.0.0', '6.0.0', '5.1.0'],
    'Must include all releases > 5.0.0 and <= 7.0.1 in descending semver order'
  );
  assert.strictEqual(agg.omittedReleasesCount, 0);
  assert(agg.releaseNotes.includes('## v7.0.1'), 'Missing heading must be prefixed');
  assert(agg.releaseNotes.includes('## v7.0.0'), 'Existing version heading must be preserved');
  assert(!agg.releaseNotes.includes('Already installed release'), 'Must exclude current version 5.0.0');
  assert(!agg.releaseNotes.includes('Prerelease') && !agg.releaseNotes.includes('Draft release'));
});

runTest('12.2 compareVersions and sorting handle double-digit version components numerically', () => {
  assert.strictEqual(compareVersions('7.10.0', '7.2.0'), 1);
  const releases = [
    { tag_name: 'v7.2.0', body: 'Minor 2' },
    { tag_name: 'v7.10.0', body: 'Minor 10' },
    { tag_name: 'v7.1.0', body: 'Minor 1' },
  ];
  const agg = buildAggregatedReleaseNotes(releases, '7.10.0', '7.0.0');
  assert.deepStrictEqual(agg.releaseHistory.map((e) => e.version), ['7.10.0', '7.2.0', '7.1.0']);
});

runTest('12.3 Large upgrade gaps cap releaseHistory at 15 entries and report omittedReleasesCount', () => {
  const releases = Array.from({ length: 20 }, (_, i) => ({
    tag_name: `v7.0.${i + 1}`,
    body: `- Fix ${i + 1}`,
  }));
  const agg = buildAggregatedReleaseNotes(releases, '7.0.20', '7.0.0');
  assert.strictEqual(agg.releaseHistory.length, 15);
  assert.strictEqual(agg.releaseHistory[0].version, '7.0.20');
  assert.strictEqual(agg.releaseHistory[14].version, '7.0.6');
  assert.strictEqual(agg.omittedReleasesCount, 5);
});

runTest('12.4 Fallback latest body is prepended when target version is missing from GitHub list', () => {
  const releases = [{ tag_name: 'v7.0.0', body: '- Major release' }];
  const agg = buildAggregatedReleaseNotes(releases, '7.0.1', '6.0.0', '- Emergency hotfix');
  assert.deepStrictEqual(agg.releaseHistory.map((e) => e.version), ['7.0.1', '7.0.0']);
  assert(agg.releaseNotes.includes('Emergency hotfix'));
  assert(agg.releaseNotes.includes('Major release'));
});

runTest('12.5 Viewing What\'s New on current version includes up to 5 recent releases', () => {
  const releases = Array.from({ length: 8 }, (_, i) => ({
    tag_name: `v7.0.${i}`,
    body: `- Notes ${i}`,
  }));
  const agg = buildAggregatedReleaseNotes(releases, '7.0.7', '7.0.7');
  assert.deepStrictEqual(
    agg.releaseHistory.map((e) => e.version),
    ['7.0.7', '7.0.6', '7.0.5', '7.0.4', '7.0.3']
  );
  assert.strictEqual(agg.omittedReleasesCount, 0);
});

console.log('\n================================================================');
console.log(`TOTAL TESTS: ${totalTests} | PASSED: ${passedTests} | FAILED: ${totalTests - passedTests}`);
console.log('================================================================\n');

if (totalTests !== passedTests) {
  process.exit(1);
}
