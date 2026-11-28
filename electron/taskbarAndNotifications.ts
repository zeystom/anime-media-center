import type { AppSettings, OsNotificationClickPayload, TorrentJob } from './types.ts';

export type TaskbarMode = 'none' | 'normal' | 'indeterminate' | 'paused' | 'error';

export interface TaskbarProgressSnapshot {
  progress: number;
  mode: TaskbarMode;
}

export interface WhisperProgressInput {
  isRunning: boolean;
  currentProgress: number;
  queue: Array<{ status: string }>;
}

export interface WindowLike {
  isDestroyed: () => boolean;
  isMinimized: () => boolean;
  isVisible: () => boolean;
  isFocused: () => boolean;
  restore?: () => void;
  show?: () => void;
  focus?: () => void;
  setProgressBar?: (
    progress: number,
    options?: { mode: 'none' | 'normal' | 'indeterminate' | 'error' | 'paused' }
  ) => void;
}

export interface NotificationInstanceLike {
  on?: (event: any, listener: (...args: any[]) => void) => unknown;
  show: () => void;
}

export interface NotificationConstructorLike {
  new (options: {
    title: string;
    body: string;
    icon?: string;
    silent?: boolean;
  }): NotificationInstanceLike;
  isSupported?: () => boolean;
}

const FINISHED_WHISPER_STATUSES = new Set(['completed', 'skipped', 'failed', 'error', 'cancelled']);

function clampActiveFraction(raw: number): number {
  return Math.min(0.995, Math.max(0.02, raw));
}

function computeJobsProgress(list: TorrentJob[]): number | null {
  let sumDownloaded = 0;
  let sumTotal = 0;
  for (const job of list) {
    if (typeof job.totalBytes === 'number' && job.totalBytes > 0) {
      sumTotal += job.totalBytes;
      sumDownloaded += Math.min(job.totalBytes, Math.max(0, job.downloadedBytes || 0));
    }
  }
  if (sumTotal > 0) {
    return clampActiveFraction(sumDownloaded / sumTotal);
  }
  const pctValues = list
    .map((j) => (typeof j.progress === 'number' ? j.progress : 0))
    .filter((p) => Number.isFinite(p) && p > 0);
  if (pctValues.length > 0) {
    const avg = pctValues.reduce((a, b) => a + b, 0) / pctValues.length / 100;
    return clampActiveFraction(avg);
  }
  return null;
}

/**
 * Pure calculation combining active torrent transfers and active Whisper AI
 * subtitle generation batches into a single Windows taskbar progress state.
 */
export function computeTaskbarProgress(input: {
  jobs?: TorrentJob[];
  whisper?: WhisperProgressInput | null;
}): TaskbarProgressSnapshot {
  const jobs = Array.isArray(input.jobs) ? input.jobs : [];
  const downloadingJobs = jobs.filter((j) => j.status === 'downloading');
  const connectingJobs = jobs.filter(
    (j) => j.status === 'connecting' || (j.status as string) === 'fetching_metadata'
  );
  const queuedJobs = jobs.filter((j) => j.status === 'queued');
  const pausedJobs = jobs.filter((j) => j.status === 'paused');

  let torrentFraction: number | null = null;
  let torrentIndeterminate = false;

  if (downloadingJobs.length > 0 || connectingJobs.length > 0) {
    const sizedQueue = queuedJobs.filter((j) => typeof j.totalBytes === 'number' && j.totalBytes > 0);
    const computed = computeJobsProgress([...downloadingJobs, ...sizedQueue]);
    if (computed !== null) {
      torrentFraction = computed;
    } else if (downloadingJobs.length > 0 || connectingJobs.length > 0) {
      torrentIndeterminate = true;
    }
  }

  let whisperFraction: number | null = null;
  let whisperIndeterminate = false;

  if (input.whisper?.isRunning) {
    const queue = Array.isArray(input.whisper.queue) ? input.whisper.queue : [];
    const total = Math.max(1, queue.length);
    const finished = queue.filter((q) => FINISHED_WHISPER_STATUSES.has(q.status)).length;
    const current = Math.max(0, Math.min(100, Number(input.whisper.currentProgress) || 0)) / 100;
    const raw = Math.min(1, (finished + current) / total);
    if (raw <= 0.005 && finished === 0) {
      whisperIndeterminate = true;
    } else {
      whisperFraction = clampActiveFraction(raw);
    }
  }

  if (torrentFraction !== null && whisperFraction !== null) {
    return {
      progress: clampActiveFraction((torrentFraction + whisperFraction) / 2),
      mode: 'normal',
    };
  }
  if (torrentFraction !== null) {
    return { progress: torrentFraction, mode: 'normal' };
  }
  if (whisperFraction !== null) {
    return { progress: whisperFraction, mode: 'normal' };
  }
  if (torrentIndeterminate || whisperIndeterminate) {
    return { progress: 0.5, mode: 'indeterminate' };
  }
  if (pausedJobs.length > 0) {
    const pausedProgress = computeJobsProgress(pausedJobs) ?? 0.05;
    return { progress: pausedProgress, mode: 'paused' };
  }
  return { progress: -1, mode: 'none' };
}

export class TaskbarProgressController {
  private readonly getWindow: () => WindowLike | null | undefined;
  private jobs: TorrentJob[] = [];
  private whisper: WhisperProgressInput | null = null;
  private lastApplied: TaskbarProgressSnapshot = { progress: -1, mode: 'none' };

