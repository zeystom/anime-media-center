import React, { useEffect, useState } from 'react';
import {
  Activity,
  Bell,
  Copy,
  Database,
  ExternalLink,
  Eye,
  FolderOpen,
  PowerOff,
  RefreshCw,
  Sparkles,
  Terminal,
  Trash2,
  Wrench,
} from 'lucide-react';
import type { DevRuntimeInfo } from '../types';
import {
  disableDeveloperMode,
  setDeveloperOverride,
  useDeveloperOverrides,
} from '../utils/devMode';
import { clearHeroBannerMemoryCache } from '../utils/heroBanner';
import { showGlobalToast } from './Toast';

export interface DevDiagnosticsSummary {
  foldersCount: number;
  episodesCount: number;
  historyCount: number;
  userEntriesCount: number;
  notificationsCount: number;
  followedCount: number;
  p2pEnabled: boolean;
  activeDownloads: number;
}

interface DeveloperToolsTabProps {
  appVersion: string;
  onPreviewHome?: () => void;
  onTriggerDevCompletionPrompt?: () => void;
  onTriggerDevUpdatePrompt: () => void;
  onTriggerDevP2pConsent: () => void;
  onDisabledDeveloperMode: () => void;
  diagnosticsSummary?: DevDiagnosticsSummary;
}

