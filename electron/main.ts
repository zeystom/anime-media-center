import { app, BrowserWindow, ipcMain, dialog, shell, Menu, Notification, screen } from 'electron';
import path from 'path';
import fs from 'fs';
import { spawn, ChildProcess } from 'child_process';
import { fileURLToPath } from 'url';
import { applyWindowAppDetails, KAIKO_APP_ID, resolveWindowIconPath } from './appIdentity';
import { storage, autoDetectFfmpegPath, autoDetectWhisperPath } from './storage';
import { resolveUserDataPath } from './userDataPath';
import { streamServer } from './server';
import { probeMkv, extractEmbeddedSubtitle, extractEmbeddedAss, extractEmbeddedPgs, extractEmbeddedFonts, getFolderHash, getCachedFolderFonts, filterFontsForAss, parseSrt, readMkvEmbeddedTitle, readContainerDuration, cleanupOldCaches, isEmbeddedSubtitleCached, isEmbeddedAssCached, isEmbeddedPgsCached, extractEmbeddedSubtitleWindow, extractEmbeddedAssWindow, extractEmbeddedPgsWindow } from './ffmpeg';
import { isPgsCodec, isUnsupportedBitmapCodec, registerPgsSupFile } from './pgs';
import { whisperManager } from './whisper';
import { findExternalSubtitles } from './subtitles';
import {
  extractSignsFromEmbeddedAssTrack,
  searchOnlineSubtitles,
  downloadAndSaveOnlineSubtitle,
} from './subtitleSearch';
import { AnimeFolder, DubAvailabilityResult, Episode, OsNotificationClickPayload, PlaybackProgress, SeasonPreference, VIDEO_EXTENSIONS, ReleaseSearchResult, ReleaseSearchResponse, ProviderReport, DiscoverCatalogParams } from './types';
import { getKitsuMetadata, fetchAniSkipTimes } from './kitsu';
import { extractEpisodeNumber } from './episodes';
import { parseReleaseCore } from '../src/lib/releaseParser/regexEngine.ts';
import { classifyRelease, getTorrentLanguageLabel, matchesReleaseLanguagePreferences, type TorrentLanguageCode } from '../src/lib/releaseParser/releaseClassification.ts';
import { checkEpisodeDownloading, isFolderDownloading } from './torrents';
import { getTrending, getPopularSeason, getJustAired, getAllTimePopular, getAiringSchedule, getRecommendations, getGenrePicks, getDiscoverCatalog, searchCatalog, searchStudios, getCatalogDetails, isCatalogDetailsCached, getAnimeTrailer, getCatalogFranchise, getCatalogFranchiseSeasons, setCatalogUpdatedListener, clearCatalogCache } from './catalog';
import { queryAnimeCharacters } from './anilist';
import { fetchRemoteEpisodes, getFastHeroBannerSources, isAniZipCacheFresh, readCachedHeroBanners, saveCachedHeroBanner, clearCachedHeroBanners, setRemoteEpisodesUpdateListener } from './aniZip';
import { onFribbIndexReady, warmFribbIndex } from './fribb';
import { userLibrary, UserListStatus } from './userLibrary';
import { getUpdatedAgeRatings, startAgeRatingsUpdater } from './ageRatings';
import { computeDiskUsage, computeFoldersDiskSpace, computeStorageOverview, deleteAnime, deleteEpisodes } from './libraryManager';
import { syncBackupNow, getBackupStatus, detectRestoreState, restoreFromBackup, scheduleBackupSync } from './userDataBackup';
import { exportWatchlist, importWatchlist, MAL_ONLY_ANILIST_ID_BASE } from './watchlistIO';
import { initTorrentEngine, engineSetEnabled, engineAddDownload, enginePause, engineResume, engineCancel, engineGetState, engineShutdown, engineGetJobDiagnostics, engineApplyLimits } from './torrentEngine';
import { TaskbarProgressController, createDesktopNotifier } from './taskbarAndNotifications';
import { searchProviders, rankReleasesForEpisode, isExplicitEpisodeMismatch, explicitReleasePart, isExplicitPartMismatch, isExplicitSeasonMismatch, isFranchiseSeasonTitleMismatch, isExplicitSpinoffOrSpecialMismatch, deriveShortenedTitleQueries, buildLanguageFallbackQueries, getEpisodeReleaseSizeWarning, sanitizeSearchQuery, extractInfoHash, fetchReleaseDescription, inspectReleaseResults, computeTitleRelevance } from './indexers';
import {
  initUpdater,
  checkForUpdates,
  downloadUpdate,
  installUpdate,
  getUpdaterState,
  getAppVersion,
  getStartupUpdateInfo,
  fetchReleaseNotesForVersion,
  fetchReleaseHistoryForUpdate,
} from './updater';
import {
  initWhisperEngineDownloader,
  downloadWhisperEngine,
  cancelWhisperEngineDownload,
  getWhisperEngineState,
  deleteWhisperEngine,
} from './whisperEngineDownloader';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let mainWindow: BrowserWindow | null = null;

const taskbarProgress = new TaskbarProgressController(() => mainWindow);
const desktopNotifier = createDesktopNotifier({
  getWindow: () => mainWindow,
  getSettings: () => storage.getSettings(),
  NotificationCtor: Notification,
  getIconPath: () => resolveWindowIconPath(__dirname),
  onClicked: (payload: OsNotificationClickPayload) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('notification:os-clicked', payload);
    }
  },
});

// Short-lived p2p search cache (provider fetches + description inspection are
// episode-independent; draining a season queue fires one search per episode).
const SEARCH_CACHE_TTL_MS = 120_000;
const searchResultCache = new Map<string, { inspected: ReleaseSearchResult[]; reports: ProviderReport[]; executedQueries: string[]; fetchedAt: number }>();
const DUB_CHECK_CACHE_TTL_MS = 15 * 60_000;
const dubCheckCache = new Map<string, { result: DubAvailabilityResult; fetchedAt: number }>();

async function asyncPool<T, R>(poolLimit: number, array: T[], iteratorFn: (item: T) => Promise<R>): Promise<R[]> {
  const ret: Promise<R>[] = [];
  const executing: Promise<any>[] = [];
  for (const item of array) {
    const p = Promise.resolve().then(() => iteratorFn(item));
    ret.push(p);
    if (poolLimit <= array.length) {
      const e: Promise<any> = p.then(() => executing.splice(executing.indexOf(e), 1));
      executing.push(e);
      if (executing.length >= poolLimit) {
        await Promise.race(executing);
      }
    }
  }
  return Promise.all(ret);
}

function getEffectiveAnimeFolderName(folderPath: string, rootPath?: string): string {
  const base = path.basename(folderPath);
  const parent = path.dirname(folderPath);

  // If directly under root, use base folder name
  if (rootPath && path.resolve(parent) === path.resolve(rootPath)) {
    return base;
  }

  // If base folder name is generic (e.g. "Season 1", "Movie", "Specials", "OVA"), combine with parent
  const isGeneric = /^(?:season\s*\d+|s\d+|part\s*\d+|cour\s*\d+|movie|movies|specials?|ova|oad|extra|bonus)$/i.test(base);
  if (isGeneric) {
    const parentBase = path.basename(parent);
    return `${parentBase} ${base}`;
  }

  return base;
}

function isBonusVideoFile(fileName: string): boolean {
  const parsed = parseReleaseCore(fileName)
  return parsed.releaseType === 'NCOP' || parsed.releaseType === 'NCED' ||
    /(?:^|[ ._()[\]-])(?:creditless|ncop|nced|opening|ending|trailer|preview|teaser|promo|pv|cm)(?:$|[ ._()[\]-])/i.test(fileName)
}

interface FolderSubtitleFlags {
  hasDubtitles: boolean;
  hasEmbeddedSubtitles: boolean;
  hasDubAudio: boolean;
}

const folderSubtitleCache = new Map<string, FolderSubtitleFlags>();

async function checkFolderSubtitles(
  videoFiles: string[],
  folderPath: string,
  ffmpegPath: string
): Promise<FolderSubtitleFlags> {
  if (folderSubtitleCache.has(folderPath)) {
    return folderSubtitleCache.get(folderPath)!;
  }
  const sample = videoFiles.slice(0, 2);
  let foundDub = false;
  let foundSub = false;
  let foundDubAudio = false;

  for (const file of sample) {
    try {
      const cls = classifyRelease(file);
      if (cls.isDualAudio || cls.audioLanguageCodes.some((c) => c !== 'ja')) {
        foundDubAudio = true;
      }
      const meta = await probeMkv(path.join(folderPath, file), ffmpegPath);
      if (meta.hasEmbeddedDubtitles) {
        foundDub = true;
      }
      if (
        meta.audioTracks.some((a) => {
          const lang = (a.language || '').toLowerCase();
          return lang.length > 0 && !['jpn', 'ja', 'und'].includes(lang);
        }) ||
        meta.audioTracks.length > 1
      ) {
        foundDubAudio = true;
      }
      if (
        meta.hasEmbeddedSubtitles ||
        meta.subtitleTracks.some(
          (s) => (s.language === 'eng' || s.language === 'en') && !s.isSigns
        )
      ) {
        foundSub = true;
      }
      if (meta.audioTracks.length > 0 || meta.subtitleTracks.length > 0) {
        break;
      }
    } catch {}
  }

  const result = { hasDubtitles: foundDub, hasEmbeddedSubtitles: foundSub, hasDubAudio: foundDubAudio };
  folderSubtitleCache.set(folderPath, result);
  return result;
}

// Scan results cache: entering Whisper Studio (or re-selecting a folder)
// used to re-scan every file — subtitle probing, duration reads, Kitsu
// metadata — on each entry. Cache keyed by root+folder with the directory's
// mtime as the guard: any file added/removed (new .srt, new episode) bumps
// the directory mtime and invalidates the entry; TTL backs it up.
interface FolderScanCacheEntry {
  mtimeMs: number;
  at: number;
  episodes: Episode[];
}
const folderScanCache = new Map<string, FolderScanCacheEntry>();
const FOLDER_SCAN_TTL_MS = 60_000;
let libraryScanEpoch = 0;
const downloadedFolderAnilistHints = new Map<string, number>();

function invalidateFolderScanCache(folderPath?: string | null): void {
  libraryScanEpoch += 1;
  storage.clearLibraryCache();
  if (!folderPath) return;
  const norm = path.resolve(folderPath).toLowerCase();
  for (const key of Array.from(folderScanCache.keys())) {
    const sepIdx = key.indexOf('::');
    const cachedFolder = sepIdx >= 0 ? key.slice(sepIdx + 2) : key;
    if (path.resolve(cachedFolder).toLowerCase() === norm) {
      folderScanCache.delete(key);
    }
  }
  for (const key of Array.from(folderSubtitleCache.keys())) {
    if (path.resolve(key).toLowerCase() === norm) {
      folderSubtitleCache.delete(key);
    }
  }
}

async function scanFolderForEpisodes(folderPath: string, port: number, targetRoot?: string): Promise<Episode[]> {
  if (!fs.existsSync(folderPath)) return [];

  try {
    const cacheKey = `${targetRoot || ''}::${folderPath}`;
    let dirMtimeMs = 0;
    try {
      dirMtimeMs = fs.statSync(folderPath).mtimeMs;
    } catch {}
    const cached = folderScanCache.get(cacheKey);
    if (
      cached &&
      cached.mtimeMs === dirMtimeMs &&
      Date.now() - cached.at < FOLDER_SCAN_TTL_MS
    ) {
      return cached.episodes;
    }

    const episodes = await scanFolderForEpisodesUncached(folderPath, port, targetRoot);
    if (episodes.length > 0) {
      folderScanCache.set(cacheKey, { mtimeMs: dirMtimeMs, at: Date.now(), episodes });
      if (folderScanCache.size > 40) {
        const now = Date.now();
        for (const [key, entry] of folderScanCache) {
          if (now - entry.at > FOLDER_SCAN_TTL_MS) folderScanCache.delete(key);
        }
      }
    }
    return episodes;
  } catch {
    return scanFolderForEpisodesUncached(folderPath, port, targetRoot);
  }
}

const cleanOfficialTitle = (value: string | null | undefined): string | null => {
  const title = value?.trim();
  if (!title || title.length > 120 || /[\[\]]/.test(title) || /[\u3040-\u30ff\u3400-\u9fff]/u.test(title)) return null;
  // Container titles sometimes contain the raw release filename instead
  // of an episode name (e.g. [NF WebRip 2160p H265 ...]). Never surface
  // those technical tags as the official title in the library UI.
  if (/\b(?:2160p|1080p|720p|480p|web[- ]?rip|web[- ]?dl|bluray|bdrip|h\.?265|x265|hevc|e[- ]?ac[- ]?3|multi[- ]audio|dual[- ]audio|netflix|repack|proper)\b/i.test(title)) return null;
  return title;
};

