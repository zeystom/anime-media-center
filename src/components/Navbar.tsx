import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { House, Compass, Film, CalendarDays, HardDrive, Sparkles, Settings as SettingsIcon, ShieldCheck, ShieldAlert, Search, Bell, CheckCheck, Trash2, Download, Radio, History, AlertTriangle, Minus, Square, Copy, X, ChevronRight, Play, SlidersHorizontal } from 'lucide-react';
import { useCatalogSearch, type RailItem } from '../hooks/useCatalog';
import { resolveNotificationActionMeta, type AppNotification, type NotificationActionType } from '../types/notifications';
import { setNotificationDrawerOpen, subscribeToastArrival } from './Toast';
import { FadeImage } from './common/FadeImage';

export type AppTab = 'home' | 'discover' | 'library' | 'schedule' | 'downloads' | 'whisper';

// Titles opened through the navbar search, newest first (persisted locally).
const RECENT_SEARCHES_KEY = 'anime-center.recent-searches.v1';
const RECENT_SEARCHES_LIMIT = 3;

function loadRecentSearches(): RailItem[] {
  try {
    const raw = localStorage.getItem(RECENT_SEARCHES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item) => item && typeof item.anilistId === 'number' && typeof item.title === 'string');
  } catch {
    return [];
  }
}

/** Tiny pub-sub carrying scroll progress so only the navbar re-renders per
 *  scroll step instead of the whole App tree. Owned by App via useRef. */
export interface NavbarBackdropEmitter {
  value: number;
  listeners: Set<(progress: number) => void>;
}

interface NavbarProps {
  currentTab: AppTab;
  /** Artwork softly visible beneath the translucent title bar. */
  backdropImage?: string | null;
  backdropMode?: 'ambient' | 'anime';
  /** Scroll-progress pub-sub: 1 while the source hero is in view, fading to 0 as it scrolls away. */
  backdropEmitter?: React.MutableRefObject<NavbarBackdropEmitter>;
  /** Glass blur over scrolled content (Settings → Navbar blur). Off = the cheap banner-only blur on a near-solid bar. */
  blurEnabled?: boolean;
  onSelectTab: (tab: AppTab) => void;
  onOpenSettings: () => void;
  onSelectSearchItem: (item: RailItem) => void;
  isWhisperActive: boolean;
  /** True while a P2P download is running: Downloads tab gets a beam, status pill hides. */
  downloadsActive: boolean;
  /** P2P status pill rendered before the Settings button (Phase 5). */
  p2pIndicator: {
    enabled: boolean;
    /** Status text shown in the pill. */
    status: string;
    /** Icon name shown in the pill. */
    icon: string;
    /** Color class for the pill background. */
    bgColor: string;
    /** Color class for the pill text. */
    textColor: string;
  };
  notifications: AppNotification[];
  onNotificationRead: (id: string) => void;
  onDismissNotification: (id: string) => void;
  onMarkAllNotificationsRead: () => void;
  onClearNotifications: () => void;
  onNotificationAction: (item: AppNotification) => void;
  dismissRef?: React.MutableRefObject<(() => boolean) | null>;
}

const DISMISS_THRESHOLD_PX = 96;
const DRAG_START_PX = 8;

// Coarse relative buckets for notification rows ("a few seconds ago" →
// seconds → minutes → hours → days → ...). Recomputed against a ticker so
// labels age in place while the drawer is open.
function timeAgo(timestamp: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (seconds < 10) return 'a few seconds ago';
  if (seconds < 60) return seconds === 1 ? '1 second ago' : `${seconds} seconds ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes === 1 ? 'a minute ago' : `${minutes} minutes ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours === 1 ? 'an hour ago' : `${hours} hours ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return days === 1 ? 'a day ago' : `${days} days ago`;
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return weeks === 1 ? 'a week ago' : `${weeks} weeks ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return months === 1 ? 'a month ago' : `${months} months ago`;
  const years = Math.floor(days / 365);
  return years === 1 ? 'a year ago' : `${years} years ago`;
}