export const DeveloperToolsTab: React.FC<DeveloperToolsTabProps> = ({
  appVersion,
  onPreviewHome,
  onTriggerDevCompletionPrompt,
  onTriggerDevUpdatePrompt,
  onTriggerDevP2pConsent,
  onDisabledDeveloperMode,
  diagnosticsSummary,
}) => {
  const overrides = useDeveloperOverrides();
  const [runtimeInfo, setRuntimeInfo] = useState<DevRuntimeInfo | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [viewportInfo, setViewportInfo] = useState(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 0,
    height: typeof window !== 'undefined' ? window.innerHeight : 0,
    dpr: typeof window !== 'undefined' ? Number((window.devicePixelRatio || 1).toFixed(2)) : 1,
  }));

  useEffect(() => {
    let cancelled = false;
    window.electronAPI
      ?.devGetRuntimeInfo?.()
      .then((info) => {
        if (!cancelled && info) setRuntimeInfo(info);
      })
      .catch(() => {});

    const onResize = () => {
      setViewportInfo({
        width: window.innerWidth,
        height: window.innerHeight,
        dpr: Number((window.devicePixelRatio || 1).toFixed(2)),
      });
    };
    window.addEventListener('resize', onResize);
    return () => {
      cancelled = true;
      window.removeEventListener('resize', onResize);
    };
  }, []);

  const handleClearHeroBanners = async () => {
    setBusyAction('hero-cache');
    try {
      const diskRes = await window.electronAPI?.devClearHeroBannerCache?.();
      clearHeroBannerMemoryCache();
      const count = diskRes?.clearedEntries ?? 0;
      showGlobalToast(
        `Hero banner cache cleared (${count} disk ${count === 1 ? 'entry' : 'entries'}). Active hero artwork will re-probe cleanly.`,
        'success',
      );
    } catch (err: any) {
      showGlobalToast(err?.message || 'Failed to clear hero banner cache', 'error');
    } finally {
      setBusyAction(null);
    }
  };

  const handleClearCatalogCache = async () => {
    setBusyAction('catalog-cache');
    try {
      const res = await window.electronAPI?.devClearCatalogCache?.();
      const count = res?.clearedFiles ?? 0;
      showGlobalToast(
        `Catalog cache cleared (${count} ${count === 1 ? 'file' : 'files'}). Refreshing Home & Discover sections.`,
        'success',
      );
    } catch (err: any) {
      showGlobalToast(err?.message || 'Failed to clear catalog cache', 'error');
    } finally {
      setBusyAction(null);
    }
  };

  const handleOpenPath = async (target: 'userData' | 'metadataCache', label: string) => {
    try {
      const res = await window.electronAPI?.devOpenPath?.(target);
      if (res && !res.success) {
        showGlobalToast(res.error || `Failed to open ${label}`, 'error');
      }
    } catch (err: any) {
      showGlobalToast(err?.message || `Failed to open ${label}`, 'error');
    }
  };

  const handleSendOsNotification = async (delayMs: number) => {
    try {
      const res = await window.electronAPI?.devTestOsNotification?.({
        delayMs,
        title: 'Kaiko — Developer OS Test',
        body:
          delayMs > 0
            ? 'Delayed desktop toast fired cleanly. Click to focus Kaiko.'
            : 'Immediate desktop toast fired cleanly. Click to focus Kaiko.',
      });
      if (!res?.supported) {
        showGlobalToast('OS desktop notifications are not supported in this environment.', 'warning');
        return;
      }
      if (delayMs > 0) {
        showGlobalToast(
          `OS notification scheduled in ${Math.round(delayMs / 1000)}s — minimize Kaiko to test background alert.`,
          'info',
        );
      } else {
        showGlobalToast('OS desktop notification triggered.', 'success');
      }
    } catch (err: any) {
      showGlobalToast(err?.message || 'Failed to trigger OS notification', 'error');
    }
  };

  const handleTaskbarProgress = async (
    mode: 'none' | 'normal' | 'indeterminate' | 'paused' | 'error',
    progress?: number,
  ) => {
    try {
      const ok = await window.electronAPI?.devTestTaskbarProgress?.({ mode, progress });
      if (!ok) {
        showGlobalToast('Taskbar progress preview unavailable.', 'warning');
      }
    } catch (err: any) {
      showGlobalToast(err?.message || 'Failed to update taskbar progress', 'error');
    }
  };

  const handleCopyDiagnostics = async () => {
    const payload = {
      capturedAt: new Date().toISOString(),
      appVersion: runtimeInfo?.appVersion ?? appVersion,
      electronVersion: runtimeInfo?.electronVersion ?? null,
      chromeVersion: runtimeInfo?.chromeVersion ?? null,
      nodeVersion: runtimeInfo?.nodeVersion ?? null,
      platform: runtimeInfo ? `${runtimeInfo.platform} (${runtimeInfo.arch})` : null,
      isPackaged: runtimeInfo?.isPackaged ?? null,
      viewport: viewportInfo,
      compactHeroMode: viewportInfo.height <= 920,
      devOverrides: overrides,
      summary: diagnosticsSummary ?? null,
      userDataPath: runtimeInfo?.userDataPath ?? null,
      metadataCacheDir: runtimeInfo?.metadataCacheDir ?? null,
    };
    try {
      await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
      showGlobalToast('Diagnostics snapshot copied to clipboard', 'success');
    } catch {
      showGlobalToast('Clipboard write blocked — check DevTools console', 'warning');
      console.info('[DevDiagnostics]', payload);
    }
  };

  const handleDisableDeveloperMode = () => {
    void window.electronAPI?.devTestTaskbarProgress?.({ mode: 'none' }).catch(() => {});
    disableDeveloperMode();
    showGlobalToast('Developer mode disabled & overrides reset', 'info');
    onDisabledDeveloperMode();
  };

  return (
    <div className="space-y-6 animate-in fade-in duration-150">
      {/* Header banner */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/25 bg-amber-500/[0.08] px-4 py-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-amber-400/30 bg-amber-500/15 text-amber-300">
            <Terminal className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <p className="text-xs font-bold text-amber-100">Session-Only Developer QA Tools</p>
            <p className="text-[11px] text-amber-200/75">
              All overrides &amp; previews live in memory only and reset automatically on restart.
            </p>
          </div>
        </div>
        {onPreviewHome && (
          <button
            type="button"
            onClick={onPreviewHome}
            className="inline-flex items-center gap-1.5 rounded-lg border border-amber-400/30 bg-amber-500/15 px-3 py-1.5 text-xs font-semibold text-amber-100 transition hover:bg-amber-500/25 shrink-0"
          >
            <Eye className="h-3.5 w-3.5" />
            <span>Open Home</span>
          </button>
        )}
      </div>

      {/* 1. Home & UI Visual Overrides */}
      <section className="space-y-2.5">
        <h4 className="text-[11px] font-bold uppercase tracking-wider text-zinc-400 flex items-center gap-1.5">
          <Eye className="h-3.5 w-3.5 text-rose-400" />
          <span>Home &amp; UI Overrides</span>
        </h4>

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3.5 py-3">
            <label className="flex flex-1 cursor-pointer items-start gap-3 select-none min-w-0">
              <input
                type="checkbox"
                checked={overrides.forceTrendingHero}
                onChange={(e) => setDeveloperOverride('forceTrendingHero', e.target.checked)}
                className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer rounded border-zinc-600 bg-zinc-900 accent-rose-500"
              />
              <div className="min-w-0">
                <p className="text-xs font-semibold text-zinc-100">
                  Force Trending-Only Hero (Hide Up Next Slide)
                </p>
                <p className="mt-0.5 text-[11px] text-zinc-400">
                  Hides your Resume / Up Next slide #1 so Home shows the 6-slide trending-only mode with immediate 13s auto-rotation.
                </p>
              </div>
            </label>
            {onPreviewHome && (
              <button
                type="button"
                onClick={() => {
                  if (!overrides.forceTrendingHero) {
                    setDeveloperOverride('forceTrendingHero', true);
                  }
                  onPreviewHome();
                }}
                className="shrink-0 rounded-lg border border-white/10 bg-white/[0.07] px-2.5 py-1.5 text-[11px] font-semibold text-zinc-100 transition hover:bg-white/[0.14]"
              >
                Preview Banner
              </button>
            )}
          </div>

          <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3.5 py-3 select-none">
            <input
              type="checkbox"
              checked={overrides.fastHeroIdle}
              onChange={(e) => setDeveloperOverride('fastHeroIdle', e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer rounded border-zinc-600 bg-zinc-900 accent-rose-500"
            />
            <div className="min-w-0">
              <p className="text-xs font-semibold text-zinc-100">
                Fast Hero Idle Auto-Play (5s instead of 2m)
              </p>
              <p className="mt-0.5 text-[11px] text-zinc-400">
                Shortens the 2-minute inactivity threshold on the 7-slide Home hero to 5 seconds so you can test idle auto-rotation without waiting.
              </p>
            </div>
          </label>

          <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3.5 py-3 select-none">
            <input
              type="checkbox"
              checked={overrides.simulateEmptyHome}
              onChange={(e) => setDeveloperOverride('simulateEmptyHome', e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer rounded border-zinc-600 bg-zinc-900 accent-rose-500"
            />
            <div className="min-w-0">
              <p className="text-xs font-semibold text-zinc-100">
                Simulate First-Run / Empty Home
              </p>
              <p className="mt-0.5 text-[11px] text-zinc-400">
                Hides Up Next, Recently Watched, Followed hints, and local PC badges on Home to inspect the fresh-install layout.
              </p>
            </div>
          </label>

          <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3.5 py-3 select-none">
            <input
              type="checkbox"
              checked={overrides.showPerfOverlay}
              onChange={(e) => setDeveloperOverride('showPerfOverlay', e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer rounded border-zinc-600 bg-zinc-900 accent-rose-500"
            />
            <div className="min-w-0">
              <p className="text-xs font-semibold text-zinc-100">
                Live FPS &amp; Viewport HUD
              </p>
              <p className="mt-0.5 text-[11px] text-zinc-400">
                Floating bottom-right overlay tracking real FPS, frame ms, JS heap, viewport W×H @DPR, and compact hero (≤920px) breakpoint.
              </p>
            </div>
          </label>

          <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3.5 py-3 select-none">
            <input
              type="checkbox"
              checked={overrides.previewDownloadAnimation}
              onChange={(e) => setDeveloperOverride('previewDownloadAnimation', e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer rounded border-zinc-600 bg-zinc-900 accent-rose-500"
            />
            <div className="min-w-0">
              <p className="text-xs font-semibold text-zinc-100">
                Preview Navbar Downloads Animation
              </p>
              <p className="mt-0.5 text-[11px] text-zinc-400">
                Forces the active torrent border sheen on the navbar Downloads tab so you can inspect its look without an active download.
              </p>
            </div>
          </label>
        </div>
      </section>

      {/* 2. Manual QA Triggers */}
      <section className="space-y-3 pt-4 border-t border-white/[0.08]">
        <h4 className="text-[11px] font-bold uppercase tracking-wider text-zinc-400 flex items-center gap-1.5">
          <Bell className="h-3.5 w-3.5 text-rose-400" />
          <span>Notifications, Taskbar &amp; Rare Modals</span>
        </h4>

        <div className="space-y-3 rounded-xl border border-white/[0.08] bg-white/[0.03] p-4">
          {/* In-app bell toasts */}
          <div className="space-y-1.5">
            <p className="text-xs font-semibold text-zinc-200">Bell-Anchored Toasts</p>
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                onClick={() =>
                  showGlobalToast('Download complete — Episode 12 ready in your library.', 'success', 4500, {
                    title: 'Success Toast Preview',
                    kind: 'download',
                  })
                }
                className="rounded-lg border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-200 transition hover:bg-emerald-500/20"
              >
                Success
              </button>
              <button
                type="button"
                onClick={() =>
                  showGlobalToast('No preferred English dub matched — falling back to manual pick.', 'warning', 4500, {
                    title: 'Warning Toast Preview',
                  })
                }
                className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-[11px] font-semibold text-amber-200 transition hover:bg-amber-500/20"
              >
                Warning
              </button>
              <button
                type="button"
                onClick={() =>
                  showGlobalToast('Indexer returned HTTP 503 while searching releases.', 'error', 4500, {
                    title: 'Error Toast Preview',
                  })
                }
                className="rounded-lg border border-rose-500/25 bg-rose-500/10 px-2.5 py-1.5 text-[11px] font-semibold text-rose-200 transition hover:bg-rose-500/20"
              >
                Error
              </button>
              <button
                type="button"
                onClick={() =>
                  showGlobalToast(
                    'Frieren: Beyond Journey’s End · Episode 12 has aired. Click to inspect action pill.',
                    'info',
                    5200,
                    {
                      title: 'New episode aired',
                      kind: 'airing',
                      actionLabel: 'Find EP 12',
                      onAction: () => showGlobalToast('Actionable toast click callback fired!', 'success'),
                    },
                  )
                }
                className="rounded-lg border border-sky-500/25 bg-sky-500/10 px-2.5 py-1.5 text-[11px] font-semibold text-sky-200 transition hover:bg-sky-500/20"
              >
                Actionable Airing
              </button>
              <button
                type="button"
                onClick={() =>
                  showGlobalToast('Generated Whisper AI subtitles for Episode 04 (384 cues).', 'purple', 4500, {
                    title: 'Whisper Studio Preview',
                    kind: 'whisper',
                  })
                }
                className="rounded-lg border border-violet-500/25 bg-violet-500/10 px-2.5 py-1.5 text-[11px] font-semibold text-violet-200 transition hover:bg-violet-500/20"
              >
                Purple (Whisper)
              </button>
            </div>
          </div>

          {/* Native Windows OS Notifications */}
          <div className="space-y-1.5 pt-2.5 border-t border-white/[0.06]">
            <p className="text-xs font-semibold text-zinc-200">Native Windows Desktop Notification</p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void handleSendOsNotification(0)}
                className="rounded-lg border border-white/10 bg-white/[0.07] px-3 py-1.5 text-[11px] font-semibold text-zinc-100 transition hover:bg-white/[0.14]"
              >
                Send OS Toast Now
              </button>
              <button
                type="button"
                onClick={() => void handleSendOsNotification(3000)}
                className="rounded-lg border border-white/10 bg-white/[0.07] px-3 py-1.5 text-[11px] font-semibold text-zinc-100 transition hover:bg-white/[0.14]"
              >
                Send in 3s (Minimize Window)
              </button>
            </div>
          </div>

          {/* Windows Taskbar Progress */}
          <div className="space-y-1.5 pt-2.5 border-t border-white/[0.06]">
            <p className="text-xs font-semibold text-zinc-200">Windows Taskbar Progress Bar</p>
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                onClick={() => void handleTaskbarProgress('normal', 0.65)}
                className="rounded-lg border border-white/10 bg-white/[0.07] px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 transition hover:bg-white/[0.14]"
              >
                65% Normal
              </button>
              <button
                type="button"
                onClick={() => void handleTaskbarProgress('indeterminate')}
                className="rounded-lg border border-white/10 bg-white/[0.07] px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 transition hover:bg-white/[0.14]"
              >
                Indeterminate
              </button>
              <button
                type="button"
                onClick={() => void handleTaskbarProgress('paused', 0.65)}
                className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-[11px] font-medium text-amber-200 transition hover:bg-amber-500/20"
              >
                Paused
              </button>
              <button
                type="button"
                onClick={() => void handleTaskbarProgress('error', 0.65)}
                className="rounded-lg border border-rose-500/25 bg-rose-500/10 px-2.5 py-1.5 text-[11px] font-medium text-rose-200 transition hover:bg-rose-500/20"
              >
                Error
              </button>
              <button
                type="button"
                onClick={() => void handleTaskbarProgress('none')}
                className="rounded-lg border border-white/10 bg-zinc-800/80 px-2.5 py-1.5 text-[11px] font-medium text-zinc-300 transition hover:bg-zinc-700"
              >
                Clear
              </button>
            </div>
          </div>

          {/* Rare Modals (Dry-run) */}
          <div className="space-y-1.5 pt-2.5 border-t border-white/[0.06]">
            <p className="text-xs font-semibold text-zinc-200">Rare Modals (Safe Dry-Run Previews)</p>
            <div className="flex flex-wrap gap-2">
              {onTriggerDevCompletionPrompt && (
                <button
                  type="button"
                  onClick={onTriggerDevCompletionPrompt}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.07] px-3 py-1.5 text-[11px] font-semibold text-zinc-100 transition hover:bg-white/[0.14]"
                >
                  <Trash2 className="h-3.5 w-3.5 text-emerald-400" />
                  <span>Season Completion Prompt</span>
                </button>
              )}
              <button
                type="button"
                onClick={onTriggerDevUpdatePrompt}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.07] px-3 py-1.5 text-[11px] font-semibold text-zinc-100 transition hover:bg-white/[0.14]"
              >
                <Sparkles className="h-3.5 w-3.5 text-violet-400" />
                <span>Update Available Modal</span>
              </button>
              <button
                type="button"
                onClick={onTriggerDevP2pConsent}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.07] px-3 py-1.5 text-[11px] font-semibold text-zinc-100 transition hover:bg-white/[0.14]"
              >
                <ExternalLink className="h-3.5 w-3.5 text-amber-400" />
                <span>P2P Consent Modal</span>
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* 3. Caches, Folders & DevTools */}
      <section className="space-y-2.5 pt-4 border-t border-white/[0.08]">
        <h4 className="text-[11px] font-bold uppercase tracking-wider text-zinc-400 flex items-center gap-1.5">
          <Wrench className="h-3.5 w-3.5 text-rose-400" />
          <span>Caches, Folders &amp; DevTools</span>
        </h4>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => void handleClearHeroBanners()}
            className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3.5 py-2.5 text-left transition hover:border-white/20 hover:bg-white/[0.07] disabled:opacity-50"
          >
            <div>
              <p className="text-xs font-semibold text-zinc-100">Clear Hero Banner Cache</p>
              <p className="text-[10.5px] text-zinc-500">Re-probe artwork &amp; clearlogo sources</p>
            </div>
            <Database className="h-4 w-4 shrink-0 text-zinc-400" />
          </button>

          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => void handleClearCatalogCache()}
            className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3.5 py-2.5 text-left transition hover:border-white/20 hover:bg-white/[0.07] disabled:opacity-50"
          >
            <div>
              <p className="text-xs font-semibold text-zinc-100">Clear Catalog Cache</p>
              <p className="text-[10.5px] text-zinc-500">Force fresh AniList trending &amp; season fetch</p>
            </div>
            <RefreshCw className="h-4 w-4 shrink-0 text-zinc-400" />
          </button>

          <button
            type="button"
            onClick={() => void window.electronAPI?.devToggleDevTools?.()}
            className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3.5 py-2.5 text-left transition hover:border-white/20 hover:bg-white/[0.07]"
          >
            <div>
              <p className="text-xs font-semibold text-zinc-100">Toggle DevTools</p>
              <p className="text-[10.5px] text-zinc-500">Shortcut: F12 or Ctrl+Shift+I</p>
            </div>
            <Terminal className="h-4 w-4 shrink-0 text-zinc-400" />
          </button>

          <button
            type="button"
            onClick={() => window.location.reload()}
            className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3.5 py-2.5 text-left transition hover:border-white/20 hover:bg-white/[0.07]"
          >
            <div>
              <p className="text-xs font-semibold text-zinc-100">Reload Renderer</p>
              <p className="text-[10.5px] text-zinc-500">Hard reload React UI window</p>
            </div>
            <RefreshCw className="h-4 w-4 shrink-0 text-zinc-400" />
          </button>

          <button
            type="button"
            onClick={() => void handleOpenPath('userData', 'userData')}
            className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3.5 py-2.5 text-left transition hover:border-white/20 hover:bg-white/[0.07]"
          >
            <div>
              <p className="text-xs font-semibold text-zinc-100">Open userData Folder</p>
              <p className="text-[10.5px] text-zinc-500">Settings, progress &amp; user library JSONs</p>
            </div>
            <FolderOpen className="h-4 w-4 shrink-0 text-zinc-400" />
          </button>

          <button
            type="button"
            onClick={() => void handleOpenPath('metadataCache', 'metadataCache')}
            className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3.5 py-2.5 text-left transition hover:border-white/20 hover:bg-white/[0.07]"
          >
            <div>
              <p className="text-xs font-semibold text-zinc-100">Open Cache Folder</p>
              <p className="text-[10.5px] text-zinc-500">Catalog, AniZip &amp; hero banner caches</p>
            </div>
            <FolderOpen className="h-4 w-4 shrink-0 text-zinc-400" />
          </button>
        </div>
      </section>

      {/* 4. Runtime Diagnostics Snapshot */}
      <section className="space-y-2.5 pt-4 border-t border-white/[0.08]">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-[11px] font-bold uppercase tracking-wider text-zinc-400 flex items-center gap-1.5">
            <Activity className="h-3.5 w-3.5 text-rose-400" />
            <span>Runtime Diagnostics Snapshot</span>
          </h4>
          <button
            type="button"
            onClick={() => void handleCopyDiagnostics()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.07] px-2.5 py-1 text-[11px] font-semibold text-zinc-200 transition hover:bg-white/[0.14]"
          >
            <Copy className="h-3 w-3" />
            <span>Copy Diagnostics</span>
          </button>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 rounded-xl border border-white/[0.08] bg-black/30 p-3.5 font-mono text-[11px]">
          <div>
            <p className="text-[10px] text-zinc-500">App / Build</p>
            <p className="text-zinc-200">
              v{runtimeInfo?.appVersion ?? appVersion}{' '}
              <span className="text-zinc-500">({runtimeInfo?.isPackaged ? 'prod' : 'dev'})</span>
            </p>
          </div>
          <div>
            <p className="text-[10px] text-zinc-500">Electron / Chrome</p>
            <p className="text-zinc-200">
              {runtimeInfo ? `${runtimeInfo.electronVersion} / ${runtimeInfo.chromeVersion}` : '—'}
            </p>
          </div>
          <div>
            <p className="text-[10px] text-zinc-500">Viewport / DPR</p>
            <p className="text-zinc-200">
              {viewportInfo.width}×{viewportInfo.height} @{viewportInfo.dpr}x
            </p>
          </div>
          {diagnosticsSummary && (
            <>
              <div>
                <p className="text-[10px] text-zinc-500">Local Library</p>
                <p className="text-zinc-200">
                  {diagnosticsSummary.foldersCount} folders · {diagnosticsSummary.episodesCount} eps
                </p>
              </div>
              <div>
                <p className="text-[10px] text-zinc-500">History / Watchlist</p>
                <p className="text-zinc-200">
                  {diagnosticsSummary.historyCount} hist · {diagnosticsSummary.userEntriesCount} list
                </p>
              </div>
              <div>
                <p className="text-[10px] text-zinc-500">P2P / Alerts</p>
                <p className="text-zinc-200">
                  {diagnosticsSummary.p2pEnabled ? `On (${diagnosticsSummary.activeDownloads} dl)` : 'Off'} ·{' '}
                  {diagnosticsSummary.notificationsCount} notif
                </p>
              </div>
            </>
          )}
          {runtimeInfo && (
            <div className="col-span-2 sm:col-span-3 pt-1.5 border-t border-white/[0.06] space-y-1">
              <p className="truncate text-[10.5px] text-zinc-400" title={runtimeInfo.userDataPath}>
                <span className="text-zinc-500">userData:</span> {runtimeInfo.userDataPath}
              </p>
              <p className="truncate text-[10.5px] text-zinc-400" title={runtimeInfo.metadataCacheDir}>
                <span className="text-zinc-500">cacheDir:</span> {runtimeInfo.metadataCacheDir}
              </p>
            </div>
          )}
        </div>
      </section>

      {/* 5. Session Control */}
      <section className="pt-4 border-t border-white/[0.08] flex flex-wrap items-center justify-between gap-3">
        <p className="text-[11px] text-zinc-500">
          Need a clean user view again? Reset all overrides and hide this Developer tab.
        </p>
        <button
          type="button"
          onClick={handleDisableDeveloperMode}
          className="inline-flex items-center gap-1.5 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2 text-xs font-semibold text-rose-200 transition hover:bg-rose-500/20"
        >
          <PowerOff className="h-3.5 w-3.5" />
          <span>Reset Overrides &amp; Disable Developer Mode</span>
        </button>
      </section>
    </div>
  );
};