async function scanFolderForEpisodesUncached(folderPath: string, port: number, targetRoot?: string): Promise<Episode[]> {
  try {
    const files = await fs.promises.readdir(folderPath);
    const videoFiles = files.filter((f) =>
      VIDEO_EXTENSIONS.some((ext) => f.toLowerCase().endsWith(ext)) && !isBonusVideoFile(f)
    );
    if (videoFiles.length === 0) {
      return [];
    }

    const allFilesLower = new Set(files.map((f) => f.toLowerCase()));
    videoFiles.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

    const parsedEpisodes = new Map<string, { episodeNum: number | null; label: string }>();
    let maxEpisodeNumber = 0;
    for (const file of videoFiles) {
      const parsed = extractEpisodeNumber(file);
      parsedEpisodes.set(file, parsed);
      const n = parsed.episodeNum !== null && Number.isFinite(parsed.episodeNum) ? Math.floor(parsed.episodeNum) : 0;
      if (n > maxEpisodeNumber) maxEpisodeNumber = n;
    }
    const expectedEpisodes = maxEpisodeNumber > 0 ? maxEpisodeNumber : videoFiles.length || null;

    const settings = storage.getSettings();
    // Resolve canonical anime folder name (e.g. "Frieren Season 1" instead of "Season 1")
    const folderName = getEffectiveAnimeFolderName(folderPath, targetRoot);

    const [{ hasDubtitles, hasEmbeddedSubtitles }, kitsuData] = await Promise.all([
      checkFolderSubtitles(videoFiles, folderPath, settings.ffmpegPath),
      getKitsuMetadata(folderName, expectedEpisodes),
    ]);

    const history = storage.getAllPlaybackProgress();
    const episodes: Episode[] = [];

    for (const file of videoFiles) {
      const fullPath = path.join(folderPath, file);
      const stat = await fs.promises.stat(fullPath);
      const baseName = path.parse(file).name;
      const { episodeNum, label: epNum } = parsedEpisodes.get(file) || extractEpisodeNumber(file);
      const dlStatus = checkEpisodeDownloading(fullPath, allFilesLower, stat);

      // Populate episode duration: history cached, or instant container duration
      const cachedProgress = history[fullPath];
      let duration: number | undefined =
        cachedProgress?.duration && cachedProgress.duration > 0
          ? cachedProgress.duration
          : undefined;

      if (!duration) {
        const containerDur = readContainerDuration(fullPath);
        if (containerDur && containerDur > 0) {
          duration = Math.round(containerDur);
        }
      }

      // Check external subtitles using unified finder without re-reading the directory
      const extSubs = findExternalSubtitles(fullPath, files);
      const hasExternalSrt = extSubs.length > 0;
      const hasWhisperSrt = extSubs.some((s) => s.isWhisper);
      const hasExternalDub = extSubs.some((s) => s.isDubtitle);
      const externalSrtPath = extSubs[0]?.filePath;

      // Match numeric episode index for Kitsu metadata
      const kitsuEp = episodeNum !== null && kitsuData ? kitsuData.episodes[episodeNum] : null;

      // Extract official embedded MKV container title lazily only if Kitsu/AniList has no title
      const officialTitle =
        cleanOfficialTitle(kitsuEp?.title) ||
        cleanOfficialTitle(readMkvEmbeddedTitle(fullPath));

      // Episode stills stay episode-specific. A single file may be an
      // incomplete season download, so never substitute the series poster.
      const kitsuThumb = kitsuEp?.thumbnailUrl || null;

      episodes.push({
        filePath: fullPath,
        fileName: file,
        episodeNumber: epNum,
        title: baseName,
        size: stat.size,
        duration,
        hasExternalSrt,
        hasWhisperSrt,
        externalSrtPath,
        hasEmbeddedDubtitles: hasDubtitles || hasExternalDub,
        hasEmbeddedSubtitles: hasEmbeddedSubtitles,
        thumbnailUrl: `http://127.0.0.1:${port}/thumb?file=${encodeURIComponent(fullPath)}&type=card${duration ? `&duration=${duration}` : ''}`,
        kitsuThumbnail: kitsuThumb,
        kitsuTitle: officialTitle,
        kitsuSynopsis: kitsuEp?.synopsis || null,
        episodeTitle: officialTitle,
        isDownloading: dlStatus.isDownloading,
        downloadProgress: dlStatus.downloadProgress,
      });
    }

    // Sort episodes naturally (E01, E02...)
    episodes.sort((a, b) => a.fileName.localeCompare(b.fileName, undefined, { numeric: true, sensitivity: 'base' }));

    return episodes;
  } catch (err) {
    console.error(`Error scanning folder ${folderPath}:`, err);
    return [];
  }
}

async function findMediaFolders(rootDir: string, maxDepth = 4): Promise<string[]> {
  const mediaDirs: string[] = [];
  const visited = new Set<string>();
  const ignoredPatterns = /^(?:\.anime-center-staging|\$recycle\.bin|system volume information|\.git|\.cache|node_modules|temp|tmp|\.idea|\.vscode|appdata|program files|program files \(x86\)|windows|perflogs|recovery|documents and settings)$/i;

  async function traverse(currentDir: string, depth: number): Promise<void> {
    if (depth > maxDepth || visited.has(currentDir)) return;
    visited.add(currentDir);

    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    // Check if current directory contains any video files (.mkv / .mp4)
    const hasVideo = entries.some(
      (e) => e.isFile() && VIDEO_EXTENSIONS.some((ext) => e.name.toLowerCase().endsWith(ext))
    );
    if (hasVideo) {
      mediaDirs.push(currentDir);
    }

    // Recursively check subdirectories
    if (depth < maxDepth) {
      for (const entry of entries) {
        if (entry.isDirectory() && !ignoredPatterns.test(entry.name)) {
          await traverse(path.join(currentDir, entry.name), depth + 1);
        }
      }
    }
  }

  await traverse(rootDir, 0);
  return mediaDirs;
}

let streamServerStartPromise: Promise<number | void> | null = null;
let inFlightScan: { rootsKey: string; epoch: number; promise: Promise<AnimeFolder[]> } | null = null;

function emitStartupStatus(payload: { phase: string; detail?: string; progress: number }): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('startup:status', payload);
  }
}

function resolveScanRoots(rootPath?: string | string[]): string[] {
  const settings = storage.getSettings();
  let targetRoots: string[] = [];

  if (Array.isArray(rootPath) && rootPath.length > 0) {
    targetRoots = rootPath;
  } else if (typeof rootPath === 'string' && rootPath.trim().length > 0) {
    targetRoots = [rootPath.trim()];
  } else {
    if (Array.isArray(settings.libraryFolders) && settings.libraryFolders.length > 0) {
      targetRoots = [...settings.libraryFolders];
    } else if (settings.defaultLibraryRoot) {
      targetRoots = [settings.defaultLibraryRoot];
    }
    if (settings.downloadTargetFolder && fs.existsSync(settings.downloadTargetFolder)) {
      targetRoots.push(settings.downloadTargetFolder);
    }
  }

  return Array.from(new Set(targetRoots.map((r) => path.resolve(r))));
}

async function performLibraryScan(
  rootPath?: string | string[],
  onProgress?: (done: number, total: number, folderName: string) => void
): Promise<AnimeFolder[]> {
  const uniqueRoots = resolveScanRoots(rootPath);
  const rootsKey = uniqueRoots.map((r) => r.toLowerCase()).sort().join('|');
  const scanEpoch = libraryScanEpoch;
  if (inFlightScan && inFlightScan.rootsKey === rootsKey && inFlightScan.epoch === scanEpoch) {
    return inFlightScan.promise;
  }

  const scanPromise = (async () => {
    if (streamServer.getPort() === 0 && streamServerStartPromise) {
      await streamServerStartPromise;
    }
    const port = streamServer.getPort();
    const animeFolders: AnimeFolder[] = [];
    const visitedPaths = new Set<string>();
    const rootFolderPairs: Array<{ targetRoot: string; folderPath: string }> = [];

    for (const targetRoot of uniqueRoots) {
      if (!fs.existsSync(targetRoot)) continue;
      try {
        // Recursively find all media directories containing video files up to 4 levels deep
        const discoveredMediaDirs = await findMediaFolders(targetRoot, 4);
        for (const folderPath of discoveredMediaDirs) {
          if (visitedPaths.has(folderPath)) continue;
          visitedPaths.add(folderPath);
          rootFolderPairs.push({ targetRoot, folderPath });
        }
      } catch (err) {
        console.error(`Error scanning library at ${targetRoot}:`, err);
      }
    }

    const total = rootFolderPairs.length;
    let completed = 0;
    onProgress?.(0, total, '');

    const resolved = await asyncPool(3, rootFolderPairs, async ({ targetRoot, folderPath }) => {
      const effectiveName = getEffectiveAnimeFolderName(folderPath, targetRoot);
      try {
        const episodes = await scanFolderForEpisodes(folderPath, port, targetRoot);
        if (episodes.length === 0) return null;

        const folderFiles = await fs.promises.readdir(folderPath);
        const folderDl = isFolderDownloading(folderPath, folderFiles, episodes);
        const hasDubtitlesCount = episodes.filter((e) => e.hasEmbeddedDubtitles).length;
        const hasEmbSubCount = episodes.filter((e) => e.hasEmbeddedSubtitles).length;
        const cachedSubFlags = folderSubtitleCache.get(folderPath);
        const hasDubAudio = Boolean(cachedSubFlags?.hasDubAudio) || episodes.some((ep) => {
          const cls = classifyRelease(ep.fileName);
          return cls.isDualAudio || cls.audioLanguageCodes.some((c) => c !== 'ja');
        });

        // Bind folder metadata to an AniList entry that can hold every
        // scanned file: rebroadcast/extended editions share their title
        // with shorter originals (Haruhi 2006 14-ep vs the 2009 28-ep).
        const maxEpisodeNumber = episodes.reduce((max, ep) => {
          const parsedNum = extractEpisodeNumber(ep.fileName).episodeNum;
          const n = parsedNum !== null && Number.isFinite(parsedNum)
            ? Math.floor(parsedNum)
            : parseInt(String(ep?.episodeNumber ?? ''), 10);
          return Number.isFinite(n) && n > max ? n : max;
        }, 0);
        const kitsuData = await getKitsuMetadata(
          effectiveName,
          maxEpisodeNumber > 0 ? maxEpisodeNumber : episodes.length || null
        );

        return {
          folderPath,
          folderName: effectiveName,
          episodes,
          isDownloading: folderDl.isDownloading,
          downloadProgress: folderDl.downloadProgress,
          hasSubtitlesCount: episodes.filter((e) => e.hasExternalSrt).length,
          hasWhisperCount: episodes.filter((e) => e.hasWhisperSrt).length,
          hasExtSubCount: episodes.filter((e) => e.hasExternalSrt && !e.hasWhisperSrt).length,
          hasDubtitlesCount,
          hasEmbeddedDubtitles: hasDubtitlesCount > 0,
          hasEmbeddedSubtitles: hasEmbSubCount > 0,
          hasDubAudio,
          totalEpisodes: episodes.length,
          posterUrl: kitsuData?.posterUrl || null,
          bannerUrl: kitsuData?.bannerUrl || null,
          canonicalTitle: kitsuData?.canonicalTitle || null,
          anilistId: kitsuData?.anilistId ?? downloadedFolderAnilistHints.get(path.resolve(folderPath).toLowerCase()) ?? null,
          synopsis: kitsuData?.synopsis || null,
          genres: kitsuData?.genres || [],
          averageScore: kitsuData?.averageScore || null,
        } as AnimeFolder;
      } finally {
        completed++;
        onProgress?.(completed, total, effectiveName);
      }
    });

    for (const item of resolved) {
      if (item) animeFolders.push(item);
    }

    // Sort folders naturally so titles across different drives display cleanly
    animeFolders.sort((a, b) =>
      a.folderName.localeCompare(b.folderName, undefined, { sensitivity: 'base', numeric: true })
    );

    if (scanEpoch === libraryScanEpoch) {
      storage.saveLibraryCache(uniqueRoots, animeFolders);
    }
    return animeFolders;
  })();

  inFlightScan = { rootsKey, epoch: scanEpoch, promise: scanPromise };
  try {
    return await scanPromise;
  } finally {
    if (inFlightScan?.promise === scanPromise) {
      inFlightScan = null;
    }
  }
}