function notificationActionPillClass(
  actionType: NotificationActionType,
  item: AppNotification
): string {
  if (actionType === 'find-episode') {
    return item.finalEpisode
      ? 'bg-violet-400/15 text-violet-200 border-violet-400/25 group-hover:bg-violet-400/25'
      : 'bg-emerald-400/15 text-emerald-200 border-emerald-400/25 group-hover:bg-emerald-400/25';
  }
  if (actionType === 'manual-pick') {
    return 'bg-amber-400/15 text-amber-200 border-amber-400/25 group-hover:bg-amber-400/25';
  }
  if (actionType === 'open-downloads') {
    return item.state === 'error'
      ? 'bg-rose-400/15 text-rose-200 border-rose-400/25 group-hover:bg-rose-400/25'
      : 'bg-sky-400/15 text-sky-200 border-sky-400/25 group-hover:bg-sky-400/25';
  }
  if (actionType === 'open-whisper' || actionType === 'play-episode') {
    return 'bg-rose-400/15 text-rose-200 border-rose-400/25 group-hover:bg-rose-400/25';
  }
  if (actionType === 'open-library') {
    return item.libraryFilter === 'favourites'
      ? 'bg-rose-400/15 text-rose-200 border-rose-400/25 group-hover:bg-rose-400/25'
      : 'bg-emerald-400/15 text-emerald-200 border-emerald-400/25 group-hover:bg-emerald-400/25';
  }
  if (actionType === 'open-anime') {
    return 'bg-emerald-400/15 text-emerald-200 border-emerald-400/25 group-hover:bg-emerald-400/25';
  }
  return 'bg-white/[0.08] text-zinc-200 border-white/15 group-hover:bg-white/[0.14]';
}

// One notification card with horizontal swipe-to-dismiss AND whole-card click action.
// A press without movement never starts a drag, so clicks work cleanly anywhere on the card.
const NotificationRow: React.FC<{
  item: AppNotification;
  toneClass: string;
  now: number;
  onRead: (id: string) => void;
  onOpen: (item: AppNotification) => void;
  onDismiss: (id: string) => void;
}> = ({ item, toneClass, now, onRead, onOpen, onDismiss }) => {
  const [dragX, setDragX] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [exiting, setExiting] = useState(false);
  const dragXRef = useRef(0);
  const didDragRef = useRef(false);
  const gestureRef = useRef({ pointerId: -1, startX: 0, started: false });

  const actionMeta = useMemo(() => resolveNotificationActionMeta(item), [item]);
  const isClickable = actionMeta.actionType !== null;

  const endGesture = () => {
    gestureRef.current.pointerId = -1;
    gestureRef.current.started = false;
    setDragging(false);
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (exiting) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    didDragRef.current = false;
    gestureRef.current = { pointerId: event.pointerId, startX: event.clientX, started: false };
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current;
    if (gesture.pointerId !== event.pointerId || exiting) return;
    const dx = event.clientX - gesture.startX;
    if (!gesture.started) {
      if (Math.abs(dx) < DRAG_START_PX) return;
      gesture.started = true;
      didDragRef.current = true;
      setDragging(true);
      try { event.currentTarget.setPointerCapture(event.pointerId); } catch {}
    }
    // Resistance past 140px so the card feels rubber-banded, not infinite.
    const abs = Math.abs(dx);
    const eased = abs <= 140 ? abs : 140 + (abs - 140) * 0.25;
    const next = Math.sign(dx) * eased;
    dragXRef.current = next;
    setDragX(next);
  };

  const handlePointerEnd = (event: React.PointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current;
    if (gesture.pointerId !== event.pointerId) return;
    if (gesture.started) {
      if (Math.abs(dragXRef.current) > DISMISS_THRESHOLD_PX) {
        setExiting(true);
        setDragX(Math.sign(dragXRef.current) * 520);
        window.setTimeout(() => onDismiss(item.id), 170);
      } else {
        setDragX(0); // springs back via the transition below
      }
    }
    endGesture();
  };

  const handleRowActivate = () => {
    if (didDragRef.current || dragging || exiting) return;
    if (!item.read) {
      onRead(item.id);
    }
    if (isClickable) {
      onOpen(item);
    }
  };

  const renderGlyph = (small = false) => {
    const cls = small ? 'h-3 w-3' : 'h-4 w-4';
    if (item.kind === 'airing') return <Radio className={cls} />;
    if (item.kind === 'follow') return <Bell className={cls} />;
    if (item.kind === 'whisper') return <Sparkles className={cls} />;
    if (item.state === 'error') return <AlertTriangle className={cls} />;
    return <Download className={cls} />;
  };

  return (
    <div
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
      onClick={handleRowActivate}
      onKeyDown={
        isClickable
          ? (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                handleRowActivate();
              }
            }
          : undefined
      }
      role={isClickable ? 'button' : undefined}
      tabIndex={isClickable ? 0 : undefined}
      onClickCapture={(event) => {
        // Swallow the click that trails a completed drag so buttons under the
        // release point never fire.
        if (dragging || exiting) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      style={{
        transform: `translateX(${dragX}px)`,
        opacity: exiting ? 0 : Math.max(0.35, 1 - Math.abs(dragX) / 190),
        transition: dragging
          ? 'none'
          : 'transform 190ms cubic-bezier(0.22, 1, 0.36, 1), opacity 160ms linear',
        touchAction: 'pan-y',
      }}
      className={`group mb-1.5 flex gap-3 rounded-xl border p-3.5 transition-colors ${
        isClickable ? 'cursor-pointer' : ''
      } ${
        item.read
          ? 'border-white/[0.06] bg-[#161120]/75 hover:border-rose-400/25 hover:bg-[#22192d]/90'
          : 'border-white/[0.11] bg-[#1c1527]/95 hover:border-rose-400/35 hover:bg-[#271d35]'
      }`}
    >
      {item.posterUrl ? (
        <div className="relative mt-0.5 h-12 w-9 shrink-0 overflow-hidden rounded-lg border border-white/10 bg-zinc-900 shadow-sm">
          <FadeImage src={item.posterUrl} alt="" className="h-full w-full object-cover" loading="lazy" />
          <div className={`absolute -bottom-0.5 -right-0.5 flex h-4 w-4 items-center justify-center rounded-md border border-black/40 backdrop-blur-md ${toneClass}`}>
            {renderGlyph(true)}
          </div>
        </div>
      ) : (
        <div className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${toneClass}`}>
          {renderGlyph(false)}
        </div>
      )}
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-semibold text-zinc-100">{item.title}</p>
        <p className="mt-1 text-xs leading-relaxed text-zinc-300">{item.message}</p>
        {item.kind === 'download' && item.state === 'downloading' && item.progress != null && (
          <div className="mt-1.5 flex items-center gap-2">
            <div className="h-1 flex-1 overflow-hidden rounded-full bg-white/10">
              <div className="h-full rounded-full bg-gradient-to-r from-rose-600 to-rose-400 transition-all" style={{ width: `${Math.max(3, Math.min(100, item.progress))}%` }} />
            </div>
            <span className="font-mono text-[10px] text-zinc-400">{Math.round(item.progress)}%</span>
          </div>
        )}
        <div className="mt-2 flex items-center justify-between gap-2">
          <span className="text-[11px] text-zinc-500" title={new Date(item.createdAt).toLocaleString()}>
            {timeAgo(item.createdAt, now)}
          </span>
          {actionMeta.actionType && actionMeta.actionLabel ? (
            <span className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-[11px] font-bold transition ${notificationActionPillClass(actionMeta.actionType, item)}`}>
              {actionMeta.actionType === 'play-episode' && <Play className="h-2.5 w-2.5 fill-current" />}
              {actionMeta.actionType === 'open-settings' && <SlidersHorizontal className="h-2.5 w-2.5" />}
              <span>{actionMeta.actionLabel}</span>
              <ChevronRight className="h-3 w-3 transition-transform duration-150 group-hover:translate-x-0.5" />
            </span>
          ) : !item.read ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onRead(item.id);
              }}
              className="text-[11px] font-semibold text-zinc-400 hover:text-zinc-200"
            >
              Mark read
            </button>
          ) : null}
        </div>
      </div>
      <div className="flex shrink-0 items-start gap-1">
        {!item.read && <span className="mt-1.5 h-1.5 w-1.5 rounded-full bg-rose-400" />}
        <button
          type="button"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onDismiss(item.id);
          }}
          title="Dismiss notification"
          aria-label={`Dismiss ${item.title}`}
          className="-mr-1 -mt-1 rounded-md p-1 text-zinc-600 transition hover:bg-white/[0.08] hover:text-zinc-200"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
};