  constructor(getWindow: () => WindowLike | null | undefined) {
    this.getWindow = getWindow;
  }

  updateTorrents(jobs: TorrentJob[]): void {
    this.jobs = Array.isArray(jobs) ? jobs : [];
    this.apply(false);
  }

  updateWhisper(whisper: WhisperProgressInput | null): void {
    this.whisper = whisper;
    this.apply(false);
  }

  reapply(): void {
    this.apply(true);
  }

  clear(): void {
    this.jobs = [];
    this.whisper = null;
    const win = this.getWindow();
    this.lastApplied = { progress: -1, mode: 'none' };
    if (win && !win.isDestroyed()) {
      try {
        win.setProgressBar?.(-1, { mode: 'none' });
      } catch {}
    }
  }

  private apply(force: boolean): void {
    const win = this.getWindow();
    if (!win || win.isDestroyed() || typeof win.setProgressBar !== 'function') return;

    const next = computeTaskbarProgress({ jobs: this.jobs, whisper: this.whisper });
    const modeChanged = next.mode !== this.lastApplied.mode;
    const deltaChanged = Math.abs(next.progress - this.lastApplied.progress) >= 0.005;
    if (!force && !modeChanged && !deltaChanged) return;

    this.lastApplied = next;
    try {
      if (next.mode === 'none') {
        win.setProgressBar(-1, { mode: 'none' });
      } else {
        win.setProgressBar(next.progress, { mode: next.mode });
      }
    } catch {}
  }
}

/**
 * Returns true when the window is minimized, hidden, or unfocused (backgrounded),
 * meaning a Windows desktop notification will genuinely alert the user without
 * nagging them while they are actively looking at the app.
 */
export function isWindowBackgrounded(win: WindowLike | null | undefined): boolean {
  if (!win || win.isDestroyed()) return false;
  try {
    return Boolean(win.isMinimized() || !win.isVisible() || !win.isFocused());
  } catch {
    return false;
  }
}

export interface DesktopNotifierDeps {
  getWindow: () => WindowLike | null | undefined;
  getSettings: () => Pick<AppSettings, 'desktopNotifications'>;
  NotificationCtor: NotificationConstructorLike;
  getIconPath?: () => string | undefined;
  onClicked?: (payload: OsNotificationClickPayload) => void;
}

export function createDesktopNotifier(deps: DesktopNotifierDeps) {
  // Retain Notification instances until dismissed or clicked so Windows toast
  // callbacks are not lost if V8 garbage collects an unreferenced wrapper.
  const activeNotifications = new Set<NotificationInstanceLike>();

  function showIfBackgrounded(params: {
    title: string;
    body: string;
    clickPayload?: OsNotificationClickPayload;
  }): boolean {
    const settings = deps.getSettings();
    if (settings.desktopNotifications === false) return false;

    const isSupportedFn = deps.NotificationCtor.isSupported;
    if (typeof isSupportedFn === 'function' && !isSupportedFn()) return false;

    const win = deps.getWindow();
    if (!isWindowBackgrounded(win)) return false;

    const icon = deps.getIconPath?.();
    const notification = new deps.NotificationCtor({
      title: params.title,
      body: params.body,
      ...(icon ? { icon } : {}),
      silent: false,
    });

    activeNotifications.add(notification);
    const release = () => {
      activeNotifications.delete(notification);
    };

    notification.on?.('close', release);
    notification.on?.('click', () => {
      release();
      const currentWin = deps.getWindow();
      if (currentWin && !currentWin.isDestroyed()) {
        try {
          if (currentWin.isMinimized()) currentWin.restore?.();
          currentWin.show?.();
          currentWin.focus?.();
        } catch {}
      }
      if (params.clickPayload) {
        deps.onClicked?.(params.clickPayload);
      }
    });

    notification.show();
    return true;
  }

  function notifyTorrentComplete(job: Pick<TorrentJob, 'title' | 'episodes' | 'targetFolder' | 'anilistId'>): boolean {
    const epCount = Array.isArray(job.episodes) ? job.episodes.length : 0;
    const body = epCount === 1
      ? `${job.title} — Episode ${job.episodes![0]} is ready to watch.`
      : epCount > 1
        ? `${job.title} (${epCount} episodes) finished downloading.`
        : `${job.title} finished downloading and is ready to watch.`;
    return showIfBackgrounded({
      title: 'Kaiko — Download Complete',
      body,
      clickPayload: {
        kind: 'torrent-complete',
        title: job.title,
        folderPath: job.targetFolder || null,
        anilistId: job.anilistId ?? null,
      },
    });
  }

  function notifyWhisperComplete(info: {
    completedCount: number;
    failedCount?: number;
    folderPath: string;
    folderName: string;
  }): boolean {
    if (!info || info.completedCount <= 0) return false;
    const epWord = info.completedCount === 1 ? 'episode' : 'episodes';
    const failNote = info.failedCount && info.failedCount > 0 ? ` (${info.failedCount} failed)` : '';
    return showIfBackgrounded({
      title: 'Kaiko — Subtitles Ready',
      body: `Generated AI subtitles for ${info.completedCount} ${epWord} of ${info.folderName}${failNote}.`,
      clickPayload: {
        kind: 'whisper-complete',
        title: info.folderName,
        folderPath: info.folderPath,
        anilistId: null,
      },
    });
  }

  return {
    notifyTorrentComplete,
    notifyWhisperComplete,
    showIfBackgrounded,
  };
}