async function createWindow() {
  const startup = app as typeof app & {
    __kaikoStartupSplash?: BrowserWindow;
    __kaikoStartupShownAt?: number;
    __kaikoSplashLoadedApp?: boolean;
    __kaikoMarkBackendReady?: () => void;
    __kaikoUserMinimized?: boolean;
  };
  try {
    // Set AppUserModelId for Windows taskbar & Start Menu integration
    if (process.platform === 'win32') {
      app.setAppUserModelId(KAIKO_APP_ID);
    }

    // Determine custom application icon (prefer unpacked icon outside app.asar)
    const appIcon = resolveWindowIconPath(__dirname);

    // Start the local server in the background while the bootstrap window is visible.
    streamServerStartPromise = streamServer.start().catch((error) => {
      console.error('[Electron] Failed to start local streaming server:', error);
    });

    // Disable application menu completely to remove File, Edit, View, Window, Help
    Menu.setApplicationMenu(null);

    mainWindow = startup.__kaikoStartupSplash || new BrowserWindow({
      width: 1400,
      height: 900,
      minWidth: 1024,
      minHeight: 700,
      show: false,
      paintWhenInitiallyHidden: true,
      backgroundColor: '#07060a',
      title: 'Kaiko',
      icon: appIcon,
      autoHideMenuBar: true, // Auto-hide menu bar on Windows/Linux
      // Hide the system title bar so the renderer can draw glass-styled window
      // controls that share the live Navbar backdrop.
      titleBarStyle: 'hidden',
      webPreferences: {
        preload: fs.existsSync(path.join(__dirname, 'preload.cjs'))
          ? path.join(__dirname, 'preload.cjs')
          : path.join(__dirname, 'preload.js'),
        nodeIntegration: false,
        contextIsolation: true,
        webSecurity: false, // Required for smooth local HTTP Matroska stream playback
        backgroundThrottling: false,
      },
    });
    applyWindowAppDetails(mainWindow, __dirname);
    // Bootstrap already sized the reused window to the display work area.
    // Maximizing a hidden HWND here can expose it before Chromium paints.

    // Monitor child processes for hardware GPU recovery
    app.on('child-process-gone', (_event: any, details: any) => {
      console.warn('[Electron] Child process gone:', details.type, details.reason);
    });

    mainWindow.setMenu(null);
    mainWindow.removeMenu();

    // Notify renderer of native window fullscreen transitions
    mainWindow.on('enter-full-screen', () => {
      mainWindow?.webContents.send('fullscreen-change', true);
    });
    mainWindow.on('leave-full-screen', () => {
      mainWindow?.webContents.send('fullscreen-change', false);
    });
    mainWindow.on('focus', () => {
      mainWindow?.webContents.send('window:focus-restored');
    });
    mainWindow.on('restore', () => {
      mainWindow?.webContents.send('window:focus-restored');
      taskbarProgress.reapply();
    });
    mainWindow.on('show', () => {
      taskbarProgress.reapply();
    });
    mainWindow.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
      if (/^https?:\/\//i.test(targetUrl)) {
        shell.openExternal(targetUrl).catch(() => {});
      }
      return { action: 'deny' };
    });
    // Setup IPC Handlers (Guarded against duplicate registration)
    setupIpcHandlers();
    initUpdater(() => mainWindow);
    initWhisperEngineDownloader(() => mainWindow);

    emitStartupStatus({
      phase: 'Initializing media engine',
      detail: 'Starting local stream server',
      progress: 22,
    });

    // Background 60-day cleanup of old thumbnails & subtitles
    setTimeout(() => {
      try {
        cleanupOldCaches();
      } catch {}
    }, 45_000).unref?.();

    // Toggle DevTools with F12 or Ctrl+Shift+I
    mainWindow.webContents.on('before-input-event', (event, input) => {
      if (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i')) {
        mainWindow?.webContents.toggleDevTools();
        event.preventDefault();
      }
    });

    // Forward renderer console to Node terminal
    mainWindow.webContents.on('console-message', (_event, level, message, line, sourceId) => {
      console.log(`[Renderer] [${level}] ${message} (${sourceId}:${line})`);
    });

    mainWindow.webContents.on('render-process-gone', (_event, details) => {
      console.error('[Electron] Render process gone:', details.reason, details.exitCode);
    });

    // In dev mode, load Vite dev server; in production, load dist index.html
    mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
      console.error(`[Electron] Page failed to load: (${errorCode}) ${errorDescription}`);
    });

    emitStartupStatus({
      phase: 'Loading profile & preferences',
      detail: 'Reading local settings and watch history',
      progress: 34,
    });
    storage.getSettings();
    storage.getAllPlaybackProgress();
    userLibrary.getAll();

    const roots = resolveScanRoots();
    const cachedLibrary = roots.length > 0 ? storage.getLibraryCache(roots) : [];
    let startupScanPromise: Promise<AnimeFolder[]> | null = null;
    if (cachedLibrary) {
      emitStartupStatus({
        phase: 'Restoring library cache',
        detail: cachedLibrary.length > 0 ? `${cachedLibrary.length} anime series ready` : 'Library ready',
        progress: 78,
      });
    } else if (roots.length > 0) {
      emitStartupStatus({
        phase: 'Scanning anime library',
        detail: 'Discovering media folders…',
        progress: 40,
      });
      startupScanPromise = performLibraryScan(roots, (done, total, folderName) => {
        if (total === 0) return;
        const progress = Math.min(92, 42 + Math.round((done / total) * 50));
        emitStartupStatus({
          phase: 'Scanning anime library',
          detail: folderName ? `${done}/${total} · ${folderName}` : `Indexed ${done}/${total} folders`,
          progress,
        });
      });
    } else {
      emitStartupStatus({
        phase: 'Preparing workspace',
        detail: 'Catalog and media services ready',
        progress: 78,
      });
    }

    if (startupScanPromise) {
      await Promise.race([
        startupScanPromise.catch(() => []),
        new Promise<void>((resolve) => setTimeout(resolve, 900)),
      ]);
    }
    if (mainWindow.isDestroyed()) {
      startup.__kaikoMarkBackendReady?.();
      return;
    }

    startup.__kaikoMarkBackendReady?.();

    if (!startup.__kaikoSplashLoadedApp) {
      const bootShownAt = String(startup.__kaikoStartupShownAt || Date.now());
      if (process.env.VITE_DEV_SERVER_URL) {
        const devUrl = new URL(process.env.VITE_DEV_SERVER_URL);
        devUrl.searchParams.set('bootShownAt', bootShownAt);
        await mainWindow.loadURL(devUrl.toString());
      } else {
        await mainWindow.loadFile(path.join(__dirname, '../dist/index.html'), {
          query: { bootShownAt },
        });
      }

      // The startup animation and the main UI intentionally share one
      // WebContents. Remove the splash document from Chromium's Back/Forward
      // stack, otherwise a mouse Back click can restore the splash page and
      // leave the user staring at a loading screen instead of the app.
      if (!mainWindow.isDestroyed()) mainWindow.webContents.navigationHistory.clear();
    }
    if (!startup.__kaikoUserMinimized && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) {
        mainWindow.show();
        mainWindow.focus();
      }
    }

    // Note: Chromium's 'swipe' webContents event is macOS-only, so touchpad
    // back-swipe on Windows is handled in the renderer (wheel-based fallback
    // + popstate sentinel) instead of here.

    // Refresh the local age-rating index in the background. On first install
    // this starts immediately; the renderer keeps its bundled snapshot until
    // the fresh copy is ready.
    setTimeout(() => {
      startAgeRatingsUpdater((ratings) => {
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) win.webContents.send('age-ratings:updated', ratings);
        }
      });
    }, 25_000).unref?.();

    // Check for updates on startup if enabled (default true)
    setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      const s = storage.getSettings();
      if (s.checkForUpdatesOnStartup !== false) {
        checkForUpdates(true).catch((err) => {
          console.warn('[Main] Startup update check failed:', err);
        });
      }
    }, 18_000).unref?.();

    mainWindow.on('closed', () => {
      mainWindow = null;
    });
  } catch (err) {
    console.error('Failed to create Electron window:', err);
    startup.__kaikoMarkBackendReady?.();
  }
}

let ipcHandlersSetup = false;
function syncWindowCursorToPointer(win: BrowserWindow | null) {
  if (!win || win.isDestroyed() || win.isMinimized() || !win.isFocused()) return;
  try {
    const pt = screen.getCursorScreenPoint();
    const bounds = win.getContentBounds();
    const relX = Math.round(pt.x - bounds.x);
    const relY = Math.round(pt.y - bounds.y);
    if (relX >= 0 && relY >= 0 && relX < bounds.width && relY < bounds.height) {
      win.webContents.sendInputEvent({ type: 'mouseMove', x: relX, y: relY });
    }
  } catch {}
}