const NavbarImpl: React.FC<NavbarProps> = ({
  currentTab,
  backdropImage,
  backdropMode,
  backdropEmitter,
  blurEnabled = true,
  onSelectTab,
  onOpenSettings,
  onSelectSearchItem,
  isWhisperActive,
  downloadsActive,
  p2pIndicator,
  notifications,
  onNotificationRead,
  onDismissNotification,
  onMarkAllNotificationsRead,
  onClearNotifications,
  onNotificationAction,
  dismissRef,
}) => {
  const [query, setQuery] = useState('');
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [bellRinging, setBellRinging] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);

  useEffect(() => {
    setNotificationDrawerOpen(notificationsOpen);
    return () => setNotificationDrawerOpen(false);
  }, [notificationsOpen]);

  useEffect(() => {
    if (!dismissRef) return;
    dismissRef.current = () => {
      if (notificationsOpen || searchOpen) {
        setNotificationsOpen(false);
        setSearchOpen(false);
        return true;
      }
      return false;
    };
    return () => {
      dismissRef.current = null;
    };
  }, [dismissRef, notificationsOpen, searchOpen]);

  useEffect(() => {
    let timerId: number | null = null;
    const unsubscribe = subscribeToastArrival(() => {
      setBellRinging(false);
      window.requestAnimationFrame(() => {
        setBellRinging(true);
      });
      if (timerId !== null) window.clearTimeout(timerId);
      timerId = window.setTimeout(() => {
        setBellRinging(false);
      }, 760);
    });
    return () => {
      unsubscribe();
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, []);
  const [windowMaximized, setWindowMaximized] = useState(false);
  const [recentSearches, setRecentSearches] = useState<RailItem[]>(() => loadRecentSearches());
  const searchBoxRef = useRef<HTMLDivElement>(null);
  const notificationsRef = useRef<HTMLDivElement>(null);
  // Scroll progress updates flow directly to the backdrop DOM refs so Navbar
  // never re-renders during scroll.
  const backdropImgWrapRef = useRef<HTMLDivElement>(null);
  const backdropTintRef = useRef<HTMLDivElement>(null);
  const backdropVignetteRef = useRef<HTMLDivElement>(null);
  const backdropModeRef = useRef(backdropMode);
  backdropModeRef.current = backdropMode;

  const applyBackdropProgress = useCallback((progress: number) => {
    const p = Math.max(0, Math.min(1, progress));
    const mode = backdropModeRef.current;
    const imgWrap = backdropImgWrapRef.current;
    if (imgWrap) {
      imgWrap.style.opacity = String((mode === 'anime' ? 0.4 : 0.25) * p);
      imgWrap.style.transform = `translate3d(0, ${(p - 1) * 72}px, 0)`;
      imgWrap.style.visibility = p <= 0.001 ? 'hidden' : 'visible';
    }
    const tint = backdropTintRef.current;
    if (tint) {
      tint.style.opacity = String((mode === 'anime' ? 0.45 : 0.7) * p);
      tint.style.visibility = p <= 0.001 ? 'hidden' : 'visible';
    }
    const vignette = backdropVignetteRef.current;
    if (vignette) {
      vignette.style.visibility = p <= 0.001 ? 'hidden' : 'visible';
    }
  }, []);

  // Ticker for relative notification timestamps — runs only while the
  // notifications drawer is open, so closed labels cost nothing.
  const [nowTick, setNowTick] = useState(() => Date.now());

  useEffect(() => {
    if (!notificationsOpen) return;
    setNowTick(Date.now());
    const timer = window.setInterval(() => setNowTick(Date.now()), 5000);
    return () => window.clearInterval(timer);
  }, [notificationsOpen]);

  useEffect(() => {
    if (!backdropEmitter) return;
    const emitter = backdropEmitter.current;
    const listener = (progress: number) => applyBackdropProgress(progress);
    emitter.listeners.add(listener);
    applyBackdropProgress(emitter.value);
    return () => {
      emitter.listeners.delete(listener);
    };
  }, [backdropEmitter, applyBackdropProgress]);

  useEffect(() => {
    applyBackdropProgress(backdropEmitter?.current.value ?? 1);
  }, [backdropImage, backdropMode, blurEnabled, backdropEmitter, applyBackdropProgress]);

  useEffect(() => {
    let mounted = true;
    window.electronAPI?.isWindowMaximized().then((value) => {
      if (mounted) setWindowMaximized(value);
    }).catch(() => {});
    const unsubscribe = window.electronAPI?.onWindowMaximizedChange((value) => setWindowMaximized(value));
    return () => {
      mounted = false;
      unsubscribe?.();
    };
  }, []);
  // Hover prefetch for search/recent rows: a resting cursor (200 ms) warms
  // the episodes pipeline before the click; moving through the list cancels.
  const warmTimersRef = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const armWarm = (anilistId: number) => {
    if (warmTimersRef.current.has(anilistId)) return;
    const timer = setTimeout(() => {
      warmTimersRef.current.delete(anilistId);
      window.electronAPI?.warmRemoteEpisodes?.(anilistId);
    }, 200);
    warmTimersRef.current.set(anilistId, timer);
  };
  const cancelWarm = (anilistId: number) => {
    const timer = warmTimersRef.current.get(anilistId);
    if (timer) {
      clearTimeout(timer);
      warmTimersRef.current.delete(anilistId);
    }
  };
  const { results, loading } = useCatalogSearch(query);
  const unreadCount = useMemo(() => notifications.filter((item) => !item.read).length, [notifications]);
  const notificationTone = (item: AppNotification) => item.tone || (
    item.kind === 'airing' ? (item.finalEpisode ? 'purple' : 'green')
      : item.kind === 'follow' ? 'green'
      : item.kind === 'whisper' ? 'purple'
        : item.state === 'error' ? 'red'
          : item.state === 'completed' ? 'green' : 'cyan'
  );
  const toneClasses: Record<string, { icon: string; card: string }> = {
    green: { icon: 'bg-emerald-400/10 text-emerald-300', card: 'border-emerald-400/15' },
    purple: { icon: 'bg-violet-400/10 text-violet-300', card: 'border-violet-400/20' },
    blue: { icon: 'bg-sky-400/10 text-sky-300', card: 'border-sky-400/15' },
    red: { icon: 'bg-red-400/10 text-red-300', card: 'border-red-400/15' },
    amber: { icon: 'bg-amber-400/10 text-amber-300', card: 'border-amber-400/15' },
    cyan: { icon: 'bg-cyan-400/10 text-cyan-300', card: 'border-cyan-400/15' },
  };

  const recordRecentSearch = (item: RailItem) => {
    setRecentSearches((prev) => {
      const next = [item, ...prev.filter((entry) => entry.anilistId !== item.anilistId)].slice(0, RECENT_SEARCHES_LIMIT);
      try { localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(next)); } catch {}
      return next;
    });
  };

  // Click anywhere outside a panel (or Escape) closes it. Both panels are
  // mutually exclusive: opening one dismisses the other.
  useEffect(() => {
    if (!searchOpen && !notificationsOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (searchOpen && searchBoxRef.current && !searchBoxRef.current.contains(target)) setSearchOpen(false);
      if (notificationsOpen && notificationsRef.current && !notificationsRef.current.contains(target)) setNotificationsOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setSearchOpen(false);
        setNotificationsOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [searchOpen, notificationsOpen]);

  const initialBackdropProgress = Math.max(0, Math.min(1, backdropEmitter?.current.value ?? 1));

  return (
    <header
      className="absolute inset-x-0 top-0 z-50 flex h-[72px] select-none items-center justify-between gap-2 xl:gap-4 2xl:gap-6 border-b border-white/[0.06] pl-4 xl:pl-6 2xl:pl-8 [-webkit-app-region:drag]"
    >
      {/* Dedicated GPU-isolated backdrop layer: decouples the blurred header
          surface from interactive controls, animated beams, and popovers. */}
      <div
        aria-hidden
        className={`pointer-events-none absolute inset-0 z-0 overflow-hidden [contain:layout_style] ${
          blurEnabled
            ? `backdrop-saturate-[1.35] ${backdropImage ? 'bg-[#0a070e]/55 backdrop-blur-[20px]' : 'bg-[#0a070e]/75 backdrop-blur-[20px]'}`
            : // No glass blur: keep the header fully solid/opaque with no translucent banner bleeding through.
              'bg-[#0a070e]'
        }`}
      >
        {blurEnabled && backdropImage && (
          <>
            <div
              ref={backdropImgWrapRef}
              className="absolute inset-0 will-change-[transform,opacity]"
              style={{
                opacity: (backdropMode === 'anime' ? 0.4 : 0.25) * initialBackdropProgress,
                transform: `translate3d(0, ${(initialBackdropProgress - 1) * 72}px, 0)`,
                visibility: initialBackdropProgress <= 0.001 ? 'hidden' : 'visible',
              }}
            >
              <FadeImage
                src={backdropImage}
                alt=""
                loading="eager"
                decoding="async"
                fadeClassName="transition-opacity duration-500 ease-out motion-reduce:transition-none"
                className={`h-full w-full object-cover [transform:scale(1.25)_translateZ(0)] ${backdropMode === 'anime' ? 'blur-[7px] saturate-125' : 'blur-[14px] saturate-150'}`}
              />
            </div>
            <div
              ref={backdropTintRef}
              className="absolute inset-0 bg-[#101116] will-change-[opacity]"
              style={{
                opacity: (backdropMode === 'anime' ? 0.45 : 0.7) * initialBackdropProgress,
                visibility: initialBackdropProgress <= 0.001 ? 'hidden' : 'visible',
              }}
            />
            <div
              ref={backdropVignetteRef}
              className="absolute inset-0 bg-gradient-to-b from-[#0F0B15]/20 via-transparent to-[#0F0B15]/35"
              style={{
                visibility: initialBackdropProgress <= 0.001 ? 'hidden' : 'visible',
              }}
            />
          </>
        )}
      </div>
      {/* Brand Logo & Name */}
      <div className="relative z-10 flex shrink-0 cursor-pointer items-center space-x-3 [-webkit-app-region:no-drag]" onClick={() => onSelectTab('home')}>
        <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-rose-300/25 bg-gradient-to-br from-rose-500/40 via-plum-900/50 to-rose-500/20 shadow-lg shadow-black/40">
            <img src="./kaiko-mark.svg" alt="" draggable={false} className="h-full w-full object-cover" />
        </div>
        <div className="flex items-center space-x-2">
          <span className="font-bold tracking-tight text-xl text-zinc-100">
            Kai<span className="text-rose-400">ko</span>
          </span>
        </div>
      </div>

      <div ref={searchBoxRef} className="relative z-10 hidden min-w-[140px] max-w-[420px] xl:max-w-[480px] 2xl:max-w-[560px] flex-1 xl:block 2xl:mx-2 [-webkit-app-region:no-drag]">
        <Search className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" />
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onFocus={() => { setSearchOpen(true); setNotificationsOpen(false); }}
          placeholder="Search anime or episodes..."
          className="w-full rounded-full border border-white/[0.09] bg-[#0f0b15]/70 py-2.5 pl-11 pr-4 text-xs text-zinc-200 shadow-inner outline-none transition placeholder:text-zinc-500 focus:border-rose-400/50 focus:ring-2 focus:ring-rose-500/20"
        />
        {searchOpen && !query.trim() && recentSearches.length > 0 && <div className="glass-dropdown animate-pop-in absolute left-0 right-0 top-full z-50 mt-2 overflow-hidden rounded-2xl p-1.5">
          <p className="flex items-center gap-1.5 px-3 pb-1 pt-2 text-[10px] font-bold uppercase tracking-wider text-zinc-500"><History className="h-3 w-3" /> Recent</p>
          {recentSearches.map((item) => <button key={item.anilistId} onClick={() => { recordRecentSearch(item); onSelectSearchItem(item); setQuery(''); setSearchOpen(false) }} onMouseEnter={() => armWarm(item.anilistId)} onMouseLeave={() => cancelWarm(item.anilistId)} className="flex w-full items-center gap-3 rounded-xl p-2 text-left transition hover:bg-white/[0.07]">
            <span className="h-12 w-9 shrink-0 overflow-hidden rounded-md bg-zinc-900">{item.posterUrl && <FadeImage src={item.posterUrl} alt="" className="h-full w-full object-cover" />}</span>
            <span className="min-w-0"><span className="block truncate text-xs font-semibold text-zinc-100">{item.title}</span><span className="mt-1 block text-[10px] text-zinc-500">{item.seasonYear ?? 'Anime'}{item.format ? ` · ${item.format}` : ''}</span></span>
          </button>)}
        </div>}
        {searchOpen && query.trim() && <div className="glass-dropdown animate-pop-in absolute left-0 right-0 top-full z-50 mt-2 overflow-hidden rounded-2xl p-1.5">
          {loading ? <p className="px-3 py-4 text-xs text-zinc-500">Searching…</p> : results.length === 0 ? <p className="px-3 py-4 text-xs text-zinc-500">No matching anime</p> : results.slice(0, 7).map((item) => <button key={item.anilistId} onClick={() => { recordRecentSearch(item); onSelectSearchItem(item); setQuery(''); setSearchOpen(false) }} onMouseEnter={() => armWarm(item.anilistId)} onMouseLeave={() => cancelWarm(item.anilistId)} className="flex w-full items-center gap-3 rounded-xl p-2 text-left transition hover:bg-white/[0.07]">
            <span className="h-12 w-9 shrink-0 overflow-hidden rounded-md bg-zinc-900">{item.posterUrl && <FadeImage src={item.posterUrl} alt="" className="h-full w-full object-cover" />}</span>
            <span className="min-w-0"><span className="block truncate text-xs font-semibold text-zinc-100">{item.title}</span><span className="mt-1 block text-[10px] text-zinc-500">{item.seasonYear ?? 'Anime'}{item.format ? ` · ${item.format}` : ''}</span></span>
          </button>)}
        </div>}
      </div>

      {/* Main Navigation Tabs */}
      <nav className="relative z-10 flex h-[46px] shrink-0 items-center gap-0.5 xl:gap-1 whitespace-nowrap rounded-full border border-white/[0.08] bg-black/25 p-1.5 shadow-inner shadow-black/30 [-webkit-app-region:no-drag]">
        <button
          onClick={() => onSelectTab('home')}
          className={`flex h-8 shrink-0 items-center space-x-1.5 xl:space-x-2 whitespace-nowrap px-2.5 xl:px-3 2xl:px-4 py-1.5 rounded-md rounded-l-full text-xs xl:text-[13px] 2xl:text-sm font-medium transition-all ${
            currentTab === 'home'
              ? 'bg-[linear-gradient(135deg,#FF1E6D_0%,#A31246_100%)] text-white shadow-[0_0_22px_rgba(255,30,109,0.38)]'
              : 'text-zinc-400 hover:bg-white/5 hover:text-zinc-100'
          }`}
        >
          <House className="w-4 h-4 shrink-0" />
          <span>Home</span>
        </button>

        <button
          onClick={() => onSelectTab('discover')}
          className={`flex h-8 shrink-0 items-center space-x-1.5 xl:space-x-2 whitespace-nowrap rounded-md px-2.5 xl:px-3 2xl:px-4 py-1.5 text-xs xl:text-[13px] 2xl:text-sm font-medium transition-all ${
            currentTab === 'discover'
              ? 'bg-[linear-gradient(135deg,#FF1E6D_0%,#A31246_100%)] text-white shadow-[0_0_22px_rgba(255,30,109,0.38)]'
              : 'text-zinc-400 hover:bg-white/5 hover:text-zinc-100'
          }`}
        >
          <Compass className="h-4 w-4 shrink-0" />
          <span>Discover</span>
        </button>

        <button
          onClick={() => onSelectTab('library')}
          className={`flex h-8 shrink-0 items-center space-x-1.5 xl:space-x-2 whitespace-nowrap px-2.5 xl:px-3 2xl:px-4 py-1.5 rounded-md text-xs xl:text-[13px] 2xl:text-sm font-medium transition-all ${
            currentTab === 'library'
              ? 'bg-[linear-gradient(135deg,#FF1E6D_0%,#A31246_100%)] text-white shadow-[0_0_22px_rgba(255,30,109,0.38)]'
              : 'text-zinc-400 hover:bg-white/5 hover:text-zinc-100'
          }`}
        >
          <Film className="w-4 h-4 shrink-0" />
          <span>Library</span>
        </button>

        <button
          onClick={() => onSelectTab('schedule')}
          className={`flex h-8 shrink-0 items-center space-x-1.5 xl:space-x-2 whitespace-nowrap px-2.5 xl:px-3 2xl:px-4 py-1.5 rounded-md text-xs xl:text-[13px] 2xl:text-sm font-medium transition-all ${
            currentTab === 'schedule'
              ? 'bg-[linear-gradient(135deg,#FF1E6D_0%,#A31246_100%)] text-white shadow-[0_0_22px_rgba(255,30,109,0.38)]'
              : 'text-zinc-400 hover:bg-white/5 hover:text-zinc-100'
          }`}
        >
          <CalendarDays className="w-4 h-4 shrink-0" />
          <span>Schedule</span>
        </button>

        <button
          onClick={() => onSelectTab('downloads')}
          className={`relative flex h-8 shrink-0 items-center space-x-1.5 xl:space-x-2 whitespace-nowrap px-2.5 xl:px-3 2xl:px-4 py-1.5 rounded-md text-xs xl:text-[13px] 2xl:text-sm font-medium transition-all ${
            currentTab === 'downloads'
              ? 'bg-[linear-gradient(135deg,#FF1E6D_0%,#A31246_100%)] text-white shadow-[0_0_22px_rgba(255,30,109,0.38)]'
              : downloadsActive
                ? 'bg-rose-500/[0.06] text-zinc-200 shadow-[0_0_10px_rgba(255,30,109,0.12)] hover:bg-white/5 hover:text-zinc-100'
                : 'text-zinc-400 hover:bg-white/5 hover:text-zinc-100'
          }`}
        >
          {downloadsActive && (
            <span aria-hidden className="download-beam-mask">
              <span className={`download-beam-arc ${currentTab === 'downloads' ? 'download-beam-arc--active' : ''}`} />
            </span>
          )}
          <HardDrive className={`w-4 h-4 shrink-0 ${downloadsActive && currentTab !== 'downloads' ? 'text-rose-300/85' : ''}`} />
          <span>Downloads</span>
        </button>

        <button
          onClick={() => onSelectTab('whisper')}
          className={`relative flex h-8 shrink-0 items-center space-x-1.5 xl:space-x-2 whitespace-nowrap px-2.5 xl:px-3 2xl:px-4 py-1.5 rounded-md rounded-r-full text-xs xl:text-[13px] 2xl:text-sm font-medium transition-all ${
            currentTab === 'whisper'
              ? 'bg-[linear-gradient(135deg,#FF1E6D_0%,#A31246_100%)] text-white shadow-[0_0_22px_rgba(255,30,109,0.38)]'
              : 'text-zinc-400 hover:bg-white/5 hover:text-zinc-100'
          }`}
        >
          <Sparkles className="w-4 h-4 shrink-0 text-rose-300" />
          <span>Whisper Studio</span>
          {isWhisperActive && (
            <span className="flex h-2 w-2 shrink-0 relative">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-red-400 opacity-75"></span>
              <span className="relative inline-flex rounded-full h-2 w-2 bg-red-500"></span>
            </span>
          )}
        </button>
      </nav>

      {/* Right Action Icons */}
      <div className="relative z-10 flex shrink-0 items-center space-x-1.5 sm:space-x-2.5 [-webkit-app-region:no-drag]">
        {p2pIndicator?.enabled && !downloadsActive && p2pIndicator.status !== 'Idle' && (
          <div
            title={p2pIndicator.status}
            className={`hidden 2xl:flex shrink-0 whitespace-nowrap items-center space-x-1.5 px-2.5 py-1 rounded-full border text-xs font-medium transition-colors ${p2pIndicator.bgColor} ${p2pIndicator.textColor}`}
          >
            {p2pIndicator.icon === 'ShieldCheck' ? (
              <ShieldCheck className="w-3.5 h-3.5" />
            ) : p2pIndicator.icon === 'ShieldAlert' ? (
              <ShieldAlert className="w-3.5 h-3.5" />
            ) : p2pIndicator.icon === 'HardDrive' ? (
              <HardDrive className="w-3.5 h-3.5" />
            ) : null}
            <span>{p2pIndicator.status}</span>
          </div>
        )}

        <div ref={notificationsRef} className="relative">
          <button
            type="button"
            data-notification-bell="true"
            onClick={() => { setNotificationsOpen((open) => !open); setSearchOpen(false); }}
            title={unreadCount ? `${unreadCount} unread notifications` : 'Notifications'}
            aria-label="Notifications"
            className="relative rounded-lg p-2 text-zinc-400 transition hover:bg-zinc-800/80 hover:text-white"
          >
            {bellRinging && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 rounded-lg border border-rose-400/60 bg-rose-500/10 animate-bell-ripple"
              />
            )}
            <Bell className={bellRinging ? 'h-5 w-5 text-rose-300 animate-bell-ring' : 'h-5 w-5'} />
            {unreadCount > 0 && <span className="absolute right-1 top-1 h-2 w-2 rounded-full bg-rose-400 ring-2 ring-[#0F0B15]" />}
          </button>
          {notificationsOpen && (
            <div data-notifications-drawer="true" className="glass-dropdown animate-pop-in absolute right-0 top-full z-[80] mt-3 w-[min(92vw,440px)] overflow-hidden rounded-2xl">
              <div className="flex items-center justify-between border-b border-white/[0.08] px-4 py-3">
                <div>
                  <p className="text-[15px] font-bold text-white">Notifications</p>
                  <p className="mt-0.5 text-[10px] text-zinc-500">{unreadCount ? `${unreadCount} unread` : 'You’re all caught up'}</p>
                </div>
                <div className="flex items-center gap-1">
                  <button type="button" onClick={onMarkAllNotificationsRead} title="Mark all as read" className="rounded-lg p-2 text-zinc-500 transition hover:bg-white/[0.06] hover:text-zinc-200"><CheckCheck className="h-4 w-4" /></button>
                  <button type="button" onClick={onClearNotifications} title="Clear notifications" className="rounded-lg p-2 text-zinc-500 transition hover:bg-white/[0.06] hover:text-rose-300"><Trash2 className="h-4 w-4" /></button>
                </div>
              </div>
              {/* overflow-x-hidden: a swipe-translated card counts toward the
                  scrollable overflow region and would spawn a horizontal
                  scrollbar mid-drag; clip it instead. */}
              <div className="max-h-[min(65vh,520px)] overflow-y-auto overflow-x-hidden p-2">
                {notifications.length === 0 ? (
                  <p className="px-4 py-10 text-center text-xs text-zinc-500">Download and airing updates will appear here.</p>
                ) : notifications.map((item) => (
                  <NotificationRow
                    key={item.id}
                    item={item}
                    toneClass={toneClasses[notificationTone(item)]?.icon || 'bg-zinc-400/10 text-zinc-300'}
                    now={nowTick}
                    onRead={onNotificationRead}
                    onOpen={(entry) => { onNotificationAction(entry); setNotificationsOpen(false); }}
                    onDismiss={onDismissNotification}
                  />
                ))}
              </div>
            </div>
          )}
        </div>

        <button
          onClick={onOpenSettings}
          title="App Settings"
          className="p-2 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-800/80 transition-colors"
        >
          <SettingsIcon className="w-5 h-5" />
        </button>
      </div>

      <div aria-label="Window controls" className="relative z-10 flex h-10 shrink-0 self-start items-stretch overflow-hidden [-webkit-app-region:no-drag]">
        <button
          type="button"
          onClick={() => { void window.electronAPI?.minimizeWindow(); }}
          title="Minimize"
          aria-label="Minimize window"
          className="flex w-[46px] items-center justify-center text-zinc-300/75 transition-colors hover:bg-white/[0.08] hover:text-white [-webkit-app-region:no-drag]"
        >
          <Minus className="h-4 w-4" />
        </button>
        <button
          type="button"
          onClick={() => { void window.electronAPI?.toggleMaximizeWindow().then(setWindowMaximized); }}
          title={windowMaximized ? 'Restore' : 'Maximize'}
          aria-label={windowMaximized ? 'Restore window' : 'Maximize window'}
          className="flex w-[46px] items-center justify-center text-zinc-300/75 transition-colors hover:bg-white/[0.08] hover:text-white [-webkit-app-region:no-drag]"
        >
          {windowMaximized ? <Copy className="h-3.5 w-3.5" /> : <Square className="h-3.5 w-3.5" />}
        </button>
        <button
          type="button"
          onClick={() => { void window.electronAPI?.closeWindow(); }}
          title="Close"
          aria-label="Close window"
          className="flex w-[46px] items-center justify-center text-zinc-300/75 transition-colors hover:bg-rose-500 hover:text-white [-webkit-app-region:no-drag]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </header>
  );
};

// Memoized: App re-renders (P2P bursts, notifications, tab switches) must not
// reconcile the whole navbar; scroll progress arrives via the emitter above.
export const Navbar = React.memo(NavbarImpl);