function setupIpcHandlers() {
  if (ipcHandlersSetup) return;
  ipcHandlersSetup = true;

  ipcMain.on('player:sync-cursor', () => {
    syncWindowCursorToPointer(mainWindow);
  });

  ipcMain.handle('age-ratings:get-updated', () => getUpdatedAgeRatings());

  // Torrent engine (BYOC): only ever starts when the user enabled P2P and accepted the consent modal.
  initTorrentEngine({
    getSettings: () => storage.getSettings(),
    appVersion: app.getVersion(),
    onState: (state) => {
      taskbarProgress.updateTorrents(Array.isArray(state?.jobs) ? state.jobs : []);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('p2p-state-changed', state);
      }
    },
    onFilesExposed: (job, newlyExposedFiles) => {
      if (newlyExposedFiles.length > 0) {
        if (job.targetFolder && typeof job.anilistId === 'number' && job.anilistId > 0) {
          downloadedFolderAnilistHints.set(path.resolve(job.targetFolder).toLowerCase(), job.anilistId);
        }
        invalidateFolderScanCache(job.targetFolder);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('library:updated', {
            folderPath: job.targetFolder || null,
            anilistId: job.anilistId ?? null,
            reason: 'files-exposed',
          });
        }
      }
    },
    onJobCompleted: (job) => {
      if (job.targetFolder && typeof job.anilistId === 'number' && job.anilistId > 0) {
        downloadedFolderAnilistHints.set(path.resolve(job.targetFolder).toLowerCase(), job.anilistId);
      }
      invalidateFolderScanCache(job.targetFolder);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('library:updated', {
          folderPath: job.targetFolder || null,
          anilistId: job.anilistId ?? null,
          reason: 'torrent-complete',
        });
      }
      desktopNotifier.notifyTorrentComplete(job);
    },
    persistDir: path.join(resolveUserDataPath(), 'torrents'),
    deferAutoStartMs: 6000,
  });

  whisperManager.setHooks({
    onStateChange: (whisperState) => {
      taskbarProgress.updateWhisper(whisperState);
    },
    onBatchDone: (info) => {
      desktopNotifier.notifyWhisperComplete(info);
    },
  });

  ipcMain.handle('get-settings', async () => {
    return storage.getSettings();
  });

  ipcMain.handle('update-settings', async (_event, newSettings) => {
    const updated = storage.updateSettings(newSettings);
    if (
      newSettings
      && typeof newSettings === 'object'
      && (
        Object.prototype.hasOwnProperty.call(newSettings, 'preferredTorrentAudioLanguages')
        || Object.prototype.hasOwnProperty.call(newSettings, 'preferredTorrentSubtitleLanguages')
        || Object.prototype.hasOwnProperty.call(newSettings, 'defaultAudioLanguage')
      )
    ) {
      searchResultCache.clear();
      dubCheckCache.clear();
    }
    if (
      newSettings
      && typeof newSettings === 'object'
      && (
        Object.prototype.hasOwnProperty.call(newSettings, 'maxConcurrentDownloads')
        || Object.prototype.hasOwnProperty.call(newSettings, 'downloadSpeedLimitMBps')
        || Object.prototype.hasOwnProperty.call(newSettings, 'uploadSpeedLimitMBps')
        || Object.prototype.hasOwnProperty.call(newSettings, 'seedMinutesAfterComplete')
      )
    ) {
      engineApplyLimits();
    }
    return updated;
  });

  ipcMain.handle('browse-folder', async (_event, defaultPath) => {
    const win = mainWindow || BrowserWindow.getFocusedWindow();
    const res = await dialog.showOpenDialog(win || (undefined as any), {
      title: 'Select Anime Folder or Library Root',
      defaultPath: defaultPath || storage.getSettings().defaultLibraryRoot,
      properties: ['openDirectory'],
    });
    if (!res.canceled && res.filePaths.length > 0) {
      return res.filePaths[0];
    }
    return null;
  });

  ipcMain.handle('browse-file', async (_event, options?: { title?: string; defaultPath?: string; extensions?: string[] }) => {
    const win = mainWindow || BrowserWindow.getFocusedWindow();
    const filters =
      options?.extensions && options.extensions.length > 0
        ? [
            { name: 'Allowed Files', extensions: options.extensions },
            { name: 'All Files (*.*)', extensions: ['*'] },
          ]
        : [
            { name: 'Executable Files (*.exe)', extensions: ['exe'] },
            { name: 'All Files (*.*)', extensions: ['*'] },
          ];

    const res = await dialog.showOpenDialog(win || (undefined as any), {
      title: options?.title || 'Select Executable File',
      defaultPath: options?.defaultPath,
      filters,
      properties: ['openFile'],
    });
    if (!res.canceled && res.filePaths.length > 0) {
      return res.filePaths[0];
    }
    return null;
  });

  let activeModelDownloadProcess: ChildProcess | null = null;
  let activeModelDownloadName: string | null = null;
  let activeModelDownloadCancelled = false;

  function isModelDirectoryComplete(dirPath: string): boolean {
    if (!dirPath || !fs.existsSync(dirPath)) return false;
    try {
      // 1. Direct model file in folder (e.g. _models/faster-whisper-small/model.bin)
      const directBin = path.join(dirPath, 'model.bin');
      if (fs.existsSync(directBin) && fs.statSync(directBin).size > 50 * 1024 * 1024) return true;
      const directSafe = path.join(dirPath, 'model.safetensors');
      if (fs.existsSync(directSafe) && fs.statSync(directSafe).size > 50 * 1024 * 1024) return true;

      // 2. HuggingFace cache snapshots (e.g. hub/models--Systran--faster-whisper-small/snapshots/<hash>/model.bin)
      const snapshotsDir = path.join(dirPath, 'snapshots');
      if (fs.existsSync(snapshotsDir)) {
        const hashes = fs.readdirSync(snapshotsDir);
        for (const h of hashes) {
          const snap = path.join(snapshotsDir, h);
          const snapBin = path.join(snap, 'model.bin');
          if (fs.existsSync(snapBin) && fs.statSync(snapBin).size > 50 * 1024 * 1024) return true;
          const snapSafe = path.join(snap, 'model.safetensors');
          if (fs.existsSync(snapSafe) && fs.statSync(snapSafe).size > 50 * 1024 * 1024) return true;
        }
      }
    } catch {}
    return false;
  }

  function safeRemoveDir(targetPath: string): void {
    try {
      fs.rmSync(targetPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (err: any) {
      try {
        const makeWritable = (p: string) => {
          try { fs.chmodSync(p, 0o666); } catch {}
          if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
            for (const item of fs.readdirSync(p)) {
              makeWritable(path.join(p, item));
            }
          }
        };
        makeWritable(targetPath);
        fs.rmSync(targetPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch (innerErr) {
        console.warn(`[safeRemoveDir] Failed to remove ${targetPath}:`, innerErr);
        throw innerErr;
      }
    }
  }

  function matchesModelName(folderName: string, targetModel: string): boolean {
    const normFolder = folderName.toLowerCase();
    const normTarget = targetModel.toLowerCase();

    if (normFolder === normTarget) return true;
    if (normFolder === `faster-whisper-${normTarget}`) return true;

    if (normFolder.startsWith('models--')) {
      const cleaned = normFolder
        .replace(/^models--.*?--/, '')
        .replace(/^faster-whisper-/, '');
      if (cleaned === normTarget) return true;
      if (normFolder.endsWith(`--faster-whisper-${normTarget}`)) return true;
      if (normFolder.endsWith(`--${normTarget}`)) return true;
    }

    const stripped = normFolder.replace(/^faster-whisper-/, '');
    if (stripped === normTarget) return true;

    return false;
  }

  function parseModelDownloadOutput(raw: string): { percent: number | null; text: string } {
    // Strip ANSI escape codes and normalize whitespace
    const clean = raw
      .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
      .replace(/[\r\n]+/g, ' ')
      .trim();

    // 1. Percentage
    const pctMatch = clean.match(/(\d{1,3})%/);
    const percent = pctMatch ? Math.min(100, Math.max(0, parseInt(pctMatch[1], 10))) : null;

    // 2. Transferred / Total (e.g. 57.0M/1.42G)
    const sizeMatch = clean.match(/(\d+(?:\.\d+)?\s*[KMGT]i?B?)\s*\/\s*(\d+(?:\.\d+)?\s*[KMGT]i?B?)/i);

    // 3. Download Speed (e.g. 2.60MB/s)
    const speedMatch = clean.match(/(\d+(?:\.\d+)?\s*[KMGT]i?B?\/s)/i);

    // 4. ETA (e.g. [00:32<08:45])
    const etaMatch = clean.match(/\[(?:[\d:]+)<([\d:]+)/);

    // 5. Model file name (e.g. model.bin, model.safetensors, tokenizer.json)
    const fileMatch = clean.match(/([a-zA-Z0-9_.-]+\.(?:bin|safetensors|json|txt))/i);

    const parts: string[] = [];
    if (fileMatch) parts.push(fileMatch[1]);
    if (sizeMatch) parts.push(`${sizeMatch[1]} / ${sizeMatch[2]}`);
    if (speedMatch) parts.push(speedMatch[1]);
    if (etaMatch) parts.push(`${etaMatch[1]} remaining`);

    const formattedText = parts.length > 0 ? parts.join(' • ') : '';

    return {
      percent,
      text: formattedText || (percent !== null ? `Downloading (${percent}%)...` : 'Downloading model files...'),
    };
  }

  ipcMain.handle('check-binaries', async (_event, paths?: { ffmpegPath?: string; whisperPath?: string; modelName?: string; customModelPath?: string }) => {
    const settings = storage.getSettings();
    let ffmpegPath = paths?.ffmpegPath !== undefined ? paths.ffmpegPath : settings.ffmpegPath;
    let whisperPath = paths?.whisperPath !== undefined ? paths.whisperPath : settings.whisperPath;

    // Auto-fallback to bundled / detected ffmpeg if unconfigured or missing
    if (!ffmpegPath || !fs.existsSync(ffmpegPath)) {
      const detected = autoDetectFfmpegPath(whisperPath);
      if (detected) ffmpegPath = detected;
    }

    const ffmpegExists = Boolean(ffmpegPath && fs.existsSync(ffmpegPath));
    const whisperExists = Boolean(whisperPath && fs.existsSync(whisperPath));

    const modelName = paths?.modelName || settings.whisperModel || 'large-v3-turbo';
    const customModelPath = paths?.customModelPath !== undefined ? paths.customModelPath : settings.customModelPath;

    let modelExists = false;
    let isDefaultModelInstalled = false;
    const installedModels: string[] = [];
    const detectedCustomModels: string[] = [];

    if (whisperExists) {
      const candidateDirs = [
        path.join(path.dirname(whisperPath), '_models'),
        path.join(process.env.USERPROFILE || '', '.cache', 'huggingface', 'hub'),
      ];

      for (const dir of candidateDirs) {
        {
          try {
            const files = await fs.promises.readdir(dir);
            for (const f of files) {
              const fullModelPath = path.join(dir, f);
              if (!isModelDirectoryComplete(fullModelPath)) {
                continue;
              }
              const cleaned = f.replace(/^faster-whisper-/, '').replace(/^models--.*?--/, '');
              if (cleaned) {
                if (!installedModels.includes(cleaned)) {
                  installedModels.push(cleaned);
                }
                if (cleaned.toLowerCase().includes('large-v3-turbo')) {
                  isDefaultModelInstalled = true;
                } else if (!detectedCustomModels.includes(cleaned)) {
                  detectedCustomModels.push(cleaned);
                }
              }
            }
          } catch {}
        }
      }
    }

    if (isDefaultModelInstalled && modelName === 'large-v3-turbo') {
      modelExists = true;
    } else if (installedModels.some((m) => m.toLowerCase().includes(modelName.toLowerCase()))) {
      modelExists = true;
    } else if (customModelPath && fs.existsSync(customModelPath)) {
      modelExists = true;
    }

    // Check custom model path if specified
    let customModelDetectedName: string | null = null;
    if (customModelPath && fs.existsSync(customModelPath)) {
      customModelDetectedName = path.basename(customModelPath).replace(/^faster-whisper-/, '');
    }

    const engineState = getWhisperEngineState();

    return {
      ffmpegExists,
      whisperExists,
      modelExists,
      isDefaultModelInstalled,
      modelName,
      activeModel: modelName,
      installedModels,
      detectedCustomModels,
      customModelPath,
      customModelDetectedName,
      isDownloadingModel: Boolean(activeModelDownloadProcess),
      downloadingModelName: activeModelDownloadName,
      isDownloadingEngine: engineState.isDownloading,
      engineDownloadProgress: engineState,
    };
  });

  ipcMain.handle('download-whisper-model', async (event, modelName?: string) => {
    const targetModel = modelName || 'large-v3-turbo';
    const settings = storage.getSettings();
    const whisperPath = settings.whisperPath || autoDetectWhisperPath();
    if (!whisperPath || !fs.existsSync(whisperPath)) {
      return { success: false, error: 'Faster-Whisper executable not found or not configured.' };
    }

    if (activeModelDownloadProcess) {
      return { success: false, error: 'A model download is already in progress.' };
    }

    const tempDir = app.getPath('temp');
    const dummyWavPath = path.join(tempDir, `kaiko_download_dummy_${Date.now()}.wav`);

    // Create a 0.1s mono 16kHz silence WAV file
    const sampleRate = 16000;
    const numChannels = 1;
    const bytesPerSample = 2;
    const numSamples = 1600;
    const dataSize = numSamples * numChannels * bytesPerSample;
    const buf = Buffer.alloc(44 + dataSize);
    buf.write('RIFF', 0);
    buf.writeUInt32LE(36 + dataSize, 4);
    buf.write('WAVE', 8);
    buf.write('fmt ', 12);
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20); // PCM
    buf.writeUInt16LE(numChannels, 22);
    buf.writeUInt32LE(sampleRate, 24);
    buf.writeUInt32LE(sampleRate * numChannels * bytesPerSample, 28);
    buf.writeUInt16LE(numChannels * bytesPerSample, 32);
    buf.writeUInt16LE(bytesPerSample * 8, 34);
    buf.write('data', 36);
    buf.writeUInt32LE(dataSize, 40);
    fs.writeFileSync(dummyWavPath, buf);

    return new Promise((resolve) => {
      activeModelDownloadName = targetModel;
      activeModelDownloadCancelled = false;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('whisper:model-download-status', { isDownloading: true, modelName: targetModel });
      }

      // '--beep_off' disables the loud system bell on completion
      const args = [dummyWavPath, '--model', targetModel, '--output_dir', tempDir, '--beep_off'];
      const child = spawn(whisperPath, args, { windowsHide: true });
      activeModelDownloadProcess = child;

      const cleanup = () => {
        activeModelDownloadProcess = null;
        activeModelDownloadName = null;
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('whisper:model-download-status', { isDownloading: false, modelName: null });
        }
        try { if (fs.existsSync(dummyWavPath)) fs.unlinkSync(dummyWavPath); } catch {}
        const dummySrt = dummyWavPath.replace(/\.wav$/, '.srt');
        try { if (fs.existsSync(dummySrt)) fs.unlinkSync(dummySrt); } catch {}
      };

      const parseOutput = (data: Buffer) => {
        const text = data.toString('utf-8');
        const parsed = parseModelDownloadOutput(text);
        event.sender.send('whisper:model-download-progress', {
          modelName: targetModel,
          percent: parsed.percent,
          text: parsed.text,
        });
      };

      child.stdout.on('data', parseOutput);
      child.stderr.on('data', parseOutput);

      child.on('close', (code) => {
        const wasCancelled = activeModelDownloadCancelled;
        cleanup();
        activeModelDownloadCancelled = false;

        if (wasCancelled) {
          resolve({ success: false, cancelled: true, error: 'Download cancelled by user' });
          return;
        }

        if (code === 0) {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('whisper:model-download-complete', { modelName: targetModel, success: true });
          }
          try {
            desktopNotifier.showIfBackgrounded({
              title: 'Kaiko — Model Ready',
              body: `Whisper model "${targetModel}" downloaded and ready to use.`,
            });
          } catch {}
          resolve({ success: true, modelName: targetModel });
        } else {
          resolve({ success: false, error: `Download process exited with code ${code}` });
        }
      });

      child.on('error', (err) => {
        const wasCancelled = activeModelDownloadCancelled;
        cleanup();
        activeModelDownloadCancelled = false;

        if (wasCancelled) {
          resolve({ success: false, cancelled: true, error: 'Download cancelled by user' });
        } else {
          resolve({ success: false, error: err.message });
        }
      });
    });
  });

  ipcMain.handle('cancel-whisper-model-download', async () => {
    activeModelDownloadCancelled = true;
    if (activeModelDownloadProcess) {
      try {
        activeModelDownloadProcess.kill();
      } catch {}
      activeModelDownloadProcess = null;
      activeModelDownloadName = null;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('whisper:model-download-status', { isDownloading: false, modelName: null });
      }
      return true;
    }
    return false;
  });

  ipcMain.handle('delete-whisper-model', async (_event, modelName: string) => {
    if (!modelName || typeof modelName !== 'string') {
      return { success: false, error: 'Model name is required' };
    }

    const targetModel = modelName.trim();

    // If this model is currently downloading, abort download first
    if (activeModelDownloadName && activeModelDownloadName.toLowerCase() === targetModel.toLowerCase()) {
      activeModelDownloadCancelled = true;
      if (activeModelDownloadProcess) {
        try {
          activeModelDownloadProcess.kill();
        } catch {}
        activeModelDownloadProcess = null;
        activeModelDownloadName = null;
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('whisper:model-download-status', { isDownloading: false, modelName: null });
      }
    }

    const settings = storage.getSettings();
    const whisperPath = settings.whisperPath || autoDetectWhisperPath();
    const userData = app ? resolveUserDataPath() : path.join(process.env.APPDATA || '', 'Kaiko');

    const candidateDirs = [
      whisperPath ? path.join(path.dirname(whisperPath), '_models') : null,
      path.join(userData, 'bin', 'faster-whisper-xxl', '_models'),
      path.join(process.env.USERPROFILE || process.env.HOME || '', '.cache', 'huggingface', 'hub'),
      process.env.HF_HOME ? path.join(process.env.HF_HOME, 'hub') : null,
      process.env.HUGGINGFACE_HUB_CACHE || null,
    ].filter((d): d is string => Boolean(d && typeof d === 'string'));

    const uniqueDirs = Array.from(new Set(candidateDirs.map((d) => path.resolve(d))));
    let deletedCount = 0;

    for (const dir of uniqueDirs) {
      if (!fs.existsSync(dir)) continue;
      try {
        const files = fs.readdirSync(dir);
        for (const f of files) {
          if (matchesModelName(f, targetModel)) {
            const fullModelPath = path.join(dir, f);
            try {
              safeRemoveDir(fullModelPath);
              deletedCount++;
            } catch (delErr: any) {
              console.warn(`[deleteWhisperModel] Failed to delete ${fullModelPath}:`, delErr?.message || delErr);
            }

            const locksEntry = path.join(dir, '.locks', f);
            if (fs.existsSync(locksEntry)) {
              try {
                safeRemoveDir(locksEntry);
              } catch {}
            }
          }
        }
      } catch (err: any) {
        console.warn(`[deleteWhisperModel] Error scanning directory ${dir}:`, err?.message || err);
      }
    }

    if (settings.customModelPath) {
      const customBase = path.basename(settings.customModelPath);
      if (matchesModelName(customBase, targetModel) || settings.customModelPath === targetModel) {
        storage.updateSettings({ customModelPath: '' });
      }
    }

    if (settings.whisperModel && settings.whisperModel.toLowerCase() === targetModel.toLowerCase()) {
      storage.updateSettings({ whisperModel: 'large-v3-turbo' });
    }

    return { success: true, modelName: targetModel, deletedCount };
  });

  ipcMain.handle('download-whisper-engine', async () => {
    return downloadWhisperEngine();
  });

  ipcMain.handle('cancel-whisper-engine-download', async () => {
    return cancelWhisperEngineDownload();
  });

  ipcMain.handle('delete-whisper-engine', async () => {
    return deleteWhisperEngine();
  });

  ipcMain.handle('get-whisper-engine-download-status', async () => {
    return getWhisperEngineState();
  });

  ipcMain.handle('auto-detect-binaries', async () => {
    const whisperPath = autoDetectWhisperPath();
    const ffmpegPath = autoDetectFfmpegPath(whisperPath);
    return {
      ffmpegPath,
      whisperPath,
    };
  });

  ipcMain.handle('open-external-url', async (_event, url: string) => {
    if (url && (url.startsWith('https://') || url.startsWith('http://'))) {
      await shell.openExternal(url);
      return true;
    }
    return false;
  });

  ipcMain.handle('get-library-cache', async (_event, rootPath?: string | string[]) => {
    const settings = storage.getSettings();
    const roots = Array.isArray(rootPath) && rootPath.length > 0
      ? rootPath
      : typeof rootPath === 'string' && rootPath.trim()
        ? [rootPath.trim()]
        : Array.isArray(settings.libraryFolders) && settings.libraryFolders.length > 0
          ? settings.libraryFolders
          : settings.defaultLibraryRoot ? [settings.defaultLibraryRoot] : [];
    const cached = storage.getLibraryCache(roots);
    if (!cached) return null;
    const port = streamServer.getPort();
    // The local media server chooses its port at runtime, so refresh cached
    // thumbnail URLs without touching any media on the library drive.
    return cached.map((folder) => ({
      ...folder,
      episodes: folder.episodes.map((episode) => ({
        ...episode,
        thumbnailUrl: `http://127.0.0.1:${port}/thumb?file=${encodeURIComponent(episode.filePath)}&type=card${episode.duration ? `&duration=${episode.duration}` : ''}`,
      })),
    }));
  });

  ipcMain.handle('scan-library', async (_event, rootPath?: string | string[]) => {
    return performLibraryScan(rootPath);
  });

  ipcMain.handle('get-folder-episodes', async (_event, folderPath) => {
    if (streamServer.getPort() === 0 && streamServerStartPromise) {
      await streamServerStartPromise;
    }
    return await scanFolderForEpisodes(folderPath, streamServer.getPort());
  });

  ipcMain.handle('check-download-progress', async (_event, filePaths: string[]) => {
    if (!Array.isArray(filePaths) || filePaths.length === 0) return {};
    const results: Record<string, { isDownloading: boolean; downloadProgress?: number }> = {};
    for (const filePath of filePaths) {
      if (!fs.existsSync(filePath)) {
        results[filePath] = { isDownloading: true, downloadProgress: 0 };
        continue;
      }
      try {
        const dir = path.dirname(filePath);
        const filesInDir = new Set(fs.readdirSync(dir).map((f) => f.toLowerCase()));
        const stat = fs.statSync(filePath);
        results[filePath] = checkEpisodeDownloading(filePath, filesInDir, stat);
      } catch {
        results[filePath] = { isDownloading: true };
      }
    }
    return results;
  });

  ipcMain.handle('probe-video', async (_event, filePath) => {
    const settings = storage.getSettings();
    return await probeMkv(filePath, settings.ffmpegPath);
  });

  ipcMain.handle('stop-video-stream', async () => {
    streamServer.stopActiveStreams();
    return { success: true };
  });

  ipcMain.handle('extract-subtitle-track', async (_event, filePath, trackId, trackIndex, isExternal, externalPath, playbackPosSec?: number, forceFull?: boolean) => {
    const settings = storage.getSettings();
    const port = streamServer.getPort();

    if (isExternal && externalPath && fs.existsSync(externalPath)) {
      const content = await fs.promises.readFile(externalPath, 'utf-8');
      const ext = path.extname(externalPath).toLowerCase();
      if (ext === '.ass' || ext === '.ssa') {
        const rawFonts = await extractEmbeddedFonts(filePath, settings.ffmpegPath, port);
        const fonts = filterFontsForAss(content, rawFonts);
        return {
          format: 'ass',
          content,
          fonts,
          port,
          cues: [],
          fontsPending: false,
        };
      }
      return {
        format: 'srt',
        port,
        cues: parseSrt(content),
        fontsPending: false,
      };
    }

    if (trackIndex !== null && trackIndex !== undefined) {
      // Check track codec (probeMkv uses in-memory cache, instant)
      const metadata = await probeMkv(filePath, settings.ffmpegPath);
      const track = metadata.subtitleTracks.find((t) => t.index === trackIndex);
      const isAss = Boolean(track && /ass|ssa/i.test(track.codec || ''));
      const isPgs = Boolean(track && isPgsCodec(track.codec));

      if (track && isUnsupportedBitmapCodec(track.codec)) {
        return {
          format: 'srt',
          port,
          cues: [],
          fontsPending: false,
        };
      }

      if (isPgs) {
        const fullCached = isEmbeddedPgsCached(filePath, trackIndex);
        if (!fullCached && !forceFull && playbackPosSec != null && Number.isFinite(playbackPosSec) && playbackPosSec >= 0) {
          const from = Math.max(0, Math.floor((playbackPosSec - 10) / 120) * 120);
          const duration = 140;
          const win = await extractEmbeddedPgsWindow(filePath, trackIndex, from, duration, settings.ffmpegPath);
          if (win.ok) {
            const cues = win.size > 0 && win.filePath ? registerPgsSupFile(win.filePath, port).cues : [];
            return {
              format: 'pgs',
              port,
              cues,
              fontsPending: false,
              partial: { fromMs: from * 1000, toMs: (from + duration) * 1000 },
            };
          }
        }

        const supPath = await extractEmbeddedPgs(filePath, trackIndex, settings.ffmpegPath);
        const cues = supPath ? registerPgsSupFile(supPath, port).cues : [];
        return {
          format: 'pgs',
          port,
          cues,
          fontsPending: false,
        };
      }

      if (isAss) {
        const fullCached = isEmbeddedAssCached(filePath, trackIndex);
        // WINDOW FAST PATH: a full-track extraction streams the whole MKV
        // through ffmpeg (15-40s on large files on an HDD). When the player
        // tells us its playback position, extract only a ~2-minute slice
        // around it first (one indexed seek + -copyts) so subtitles appear
        // in 0.2-2s, while the full extraction continues in the background;
        // the renderer re-requests with forceFull to swap.
        if (!fullCached && !forceFull && playbackPosSec != null && Number.isFinite(playbackPosSec) && playbackPosSec >= 0) {
          const from = Math.max(0, Math.floor((playbackPosSec - 10) / 120) * 120);
          const duration = 140;
          const win = await extractEmbeddedAssWindow(filePath, trackIndex, from, duration, settings.ffmpegPath);
          if (win.ok) {
            return {
              format: 'ass',
              content: win.content,
              fonts: getCachedFolderFonts(getFolderHash(filePath), port),
              port,
              cues: [],
              fontsPending: false,
              partial: { fromMs: from * 1000, toMs: (from + duration) * 1000 },
            };
          }
        }
      } else {
        const fullCached = isEmbeddedSubtitleCached(filePath, trackIndex);
        if (!fullCached && !forceFull && playbackPosSec != null && Number.isFinite(playbackPosSec) && playbackPosSec >= 0) {
          const from = Math.max(0, Math.floor((playbackPosSec - 10) / 120) * 120);
          const duration = 140;
          const win = await extractEmbeddedSubtitleWindow(filePath, trackIndex, from, duration, settings.ffmpegPath);
          if (win.ok) {
            return {
              format: 'srt',
              port,
              cues: win.content ? parseSrt(win.content) : [],
              fontsPending: false,
              partial: { fromMs: from * 1000, toMs: (from + duration) * 1000 },
            };
          }
        }
      }

      if (isAss) {
        const folderHash = getFolderHash(filePath);
        const cachedFonts = getCachedFolderFonts(folderHash, port);
        const assContentPromise = extractEmbeddedAss(filePath, trackIndex, settings.ffmpegPath);

        // Fast path 1: Folder fonts are already cached! (0 ms font delay)
        if (cachedFonts.length > 0) {
          const assContent = await assContentPromise;
          const fonts = filterFontsForAss(assContent, cachedFonts);
          return {
            format: 'ass',
            content: assContent,
            fonts,
            port,
            cues: [],
            fontsPending: false,
          };
        }

        // Fast path 2: File has no font attachments
        if (metadata.hasFontAttachments === false) {
          const assContent = await assContentPromise;
          return {
            format: 'ass',
            content: assContent,
            fonts: [],
            port,
            cues: [],
            fontsPending: false,
          };
        }

        // Slow path: First time opening this release without cache
        const fontsPromise = extractEmbeddedFonts(filePath, settings.ffmpegPath, port);

        // Race font extraction with a fast 150ms deadline
        const fontRace = await Promise.race([
          fontsPromise.then((rawFonts) => ({ done: true as const, rawFonts })),
          new Promise<{ done: false }>((resolve) => setTimeout(() => resolve({ done: false }), 150)),
        ]);

        const assContent = await assContentPromise;

        if (fontRace.done) {
          const fonts = filterFontsForAss(assContent, fontRace.rawFonts);
          return {
            format: 'ass',
            content: assContent,
            fonts,
            port,
            cues: [],
            fontsPending: false,
          };
        }

        // Two-phase: return ASS content now so video and subtitles start immediately!
        // When fonts finish, send IPC event 'subtitles:fonts-ready' to enhance styling in place
        fontsPromise
          .then((rawFonts) => {
            const fonts = filterFontsForAss(assContent, rawFonts);
            if (fonts.length > 0) {
              for (const win of BrowserWindow.getAllWindows()) {
                if (!win.isDestroyed()) {
                  win.webContents.send('subtitles:fonts-ready', { filePath, trackIndex, fonts });
                }
              }
            }
          })
          .catch(() => {});

        return {
          format: 'ass',
          content: assContent,
          fonts: [],
          port,
          cues: [],
          fontsPending: true,
        };
      } else {
        const content = await extractEmbeddedSubtitle(filePath, trackIndex, settings.ffmpegPath);
        return {
          format: 'srt',
          port,
          cues: parseSrt(content),
          fontsPending: false,
        };
      }
    }

    return {
      format: 'srt',
      port,
      cues: [],
      fontsPending: false,
    };
  });

  ipcMain.handle('subtitles:warm', async (_event, filePath: string) => {
    if (!filePath || typeof filePath !== 'string' || !fs.existsSync(filePath)) {
      return { success: false };
    }
    const settings = storage.getSettings();
    const port = streamServer.getPort();
    try {
      const metadata = await probeMkv(filePath, settings.ffmpegPath);
      if (!metadata || !metadata.subtitleTracks) return { success: false };

      const mainTrack =
        metadata.subtitleTracks.find((s) => !s.isSigns && (s.language === 'eng' || s.language === 'en')) ||
        metadata.subtitleTracks.find((s) => s.type === 'embedded');

      if (mainTrack && mainTrack.index !== null) {
        const isAss = /ass|ssa/i.test(mainTrack.codec || '');
        if (isAss) {
          await Promise.all([
            extractEmbeddedAss(filePath, mainTrack.index, settings.ffmpegPath),
            metadata.hasFontAttachments !== false
              ? extractEmbeddedFonts(filePath, settings.ffmpegPath, port)
              : Promise.resolve([]),
          ]);
        }
      }
      return { success: true };
    } catch {
      return { success: false };
    }
  });

  ipcMain.handle('subtitles:extract-signs-from-embedded', async (_event, params: { filePath?: string; trackIndex?: number }) => {
    if (!params?.filePath || typeof params.filePath !== 'string' || typeof params.trackIndex !== 'number') {
      return { success: false, error: 'Invalid subtitle extraction parameters.' };
    }
    return extractSignsFromEmbeddedAssTrack({
      filePath: params.filePath,
      trackIndex: params.trackIndex,
    });
  });

  ipcMain.handle('subtitles:search-online', async (_event, params: {
    filePath?: string;
    folderPath?: string;
    animeTitle?: string;
    anilistId?: number | null;
    mode?: 'signs' | 'all';
    queryOverride?: string;
  }) => {
    if (!params?.filePath || typeof params.filePath !== 'string') {
      return {
        results: [],
        reports: [],
        resolvedIds: { anilistId: null, imdbId: null, tvdbId: null },
        episodeNumber: null,
        seasonNumber: null,
        queryUsed: params?.animeTitle || '',
      };
    }
    return searchOnlineSubtitles({
      filePath: params.filePath,
      folderPath: params.folderPath,
      animeTitle: params.animeTitle,
      anilistId: params.anilistId ?? null,
      mode: params.mode === 'all' ? 'all' : 'signs',
      queryOverride: params.queryOverride,
    });
  });

  ipcMain.handle('subtitles:download-online', async (_event, params: {
    filePath?: string;
    result?: any;
    targetMode?: 'signs' | 'main';
    extractSignsOnly?: boolean;
  }) => {
    if (!params?.filePath || typeof params.filePath !== 'string' || !params?.result) {
      return { success: false, error: 'Invalid subtitle download parameters.' };
    }
    return downloadAndSaveOnlineSubtitle({
      filePath: params.filePath,
      result: params.result,
      targetMode: params.targetMode === 'main' ? 'main' : 'signs',
      extractSignsOnly: params.extractSignsOnly,
    });
  });

  ipcMain.handle('save-playback-progress', async (_event, progress: PlaybackProgress) => {
    storage.savePlaybackProgress(progress);
    scheduleBackupSync();
  });

  ipcMain.handle('get-all-playback-progress', async () => {
    return storage.getAllPlaybackProgress();
  });

  ipcMain.handle('get-season-preference', async (_event, folderPath: string) => {
    return storage.getSeasonPreference(folderPath);
  });

  ipcMain.handle('save-season-preference', async (_event, folderPath: string, pref: SeasonPreference) => {
    storage.saveSeasonPreference(folderPath, pref);
  });

  ipcMain.handle('get-stream-url', async (_event, filePath: string, audioTrackIndex: number, startTime: number) => {
    // FFmpeg already seeks to the closest preceding keyframe when the stream
    // starts. Spawning a second FFmpeg process to probe that keyframe made
    // every button/timeline seek wait on disk and often returned bad PTS math.
    const actualStartTime = Math.max(0, Number.isFinite(startTime) ? startTime : 0);
    const port = streamServer.getPort();
    // Pass the keyframe-aligned actualStartTime to the server, not the raw startTime.
    // This ensures FFmpeg seeks to the exact same keyframe that actualStartTime represents,
    // preventing timestamp misalignment between the stream and the UI.
    const url = `http://127.0.0.1:${port}/stream?file=${encodeURIComponent(filePath)}&audioTrack=${audioTrackIndex}&startTime=${actualStartTime}&_t=${Date.now()}`;
    return {
      url,
      actualStartTime,
    };
  });

  ipcMain.handle('get-thumbnail-url', async (_event, filePath: string, time: number) => {
    const port = streamServer.getPort();
    return `http://127.0.0.1:${port}/thumb?file=${encodeURIComponent(filePath)}&time=${time}`;
  });

  ipcMain.handle('get-aniskip-times', async (_event, seriesName: string, episodeNum: number, duration: number, options?: { anilistId?: number | null; season?: number | null }) => {
    return await fetchAniSkipTimes(seriesName, episodeNum, duration, options);
  });

  ipcMain.handle('start-whisper-season', async (_event, folderPath: string, audioTrackNum: number, skipExistingSrt: boolean, options?: any) => {
    if (!mainWindow) return { success: false, error: 'No main window' };
    if (activeModelDownloadProcess) {
      return {
        success: false,
        error: `Cannot start subtitle generation: model "${activeModelDownloadName || 'download'}" is currently downloading. Please wait for the download to finish.`,
      };
    }
    return await whisperManager.startQueue(folderPath, audioTrackNum, skipExistingSrt, mainWindow, options);
  });

  ipcMain.handle('cancel-whisper', async () => {
    whisperManager.cancel();
  });

  ipcMain.handle('get-whisper-status', async () => {
    return whisperManager.getStatus();
  });

  ipcMain.handle('get-anime-characters', async (_event, title: string, anilistId?: number) => {
    if (anilistId && Number.isFinite(anilistId) && anilistId > 0) {
      const byId = await queryAnimeCharacters(anilistId);
      if (byId && byId.characters.length > 0) return byId;
    }
    if (title && title.trim()) {
      const byTitle = await queryAnimeCharacters(title.trim());
      if (byTitle && byTitle.characters.length > 0) return byTitle;

      // Fallback: strip season indicators like "(Season 2)" or "2nd Season" and search base series title
      const baseTitle = title
        .replace(/\s*\([^)]*season[^)]*\)/i, '')
        .replace(/\s+\d+(st|nd|rd|th)?\s+season/i, '')
        .replace(/\s+s\d+/i, '')
        .trim();
      if (baseTitle && baseTitle.toLowerCase() !== title.trim().toLowerCase()) {
        const byBase = await queryAnimeCharacters(baseTitle);
        if (byBase && byBase.characters.length > 0) return byBase;
      }
    }
    return null;
  });

  ipcMain.handle('open-folder', async (_event, folderPath: string) => {
    shell.openPath(folderPath);
  });

  ipcMain.handle('set-fullscreen', async (_event, fullscreen: boolean) => {
    if (!mainWindow) return false;
    mainWindow.setFullScreen(fullscreen);
    if (!fullscreen) {
      mainWindow.maximize();
    }
    return mainWindow.isFullScreen();
  });

  ipcMain.handle('is-fullscreen', async () => {
    return mainWindow ? mainWindow.isFullScreen() : false;
  });

  // ---- Catalog & Metadata Service (global AniList catalog + remote episode lists) ----
  ipcMain.handle('catalog:trending', async () => {
    return getTrending();
  });

  ipcMain.handle('catalog:season', async () => {
    return getPopularSeason();
  });

  ipcMain.handle('catalog:just-aired', async () => {
    return getJustAired();
  });

  ipcMain.handle('catalog:all-time', async () => {
    return getAllTimePopular();
  });

  ipcMain.handle('catalog:genre-picks', async () => {
    return getGenrePicks();
  });

  ipcMain.handle('catalog:airing-schedule', async (_event, weekOffset?: number) => {
    return getAiringSchedule(Number.isFinite(weekOffset) ? Number(weekOffset) : 0);
  });

  ipcMain.handle('catalog:recommendations', async (_event, seeds?: number[]) => {
    // Personal seed = titles the user is watching or has completed in their local user library.
    const librarySeeds = Object.values(userLibrary.getAll())
      .filter((e) => (e.status === 'watching' || e.status === 'completed') && e.anilistId < MAL_ONLY_ANILIST_ID_BASE)
      .map((e) => e.anilistId);
    const effectiveSeeds = Array.isArray(seeds) && seeds.length > 0 ? seeds : librarySeeds;
    if (effectiveSeeds.length === 0) return [];
    return getRecommendations(effectiveSeeds);
  });

  ipcMain.handle('catalog:search', async (_event, query: string) => {
    return searchCatalog(query);
  });

  ipcMain.handle('catalog:search-studios', async (_event, query: string) => {
    return searchStudios(typeof query === 'string' ? query : '');
  });

  ipcMain.handle('catalog:discover', async (_event, params: DiscoverCatalogParams) => {
    const librarySeeds = Object.values(userLibrary.getAll())
      .filter((entry) => (entry.status === 'watching' || entry.status === 'completed') && entry.anilistId < MAL_ONLY_ANILIST_ID_BASE)
      .map((entry) => entry.anilistId);
    return getDiscoverCatalog(params, librarySeeds);
  });

  ipcMain.handle('catalog:details', async (_event, anilistId: number) => {
    return getCatalogDetails(anilistId);
  });

  ipcMain.handle('catalog:trailer', async (_event, params: { anilistId?: number | null; idMal?: number | null; title?: string | null }) => {
    return getAnimeTrailer(params || {});
  });

  ipcMain.handle('server:trailer-embed-url', async (_event, trailer: { id: string; site?: string }) => {
    if (streamServer.getPort() === 0 && streamServerStartPromise) {
      await streamServerStartPromise;
    }
    const port = streamServer.getPort();
    if (!port || !trailer?.id) return '';
    return `http://127.0.0.1:${port}/trailer?id=${encodeURIComponent(trailer.id)}&site=${encodeURIComponent(trailer.site || 'youtube')}`;
  });

  ipcMain.handle('catalog:franchise', async (_event, anilistId: number) => {
    return getCatalogFranchise(anilistId);
  });

  ipcMain.handle('catalog:franchise-season', async (_event, anilistId: number) => {
    return getCatalogFranchiseSeasons(anilistId);
  });

  ipcMain.handle('metadata:remote-episodes', async (_event, anilistId: number) => {
    return fetchRemoteEpisodes(anilistId);
  });

  ipcMain.handle('metadata:hero-banners-cache', async () => {
    return readCachedHeroBanners();
  });

  ipcMain.handle('metadata:hero-banner-save', async (_event, anilistId: number, bannerUrl: string) => {
    saveCachedHeroBanner(anilistId, bannerUrl);
  });

  ipcMain.handle('metadata:hero-banner-sources', async (_event, anilistId: number) => {
    return getFastHeroBannerSources(anilistId);
  });

  // The episodes pipeline pushes progressive payloads: the first usable
  // snapshot arrives within ~1 s, retries/Kitsu pages push further updates.
  setRemoteEpisodesUpdateListener((anilistId, result) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('metadata:remote-episodes-updated', anilistId, result);
    }
  });

  setCatalogUpdatedListener((event) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('catalog:updated', event);
    }
  });

  // Hover-prefetch: warm the pipeline while the cursor rests on a card.
  // Dwell + sliding-window budget live in the renderer; here fresh-cache skips,
  // in-flight caps (at most 1 concurrent speculative warm), and spacing guards
  // keep rapid cursor sweeps from ever flooding IPC or upstream APIs.
  let lastWarmStartedAt = 0;
  let episodesWarmInFlight = false;
  ipcMain.on('metadata:remote-episodes-warm', (_event, anilistId: number) => {
    const id = Math.trunc(Number(anilistId));
    if (!Number.isFinite(id) || id <= 0) return;
    if (isAniZipCacheFresh(id)) return;
    if (episodesWarmInFlight) return;
    const now = Date.now();
    if (now - lastWarmStartedAt < 900) return;
    lastWarmStartedAt = now;
    episodesWarmInFlight = true;
    void fetchRemoteEpisodes(id)
      .catch(() => {})
      .finally(() => {
        episodesWarmInFlight = false;
      });
  });

  let lastDetailsWarmStartedAt = 0;
  let detailsWarmInFlight = false;
  ipcMain.on('catalog:details-warm', (_event, anilistId: number) => {
    const id = Math.trunc(Number(anilistId));
    if (!Number.isFinite(id) || id <= 0) return;
    if (isCatalogDetailsCached(id)) return;
    if (detailsWarmInFlight) return;
    const now = Date.now();
    if (now - lastDetailsWarmStartedAt < 1000) return;
    lastDetailsWarmStartedAt = now;
    detailsWarmInFlight = true;
    void getCatalogDetails(id, { priority: 'low' })
      .catch(() => {})
      .finally(() => {
        detailsWarmInFlight = false;
      });
  });

  const fribbWarmTimer = setTimeout(() => void warmFribbIndex(), 500);
  fribbWarmTimer.unref?.();

  onFribbIndexReady(() => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('metadata:fribb-ready');
    }
  });

  // ---- User Library (watching/completed/planning/dropped statuses + scores) ----
  ipcMain.handle('user-library:get-all', async () => {
    return userLibrary.getAll();
  });

  ipcMain.handle('user-library:set-status', async (_event, anilistId: number, idMal: number | null, titleSnapshot: string, status: UserListStatus, posterUrl?: string | null, totalEpisodes?: number | null) => {
    return userLibrary.setStatus(anilistId, idMal, titleSnapshot, status, posterUrl, totalEpisodes);
  });

  ipcMain.handle('user-library:remove', async (_event, anilistId: number) => {
    return userLibrary.remove(anilistId);
  });

  ipcMain.handle('user-library:set-score', async (_event, anilistId: number, score: number | null) => {
    return userLibrary.setScore(anilistId, score);
  });

  ipcMain.handle('user-library:set-progress', async (_event, anilistId: number, progress: number) => {
    return userLibrary.setProgress(anilistId, progress);
  });

  // ---- Library storage management (explicit user-driven deletion, no auto-cleanup) ----
  ipcMain.handle('library:storage-overview', async () => {
    const settings = storage.getSettings();
    const roots = Array.isArray(settings.libraryFolders) ? settings.libraryFolders : [];
    return computeStorageOverview(roots);
  });

  ipcMain.handle('library:folders-disk-space', async (_event, folderPaths?: string[]) => {
    const settings = storage.getSettings();
    const targets = Array.isArray(folderPaths) && folderPaths.length > 0
      ? folderPaths
      : (Array.isArray(settings.libraryFolders) ? settings.libraryFolders : []);
    return computeFoldersDiskSpace(targets);
  });

  ipcMain.handle('library:disk-usage', async (_event, folderPath: string) => {
    return computeDiskUsage(folderPath);
  });

  ipcMain.handle('library:delete-anime', async (_event, folderPath: string) => {
    const settings = storage.getSettings();
    const roots = Array.isArray(settings.libraryFolders) ? settings.libraryFolders : [];
    return deleteAnime(folderPath, { allowedRoots: roots });
  });

  ipcMain.handle('library:delete-episodes', async (_event, filePaths: string[]) => {
    const settings = storage.getSettings();
    const roots = Array.isArray(settings.libraryFolders) ? settings.libraryFolders : [];
    return deleteEpisodes(filePaths, { allowedRoots: roots });
  });

  // ---- Documents backup (Documents/AnimeCenter/user_library_backup.json) ----
  ipcMain.handle('backup:status', async () => {
    return getBackupStatus();
  });

  ipcMain.handle('backup:export-now', async () => {
    return syncBackupNow();
  });

  ipcMain.handle('backup:detect-restore', async () => {
    return detectRestoreState();
  });

  ipcMain.handle('backup:restore', async () => {
    return restoreFromBackup();
  });

  // ---- Watchlist export/import (AnimeCenter JSON + MAL XML) ----
  ipcMain.handle('browse-save-file', async (_event, options?: { title?: string; defaultPath?: string; extensions?: string[] }) => {
    const win = mainWindow || BrowserWindow.getFocusedWindow();
    const filters =
      options?.extensions && options.extensions.length > 0
        ? [
            { name: 'Allowed Files', extensions: options.extensions },
            { name: 'All Files (*.*)', extensions: ['*'] },
          ]
        : [{ name: 'All Files (*.*)', extensions: ['*'] }];
    const res = await dialog.showSaveDialog(win || (undefined as any), {
      title: options?.title || 'Save File',
      defaultPath: options?.defaultPath,
      filters,
    });
    if (!res.canceled && res.filePath) {
      return res.filePath;
    }
    return null;
  });

  ipcMain.handle('watchlist:export', async (_event, format: 'json' | 'mal-xml', filePath: string) => {
    return exportWatchlist(format, filePath);
  });

  ipcMain.handle('watchlist:import', async (_event, filePath: string) => {
    return importWatchlist(filePath);
  });

  // ---- P2P / BitTorrent (BYOC — user-provided indexers, engine opt-in only) ----
  ipcMain.handle('p2p:get-state', async () => {
    return engineGetState();
  });

  ipcMain.handle('p2p:accept-consent', async () => {
    storage.updateSettings({ p2pConsentAcceptedAt: Date.now() });
    return engineGetState();
  });

  ipcMain.handle('p2p:enable', async () => {
    // Persist the opt-in so the engine's settings gate (enableP2P + consent) passes
    storage.updateSettings({ enableP2P: true });
    return engineSetEnabled(true);
  });

  ipcMain.handle('p2p:disable', async () => {
    storage.updateSettings({ enableP2P: false });
    return engineSetEnabled(false);
  });

  interface P2pSearchParams {
    title: string;
    aliases?: string[];
    anilistId?: number | null;
    season?: number | null;
    part?: number | null;
    episode?: number | null;
    episodeCount?: number | null;
    episodeDurationMinutes?: number | null;
    mediaFormat?: string | null;
    queryOverride?: string;
    franchiseSeasons?: { season: number; titles: string[] }[] | null;
  }

  async function performReleaseSearch(params: P2pSearchParams): Promise<ReleaseSearchResponse> {
    const settings = storage.getSettings();
    const providers = (Array.isArray(settings.rssProviders) ? settings.rssProviders : []).filter((p) => p.enabled);
    if (providers.length === 0) return { results: [], reports: [], queries: [] };
    const title = params && typeof params.title === 'string' ? params.title : '';
    const titlePart = explicitReleasePart(title);
    const requestedPart = Number.isInteger(params?.part) && Number(params.part) > 0 ? Number(params.part) : titlePart;
    // Build the query set: manual override wins; otherwise the sanitized
    // primary title plus romaji/english aliases (max 3 queries). Romaji and
    // English titles carry most Nyaa releases, so CJK aliases sort below them
    // and the 3-query cap can never drop the main title.
    const override = params && typeof params.queryOverride === 'string' ? params.queryOverride : '';
    const isCjk = (value: string) => /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/.test(value);
    const rawCandidates = override.trim()
      ? [override]
      : [title, ...(Array.isArray(params?.aliases) ? (params.aliases as string[]) : [])];
    const candidates = override.trim()
      ? rawCandidates
      : [
          ...rawCandidates.filter((value) => !!value && !isCjk(value)),
          ...rawCandidates.filter((value) => !!value && isCjk(value)),
        ];
    const queries: string[] = [];
    for (const candidate of candidates) {
      const sanitized = sanitizeSearchQuery(candidate || '');
      if (sanitized && !queries.includes(sanitized)) queries.push(sanitized);
      if (queries.length >= 3) break;
    }
    if (queries.length === 0) return { results: [], reports: [], queries: [] };
    const excludedShortTitles = Array.isArray(params?.franchiseSeasons)
      ? params.franchiseSeasons.flatMap((entry) => entry.titles || [])
      : [];
    const shortenedCandidates = override.trim()
      ? []
      : deriveShortenedTitleQueries([title, ...(Array.isArray(params?.aliases) ? (params.aliases as string[]) : [])], excludedShortTitles);
    const refs = [title, ...(Array.isArray(params?.aliases) ? (params.aliases as string[]) : []), ...shortenedCandidates];
    const withRelevance = (list: ReleaseSearchResult[]) =>
      list.map((release) => ({ ...release, titleRelevance: computeTitleRelevance(release.title, refs) }));

    const preferredAudioLanguages = settings.preferredTorrentAudioLanguages ?? ['en'];
    const preferredSubtitleLanguages = settings.preferredTorrentSubtitleLanguages ?? ['en'];

    // Short-lived cache: draining a season queue fires one search per episode,
    // and provider fetches + description inspections are the expensive part
    // (they are episode-independent). Ranking and episode-dependent filters
    // re-run per request below.
    const cacheKey = `${queries.join(' || ')} ## ${preferredAudioLanguages.join(',')}|${preferredSubtitleLanguages.join(',')}`;
    let cached: { inspected: ReleaseSearchResult[]; reports: ProviderReport[]; executedQueries: string[]; fetchedAt: number } | undefined = searchResultCache.get(cacheKey);
    // Never serve a failed attempt from cache (e.g. every provider timed out
    // because the network was down): a retry must re-attempt the providers.
    if (cached?.reports.some((report) => !report.ok)) cached = undefined;
    if (!cached || Date.now() - cached.fetchedAt > SEARCH_CACHE_TTL_MS) {
      // Search every query across all enabled providers in PARALLEL — the
      // queries are independent and indexers like Nyaa routinely serve 504s on
      // broad ones, so sequential fetching stacks full 12 s timeouts and the
      // automatic picker would wait for every slow query before returning.
      // searchProviders never rejects (per-provider failures become reports),
      // but allSettled keeps one unexpected rejection from losing everything.
      // Merging stays in query order so dedupe priority (earlier query wins)
      // is identical to the sequential version.
      const runProviderBatch = (batchQueries: string[]) =>
        Promise.allSettled(batchQueries.map((query) => searchProviders(providers, {
          query,
          season: params?.season ?? null,
          part: requestedPart,
          episode: params?.episode ?? null,
        })));
      const allResults: ReleaseSearchResult[] = [];
      const attemptReports: ProviderReport[] = [];
      const seen = new Set<string>();
      const collectSettled = (settledList: PromiseSettledResult<{ results: ReleaseSearchResult[]; reports: ProviderReport[] }>[]): ReleaseSearchResult[] => {
        const added: ReleaseSearchResult[] = [];
        for (const settled of settledList) {
          if (settled.status !== 'fulfilled') continue;
          const { results, reports } = settled.value;
          for (const result of results) {
            const key = result.infoHash || extractInfoHash(result.downloadUrl) || `${result.title.toLowerCase()}|${result.sizeBytes ?? ''}`;
            if (seen.has(key)) continue;
            seen.add(key);
            allResults.push(result);
            added.push(result);
          }
          attemptReports.push(...reports);
        }
        return added;
      };

      const executedQueries = [...queries];
      collectSettled(await runProviderBatch(queries));

      // Phase 2 fallback: when full subtitle-heavy titles return 0 items across
      // all queries, retry up to 2 sanitized shortened candidates automatically.
      if (!override.trim() && allResults.length === 0 && shortenedCandidates.length > 0) {
        const fallbackQueries: string[] = [];
        for (const candidate of shortenedCandidates) {
          const sanitized = sanitizeSearchQuery(candidate);
          if (sanitized && !executedQueries.includes(sanitized) && !fallbackQueries.includes(sanitized)) {
            fallbackQueries.push(sanitized);
          }
          if (fallbackQueries.length >= 2) break;
        }
        if (fallbackQueries.length > 0) {
          collectSettled(await runProviderBatch(fallbackQueries));
          executedQueries.push(...fallbackQueries);
        }
      }

      // Wrong-show results (titleRelevance 'none') are dropped BEFORE the
      // description inspection so its request budget is spent on the right
      // show only.
      const relevant = withRelevance(rankReleasesForEpisode(allResults, {
        animeTitle: title,
        season: params?.season ?? null,
        part: requestedPart,
        episode: params?.episode ?? null,
        preferredAudioLanguages,
        preferredSubtitleLanguages,
      })).filter((release) => release.titleRelevance !== 'none');
      // Feed metadata is frequently incomplete. Inspect the strongest candidates
      // before ranking so automatic mode cannot mistake an unknown track list for
      // a confirmed dub/sub release or miss Multi-Audio track lists.
      let inspectedResults = await inspectReleaseResults(relevant, providers, 40, {
        preferredAudioLanguages,
        preferredSubtitleLanguages,
      });

      // Phase 2 language fallback: if Phase 1 yielded no compatible release
      // matching the user's preferred languages, issue targeted Multi-Audio /
      // language-tagged queries to surface buried releases.
      const anyInitialProviderOk = attemptReports.some((report) => report.ok);
      if (
        !override.trim()
        && anyInitialProviderOk
        && (preferredAudioLanguages.length > 0 || preferredSubtitleLanguages.length > 0)
      ) {
        const hasPreferredMatch = inspectedResults.some((release) => {
          if (
            isExplicitPartMismatch(release, requestedPart)
            || isExplicitSeasonMismatch(release, params?.season, title, params?.franchiseSeasons)
            || isFranchiseSeasonTitleMismatch(release, params?.season, params?.franchiseSeasons)
            || isExplicitSpinoffOrSpecialMismatch(release, refs, params?.mediaFormat)
          ) {
            return false;
          }
          return matchesReleaseLanguagePreferences(
            classifyRelease(release.title, release.description),
            preferredAudioLanguages,
            preferredSubtitleLanguages,
          );
        });
        if (!hasPreferredMatch) {
          const langFallbackQueries = buildLanguageFallbackQueries(
            queries[0],
            preferredAudioLanguages,
            preferredSubtitleLanguages,
          ).filter((q) => !executedQueries.includes(q));
          if (langFallbackQueries.length > 0) {
            const addedFromLang = collectSettled(await runProviderBatch(langFallbackQueries));
            executedQueries.push(...langFallbackQueries);
            if (addedFromLang.length > 0) {
              const relevantAdded = withRelevance(rankReleasesForEpisode(addedFromLang, {
                animeTitle: title,
                season: params?.season ?? null,
                part: requestedPart,
                episode: params?.episode ?? null,
                preferredAudioLanguages,
                preferredSubtitleLanguages,
              })).filter((release) => release.titleRelevance !== 'none');
              if (relevantAdded.length > 0) {
                const inspectedAdded = await inspectReleaseResults(relevantAdded, providers, 20, {
                  preferredAudioLanguages,
                  preferredSubtitleLanguages,
                });
                inspectedResults = [...inspectedResults, ...inspectedAdded];
              }
            }
          }
        }
      }

      // One report per provider across queries: an ok report wins, otherwise keep the first error.
      const reportByProvider = new Map<string, ProviderReport>();
      for (const report of attemptReports) {
        const existing = reportByProvider.get(report.providerId);
        if (!existing || (!existing.ok && report.ok)) reportByProvider.set(report.providerId, report);
      }
      const mergedReports = [...reportByProvider.values()];
      const hadProviderFailure = mergedReports.some((report) => !report.ok);
      // Cache only usable attempts. A failed search (all providers timed out
      // / offline / 5xx with nothing found) stays uncached so the next attempt
      // re-queries the providers instead of replaying the error.
      const cacheable = !hadProviderFailure || inspectedResults.length > 0;
      if (cacheable) {
        cached = { inspected: inspectedResults, reports: mergedReports, executedQueries, fetchedAt: Date.now() };
        searchResultCache.set(cacheKey, cached);
        if (searchResultCache.size > 24) {
          const oldest = [...searchResultCache.entries()].sort((a, b) => a[1].fetchedAt - b[1].fetchedAt)[0];
          if (oldest) searchResultCache.delete(oldest[0]);
        }
      } else {
        cached = { inspected: inspectedResults, reports: mergedReports, executedQueries, fetchedAt: Date.now() };
      }
    }
    // Per-request ranking of the cached inspected set for THIS episode, then
    // the episode-dependent filter (explicit wrong-episode titles).
    const ranked = withRelevance(rankReleasesForEpisode(cached.inspected, {
      animeTitle: title,
      season: params?.season ?? null,
      part: requestedPart,
      episode: params?.episode ?? null,
      preferredAudioLanguages,
      preferredSubtitleLanguages,
    }));
    const compatible = ranked.filter((release) =>
      !isExplicitPartMismatch(release, requestedPart) &&
      !isExplicitSeasonMismatch(release, params?.season, title, params?.franchiseSeasons) &&
      // Manual query overrides are the user's explicit intent — the franchise
      // title filter only guards the automatic title/alias searches.
      (!!override.trim() || !isFranchiseSeasonTitleMismatch(release, params?.season, params?.franchiseSeasons)) &&
      (!!override.trim() || !isExplicitSpinoffOrSpecialMismatch(release, refs, params?.mediaFormat)) &&
      (params?.episode == null || !isExplicitEpisodeMismatch(release, params.episode, params?.mediaFormat))
    );
    console.log(`[P2P] search "${cached.executedQueries.join('" / "')}" -> ${compatible.length} compatible results (${ranked.length - compatible.length} wrong-part/episode result(s) skipped)`);
    const annotated = compatible.map((release) => ({
      ...release,
      sizeWarning: params?.episode != null
        ? getEpisodeReleaseSizeWarning(release.sizeBytes, params?.episodeDurationMinutes, release.title)
        : null,
    }));
    const results = [
      ...annotated.filter((release) => !release.sizeWarning),
      ...annotated.filter((release) => !!release.sizeWarning),
    ];
    return {
      results,
      reports: cached.reports,
      queries: cached.executedQueries,
      skippedWrongEpisodeCount: ranked.length - compatible.length,
    };
  }

  ipcMain.handle('p2p:search', async (_event, params: P2pSearchParams) => {
    return performReleaseSearch(params);
  });

  ipcMain.handle('p2p:check-dub', async (_event, params: {
    title: string;
    aliases?: string[];
    anilistId?: number | null;
    season?: number | null;
    episodeCount?: number | null;
    mediaFormat?: string | null;
    franchiseSeasons?: { season: number; titles: string[] }[] | null;
    catalogDubLanguages?: string[] | null;
  }): Promise<DubAvailabilityResult> => {
    const settings = storage.getSettings();
    const audioPrefs = Array.isArray(settings.preferredTorrentAudioLanguages) ? settings.preferredTorrentAudioLanguages : [];
    const prefNonJa = audioPrefs.find((c) => typeof c === 'string' && !['ja', 'jpn', 'jp'].includes(c.trim().toLowerCase()));
    const defaultAudio = typeof settings.defaultAudioLanguage === 'string' ? settings.defaultAudioLanguage.trim().toLowerCase() : '';
    const targetLanguage = prefNonJa
      ? prefNonJa.trim().toLowerCase().slice(0, 2)
      : defaultAudio && !['auto', 'original', 'ja', 'jpn', 'jp'].includes(defaultAudio)
        ? defaultAudio.slice(0, 2)
        : 'en';
    const targetLanguageLabel = getTorrentLanguageLabel(targetLanguage as TorrentLanguageCode);

    const enabledProviders = (Array.isArray(settings.rssProviders) ? settings.rssProviders : []).filter((p) => p.enabled);
    const cacheKey = [
      params?.anilistId ?? '',
      (params?.title || '').trim().toLowerCase(),
      params?.season ?? '',
      targetLanguage,
      settings.enableP2P ? 'p2p1' : 'p2p0',
      enabledProviders.map((p) => p.id).sort().join(','),
    ].join('|');

    const cached = dubCheckCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < DUB_CHECK_CACHE_TTL_MS) {
      return cached.result;
    }

    const detectedLangs = new Set<string>();
    let matchingReleasesCount = 0;
    let totalReleasesCount = 0;
    let releasesCheckedOk = false;

    if (settings.enableP2P && enabledProviders.length > 0 && params?.title?.trim()) {
      try {
        const searchRes = await performReleaseSearch({
          title: params.title,
          aliases: params.aliases,
          anilistId: params.anilistId,
          season: params.season,
          episodeCount: params.episodeCount,
          mediaFormat: params.mediaFormat,
          franchiseSeasons: params.franchiseSeasons,
        });
        totalReleasesCount = searchRes.results.length;
        releasesCheckedOk = searchRes.reports.some((r) => r.ok) || totalReleasesCount > 0;
        for (const release of searchRes.results) {
          const cls = classifyRelease(release.title, release.description);
          for (const code of cls.audioLanguageCodes) {
            if (code !== 'ja') detectedLangs.add(code);
          }
          const hasExplicitTarget = cls.audioLanguageCodes.includes(targetLanguage as TorrentLanguageCode);
          const hasEnFallback = targetLanguage === 'en' && (
            cls.isDualAudio
            || cls.languageGroup === 'eng-dub'
            || cls.languageGroup === 'eng-dub-subs'
            || cls.languageGroup === 'eng-dub-dubtitles'
          );
          if (hasExplicitTarget || hasEnFallback) {
            if (hasEnFallback) detectedLangs.add('en');
            matchingReleasesCount += 1;
          }
        }
      } catch {}
    }

    let catalogDubs: string[] | null = Array.isArray(params?.catalogDubLanguages) ? params.catalogDubLanguages : null;
    if (catalogDubs === null && matchingReleasesCount === 0 && params?.anilistId) {
      try {
        const details = await getCatalogDetails(params.anilistId);
        if (details && Array.isArray(details.dubLanguages)) {
          catalogDubs = details.dubLanguages;
        }
      } catch {}
    }
    if (Array.isArray(catalogDubs)) {
      for (const code of catalogDubs) {
        if (code && code !== 'ja') detectedLangs.add(code);
      }
    }

    const catalogHasTarget = Array.isArray(catalogDubs) && catalogDubs.includes(targetLanguage);
    let result: DubAvailabilityResult;
    if (matchingReleasesCount > 0) {
      result = {
        hasDub: true,
        targetLanguage,
        targetLanguageLabel,
        source: 'releases',
        matchingReleasesCount,
        totalReleasesCount,
        dubLanguages: Array.from(detectedLangs),
      };
    } else if (catalogHasTarget) {
      result = {
        hasDub: true,
        targetLanguage,
        targetLanguageLabel,
        source: 'catalog',
        matchingReleasesCount: 0,
        totalReleasesCount,
        dubLanguages: Array.from(detectedLangs),
      };
    } else if (releasesCheckedOk && totalReleasesCount > 0) {
      result = {
        hasDub: false,
        targetLanguage,
        targetLanguageLabel,
        source: 'releases',
        matchingReleasesCount: 0,
        totalReleasesCount,
        dubLanguages: Array.from(detectedLangs),
      };
    } else if (Array.isArray(catalogDubs)) {
      result = {
        hasDub: false,
        targetLanguage,
        targetLanguageLabel,
        source: 'catalog',
        matchingReleasesCount: 0,
        totalReleasesCount,
        dubLanguages: Array.from(detectedLangs),
      };
    } else {
      result = {
        hasDub: null,
        targetLanguage,
        targetLanguageLabel,
        source: 'none',
        matchingReleasesCount: 0,
        totalReleasesCount,
        dubLanguages: [],
      };
    }

    if (result.hasDub !== null || !settings.enableP2P) {
      dubCheckCache.set(cacheKey, { result, fetchedAt: Date.now() });
      if (dubCheckCache.size > 100) {
        const oldest = [...dubCheckCache.entries()].sort((a, b) => a[1].fetchedAt - b[1].fetchedAt)[0];
        if (oldest) dubCheckCache.delete(oldest[0]);
      }
    }
    return result;
  });

  ipcMain.handle('p2p:add-download', async (_event, params) => {
    return engineAddDownload(params || ({} as any));
  });

  ipcMain.handle('p2p:release-description', async (_event, params: { providerId?: string; url?: string }) => {
    const settings = storage.getSettings();
    return fetchReleaseDescription(
      typeof params?.providerId === 'string' ? params.providerId : '',
      typeof params?.url === 'string' ? params.url : '',
      Array.isArray(settings.rssProviders) ? settings.rssProviders : [],
    );
  });

  ipcMain.handle('p2p:pause', async (_event, infoHash: string) => {
    return enginePause(infoHash);
  });

  ipcMain.handle('p2p:resume', async (_event, infoHash: string) => {
    return engineResume(infoHash);
  });

  ipcMain.handle('p2p:cancel', async (_event, infoHash: string, removeFiles?: boolean) => {
    return engineCancel(infoHash, Boolean(removeFiles));
  });

  ipcMain.handle('p2p:get-diagnostics', async (_event, infoHash: string) => {
    return engineGetJobDiagnostics(infoHash);
  });

  ipcMain.handle('p2p:set-limits', async (_event, limits: { maxConcurrent?: number; downloadSpeedMBps?: number; uploadSpeedMBps?: number; seedMinutes?: number }) => {
    const patch: Record<string, number> = {};
    if (limits && typeof limits.maxConcurrent === 'number' && Number.isFinite(limits.maxConcurrent)) patch.maxConcurrentDownloads = Math.max(1, Math.min(6, Math.round(limits.maxConcurrent)));
    if (limits && typeof limits.downloadSpeedMBps === 'number' && Number.isFinite(limits.downloadSpeedMBps)) patch.downloadSpeedLimitMBps = Math.max(0, limits.downloadSpeedMBps);
    if (limits && typeof limits.uploadSpeedMBps === 'number' && Number.isFinite(limits.uploadSpeedMBps)) patch.uploadSpeedLimitMBps = Math.max(0, limits.uploadSpeedMBps);
    if (limits && typeof limits.seedMinutes === 'number' && Number.isFinite(limits.seedMinutes)) patch.seedMinutesAfterComplete = Math.max(0, limits.seedMinutes);
    const updated = storage.updateSettings(patch);
    engineApplyLimits();
    return updated;
  });

  ipcMain.handle('p2p:get-providers', async () => {
    return storage.getSettings().rssProviders || [];
  });

  ipcMain.handle('p2p:save-providers', async (_event, providers) => {
    storage.updateSettings({ rssProviders: Array.isArray(providers) ? providers : [] });
    // Provider URLs are part of the search environment. Discard old failures
    // immediately so a corrected indexer can be retried without restarting.
    searchResultCache.clear();
    dubCheckCache.clear();
    return { success: true };
  });

  // Updater handlers
  ipcMain.handle('updater:get-version', () => getAppVersion());
  ipcMain.handle('updater:get-startup-update', () => getStartupUpdateInfo());
  ipcMain.handle('updater:get-state', () => getUpdaterState());
  ipcMain.handle('updater:check', async () => checkForUpdates(false));
  ipcMain.handle('updater:download', async () => downloadUpdate());
  ipcMain.handle('updater:get-release-notes', async (_event, version?: string) =>
    fetchReleaseNotesForVersion(version || getAppVersion())
  );
  ipcMain.handle('updater:get-release-history', async (_event, targetVersion?: string, currentVersion?: string) =>
    fetchReleaseHistoryForUpdate(targetVersion || getAppVersion(), currentVersion ?? getAppVersion())
  );
  ipcMain.handle('updater:install', async () => {
    installUpdate();
    return { success: true };
  });

  // Developer Tools IPCs (gated behind session-only UI unlock in Settings)
  const activeDevNotifications = new Set<Notification>();

  ipcMain.handle('dev:get-runtime-info', () => ({
    appVersion: getAppVersion(),
    electronVersion: process.versions.electron,
    chromeVersion: process.versions.chrome,
    nodeVersion: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    userDataPath: resolveUserDataPath(),
    metadataCacheDir: storage.getMetadataCacheDir(),
    isPackaged: app.isPackaged,
  }));

  ipcMain.handle('dev:toggle-devtools', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    mainWindow.webContents.toggleDevTools();
    return mainWindow.webContents.isDevToolsOpened();
  });

  ipcMain.handle('dev:open-path', async (_event, target: 'userData' | 'metadataCache') => {
    if (target !== 'userData' && target !== 'metadataCache') {
      return { success: false, error: 'Unsupported path target' };
    }
    const resolved = target === 'userData' ? resolveUserDataPath() : storage.getMetadataCacheDir();
    try {
      fs.mkdirSync(resolved, { recursive: true });
      const err = await shell.openPath(resolved);
      return err ? { success: false, path: resolved, error: err } : { success: true, path: resolved };
    } catch (e: any) {
      return { success: false, path: resolved, error: e?.message || 'Failed to open path' };
    }
  });

  ipcMain.handle('dev:clear-hero-banner-cache', () => clearCachedHeroBanners());

  ipcMain.handle('dev:clear-catalog-cache', () => clearCatalogCache());

  ipcMain.handle(
    'dev:test-os-notification',
    (_event, params?: { delayMs?: number; title?: string; body?: string }) => {
      const supported = typeof Notification.isSupported === 'function' ? Notification.isSupported() : true;
      if (!supported) {
        return { supported: false, scheduled: false };
      }
      const rawDelay = Number(params?.delayMs ?? 0);
      const delayMs = Number.isFinite(rawDelay) ? Math.max(0, Math.min(10_000, Math.round(rawDelay))) : 0;
      const title =
        typeof params?.title === 'string' && params.title.trim()
          ? params.title.trim()
          : 'Kaiko — Developer Test Notification';
      const body =
        typeof params?.body === 'string' && params.body.trim()
          ? params.body.trim()
          : 'OS toast delivery & click-to-focus verification succeeded.';

      const fire = () => {
        try {
          const icon = resolveWindowIconPath(__dirname);
          const notification = new Notification({
            title,
            body,
            ...(icon ? { icon } : {}),
            silent: false,
          });
          activeDevNotifications.add(notification);
          const release = () => activeDevNotifications.delete(notification);
          notification.on('close', release);
          notification.on('click', () => {
            release();
            if (mainWindow && !mainWindow.isDestroyed()) {
              try {
                if (mainWindow.isMinimized()) mainWindow.restore();
                mainWindow.show();
                mainWindow.focus();
              } catch {}
            }
          });
          notification.show();
        } catch (err) {
          console.warn('[Dev] Failed to show OS notification:', err);
        }
      };

      if (delayMs > 0) {
        const timer = setTimeout(fire, delayMs);
        timer.unref?.();
      } else {
        fire();
      }
      return { supported: true, scheduled: true };
    },
  );

  ipcMain.handle(
    'dev:test-taskbar-progress',
    (_event, params: { mode: 'none' | 'normal' | 'indeterminate' | 'paused' | 'error'; progress?: number }) => {
      if (!mainWindow || mainWindow.isDestroyed()) return false;
      const mode = params?.mode;
      if (mode === 'none') {
        taskbarProgress.reapply();
        return true;
      }
      const allowedModes = new Set(['normal', 'indeterminate', 'paused', 'error']);
      if (!allowedModes.has(mode)) return false;
      const raw = Number(params?.progress ?? 0.65);
      const progress = mode === 'indeterminate'
        ? 0.5
        : Number.isFinite(raw)
          ? Math.max(0.01, Math.min(1, raw))
          : 0.65;
      try {
        mainWindow.setProgressBar(progress, { mode });
        return true;
      } catch {
        return false;
      }
    },
  );
}

app.whenReady().then(createWindow);

app.on('window-all-closed', () => {
  storage.flushHistory();
  userLibrary.flush();
  streamServer.stop();
  whisperManager.cancel();
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  taskbarProgress.clear();
  storage.flushHistory();
  userLibrary.flush();
  syncBackupNow();
  engineShutdown();
  streamServer.stop();
  whisperManager.cancel();
});
