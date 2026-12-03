import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bell, Bookmark, Film, Heart, Play, Star } from 'lucide-react';
import type { CatalogTrailer } from '../../types';
import type { LocalBadgeState } from '../../hooks/useLocalStatus';
import { useCardActions } from '../../contexts/CardActionsContext';
import { isScrollActive, markScrollActivity } from '../../utils/scrollState';
import { cancelHoverDetailPrefetch, scheduleHoverDetailPrefetch } from '../../utils/hoverPrefetch';
import { resolveMediaBadge, type MediaBadgeInfo } from '../../utils/mediaBadges';
import { StatusBadges } from './StatusBadges';
import {
  computeAbsoluteHoverCardPosition,
  computeHoverCardPosition,
  formatMediaKind,
  formatSeasonLabel,
  normalizeWheelDelta,
  stripHtmlDescription,
} from '../../utils/hoverCard';

export interface HoverCardData {
  anilistId?: number | null;
  idMal?: number | null;
  title: string;
  posterUrl?: string | null;
  bannerUrl?: string | null;
  trailer?: CatalogTrailer | null;
  description?: string | null;
  format?: string | null;
  status?: string | null;
  episodesCount?: number | null;
  airedEpisodes?: number | null;
  season?: string | null;
  seasonYear?: number | null;
  averageScore?: number | null;
  genres?: string[];
  badgeState?: LocalBadgeState | null;
  isLocal?: boolean;
  localEpisodesCount?: number | null;
  hasDubAudio?: boolean;
  mediaBadge?: MediaBadgeInfo | null;
}

export interface AnimeHoverCardPortalProps {
  anchorEl: HTMLElement | null;
  open: boolean;
  data: HoverCardData;
  onPrimaryClick: () => void;
  onClose: () => void;
  onExited?: () => void;
  onPointerEnterCard: () => void;
  onPointerLeaveCard: () => void;
}

const DEFAULT_CARD_SIZE = { width: 348, height: 396 };
const HOVER_EXIT_MS = 135;
const MAX_DECODED_BANNER_CACHE = 200;

interface Placement {
  coords: { left: number; top: number };
  origin: string;
  isAbsolute: boolean;
}

function computeTransformOrigin(
  anchor: { left: number; top: number; width: number; height: number },
  coords: { left: number; top: number },
  cardSize: { width: number; height: number },
): string {
  const rawX = anchor.left + anchor.width / 2 - coords.left;
  const rawY = anchor.top + anchor.height / 2 - coords.top;
  const clampedX = Math.round(Math.max(16, Math.min(cardSize.width - 16, rawX)));
  const clampedY = Math.round(Math.max(16, Math.min(cardSize.height - 16, rawY)));
  return `${clampedX}px ${clampedY}px`;
}

// Single lightweight global pointer + scroll-settle tracker so scrolling a page
// beneath a stationary cursor automatically reveals the newly hovered card.
const hoverAnchorRegistry = new WeakMap<HTMLElement, () => void>();
const pendingHoverCancelRegistry = new Set<() => void>();
const lastPointerPos = { x: 0, y: 0, active: false };
let primaryPointerDown = false;
let scrollSettleTimer: number | null = null;
let scrollTrackerInstalled = false;

export function isPrimaryPointerDown(): boolean {
  return primaryPointerDown;
}

function cancelAllPendingHoverTimers(): void {
  if (scrollSettleTimer != null) {
    window.clearTimeout(scrollSettleTimer);
    scrollSettleTimer = null;
  }
  if (pendingHoverCancelRegistry.size === 0) return;
  for (const cancelFn of [...pendingHoverCancelRegistry]) {
    cancelFn();
  }
}

export function registerPendingHoverCancel(cancelFn: () => void): () => void {
  pendingHoverCancelRegistry.add(cancelFn);
  return () => {
    pendingHoverCancelRegistry.delete(cancelFn);
  };
}

export function scheduleScrollSettleHoverCheck(delayMs = 170): void {
  if (typeof window === 'undefined') return;
  ensureScrollHoverTracker();
  if (scrollSettleTimer != null) {
    window.clearTimeout(scrollSettleTimer);
  }
  scrollSettleTimer = window.setTimeout(() => {
    scrollSettleTimer = null;
    if (primaryPointerDown || !lastPointerPos.active || document.hidden) return;
    if (isScrollActive()) {
      scheduleScrollSettleHoverCheck(60);
      return;
    }
    if (document.querySelector('[data-modal="true"], [aria-modal="true"]')) return;
    const hit = document.elementFromPoint(lastPointerPos.x, lastPointerPos.y) as HTMLElement | null;
    const anchor = hit?.closest('[data-hover-card-anchor]') as HTMLElement | null;
    if (!anchor) return;
    const callback = hoverAnchorRegistry.get(anchor);
    callback?.();
  }, delayMs);
}

function ensureScrollHoverTracker(): void {
  if (scrollTrackerInstalled || typeof window === 'undefined' || typeof document === 'undefined') return;
  scrollTrackerInstalled = true;

  window.addEventListener(
    'pointerdown',
    (event: PointerEvent) => {
      if (event.button !== 0) return;
      primaryPointerDown = true;
      cancelAllPendingHoverTimers();
    },
    { capture: true, passive: true },
  );

  window.addEventListener(
    'pointerup',
    (event: PointerEvent) => {
      if (event.button === 0 || primaryPointerDown) {
        primaryPointerDown = false;
      }
    },
    { capture: true, passive: true },
  );

  window.addEventListener(
    'pointercancel',
    () => {
      primaryPointerDown = false;
    },
    { capture: true, passive: true },
  );

  window.addEventListener(
    'pointermove',
    (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      lastPointerPos.x = event.clientX;
      lastPointerPos.y = event.clientY;
      lastPointerPos.active = true;
    },
    { passive: true },
  );

  window.addEventListener(
    'wheel',
    (event: WheelEvent) => {
      if (event.clientX !== 0 || event.clientY !== 0) {
        lastPointerPos.x = event.clientX;
        lastPointerPos.y = event.clientY;
        lastPointerPos.active = true;
      }
      cancelAllPendingHoverTimers();
      scheduleScrollSettleHoverCheck(170);
    },
    { capture: true, passive: true },
  );

  document.addEventListener('mouseleave', () => {
    lastPointerPos.active = false;
  });

  window.addEventListener('blur', () => {
    primaryPointerDown = false;
    lastPointerPos.active = false;
  });

  window.addEventListener(
    'scroll',
    () => {
      cancelAllPendingHoverTimers();
      scheduleScrollSettleHoverCheck(170);
    },
    { capture: true, passive: true },
  );
}

export function syncPointerPosition(clientX: number, clientY: number): void {
  if (clientX === 0 && clientY === 0) return;
  lastPointerPos.x = clientX;
  lastPointerPos.y = clientY;
  lastPointerPos.active = true;
}

export function isPointerOverElement(el: HTMLElement | null): boolean {
  if (!el || typeof document === 'undefined' || !document.body.contains(el)) return false;
  if (!lastPointerPos.active) return true;
  const hit = document.elementFromPoint(lastPointerPos.x, lastPointerPos.y) as HTMLElement | null;
  if (!hit) return false;
  return el === hit || el.contains(hit);
}

/**
 * Registers a card element to receive a callback when page or rail scrolling
 * settles while the user's stationary cursor rests over it.
 */
export function registerHoverCardAnchor(el: HTMLElement | null, onScrollSettleHover: () => void): () => void {
  if (!el) return () => {};
  ensureScrollHoverTracker();
  hoverAnchorRegistry.set(el, onScrollSettleHover);
  return () => {
    if (hoverAnchorRegistry.get(el) === onScrollSettleHover) {
      hoverAnchorRegistry.delete(el);
    }
  };
}

// Module-level coordinator guarantees at most one expanded preview card is visible at any time.
let activeCloseCallback: (() => void) | null = null;
const decodedBannerUrls = new Set<string>();
const inFlightPreloads = new Set<string>();

function markBannerDecoded(url: string): void {
  if (decodedBannerUrls.size >= MAX_DECODED_BANNER_CACHE) {
    const oldest = decodedBannerUrls.values().next().value;
    if (oldest !== undefined) decodedBannerUrls.delete(oldest);
  }
  decodedBannerUrls.add(url);
}

/**
 * Preloads and decodes a hover banner offscreen during hover intent so the
 * expanded preview card fades the full banner in cleanly instead of painting progressively.
 */
export function preloadHoverBanner(url?: string | null): void {
  if (!url || typeof Image === 'undefined') return;
  if (decodedBannerUrls.has(url) || inFlightPreloads.has(url)) return;
  inFlightPreloads.add(url);
  const img = new Image();
  img.decoding = 'async';
  const finalize = (success: boolean) => {
    inFlightPreloads.delete(url);
    if (success) markBannerDecoded(url);
  };
  img.onload = () => {
    const decodePromise = typeof img.decode === 'function' ? img.decode() : Promise.resolve();
    decodePromise.then(
      () => finalize(true),
      () => finalize(true),
    );
  };
  img.onerror = () => finalize(false);
  img.src = url;
}

export const AnimeHoverCardPortal: React.FC<AnimeHoverCardPortalProps> = ({
  anchorEl,
  open,
  data,
  onPrimaryClick,
  onClose,
  onExited,
  onPointerEnterCard,
  onPointerLeaveCard,
}) => {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const {
    isFollowed,
    isFavourite,
    getWatchlistStatus,
    toggleFollow,
    toggleFavourite,
    toggleSave,
    watchTrailer,
  } = useCardActions();

  const [fallbackLevel, setFallbackLevel] = useState<0 | 1 | 2 | 3>(0);
  const [placement, setPlacement] = useState<Placement | null>(null);
  const lastPlacementRef = useRef<Placement | null>(null);
  const [isClosing, setIsClosing] = useState(false);
  const wasOpenRef = useRef(false);
  const exitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointerDownOnCardRef = useRef(false);
  const pointerDownClearTimerRef = useRef<number | null>(null);
  const onExitedRef = useRef(onExited);
  onExitedRef.current = onExited;
  const bannerImgRef = useRef<HTMLImageElement | null>(null);

  useEffect(() => () => {
    if (pointerDownClearTimerRef.current != null) {
      window.clearTimeout(pointerDownClearTimerRef.current);
      pointerDownClearTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    const anilistId = data.anilistId;
    if (!open || typeof anilistId !== 'number' || anilistId <= 0) return;
    scheduleHoverDetailPrefetch({
      anilistId,
      bannerUrl: data.bannerUrl ?? null,
    });
    return () => {
      cancelHoverDetailPrefetch(anilistId);
    };
  }, [open, data.anilistId, data.bannerUrl]);

  // Reset image fallback chain whenever the displayed title/artwork changes
  useEffect(() => {
    setFallbackLevel(0);
  }, [data.anilistId, data.title, data.bannerUrl, data.posterUrl]);

  const bannerCandidates = useMemo(() => {
    const candidates: Array<{ url: string; isPortraitPoster: boolean }> = [];
    if (data.bannerUrl) candidates.push({ url: data.bannerUrl, isPortraitPoster: false });
    if (data.trailer?.thumbnail && data.trailer.thumbnail !== data.bannerUrl) {
      candidates.push({ url: data.trailer.thumbnail, isPortraitPoster: false });
    }
    if (data.posterUrl) candidates.push({ url: data.posterUrl, isPortraitPoster: true });
    return candidates;
  }, [data.bannerUrl, data.trailer?.thumbnail, data.posterUrl]);

  const activeArt = bannerCandidates[fallbackLevel] ?? null;
  const activeArtUrl = activeArt?.url ?? null;
  const activeArtUrlRef = useRef<string | null>(activeArtUrl);
  activeArtUrlRef.current = activeArtUrl;

  const [artLoaded, setArtLoaded] = useState<boolean>(() =>
    Boolean(activeArtUrl && decodedBannerUrls.has(activeArtUrl)),
  );

  // Sync decoded state immediately if cached or already complete in the DOM
  useLayoutEffect(() => {
    if ((!open && !isClosing) || !activeArtUrl) {
      if (!isClosing) setArtLoaded(false);
      return;
    }
    if (decodedBannerUrls.has(activeArtUrl)) {
      setArtLoaded(true);
      return;
    }
    const imgEl = bannerImgRef.current;
    if (imgEl && imgEl.complete && imgEl.naturalWidth > 0) {
      let cancelled = false;
      const decodePromise = typeof imgEl.decode === 'function' ? imgEl.decode() : Promise.resolve();
      decodePromise
        .catch(() => {})
        .finally(() => {
          markBannerDecoded(activeArtUrl);
          if (!cancelled && activeArtUrlRef.current === activeArtUrl) {
            setArtLoaded(true);
          }
        });
      return () => {
        cancelled = true;
      };
    }
    if (!isClosing) setArtLoaded(false);
  }, [open, isClosing, activeArtUrl]);

  // Smooth enter/exit lifecycle: keep portal mounted briefly during the 130ms exit transition
  useEffect(() => {
    if (open) {
      wasOpenRef.current = true;
      if (exitTimerRef.current) {
        clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
      setIsClosing(false);
      return;
    }
    if (!wasOpenRef.current) return;
    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reducedMotion) {
      wasOpenRef.current = false;
      setIsClosing(false);
      onExitedRef.current?.();
      return;
    }
    setIsClosing(true);
    exitTimerRef.current = setTimeout(() => {
      exitTimerRef.current = null;
      wasOpenRef.current = false;
      setIsClosing(false);
      onExitedRef.current?.();
    }, HOVER_EXIT_MS);
    return () => {
      if (exitTimerRef.current) {
        clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
    };
  }, [open]);

  // Ensure only one hover preview card is active across the entire application
  useEffect(() => {
    if (!open) {
      if (activeCloseCallback === onClose) {
        activeCloseCallback = null;
      }
      return;
    }
    if (activeCloseCallback && activeCloseCallback !== onClose) {
      activeCloseCallback();
    }
    activeCloseCallback = onClose;
    return () => {
      if (activeCloseCallback === onClose) {
        activeCloseCallback = null;
      }
    };
  }, [open, onClose]);

  const portalRootRef = useRef<HTMLElement | null>(null);
  const resolvedPortalRoot = anchorEl
    ? (anchorEl.closest('[data-hover-portal-root="true"]') as HTMLElement | null)
    : null;
  if (resolvedPortalRoot) {
    portalRootRef.current = resolvedPortalRoot;
  } else if (!open && !isClosing) {
    portalRootRef.current = null;
  }
  const portalTarget = resolvedPortalRoot ?? (isClosing ? portalRootRef.current : null);

  const buildPlacement = useCallback(
    (anchor: HTMLElement, rootEl: HTMLElement | null, cardSize: { width: number; height: number }): Placement => {
      const rect = anchor.getBoundingClientRect();
      const viewport = { width: window.innerWidth, height: window.innerHeight };
      if (rootEl) {
        const rootRect = rootEl.getBoundingClientRect();
        const abs = computeAbsoluteHoverCardPosition(
          { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
          { left: rootRect.left, top: rootRect.top },
          { left: rootEl.scrollLeft, top: rootEl.scrollTop },
          {
            clientWidth: rootEl.clientWidth,
            clientHeight: rootEl.clientHeight,
            scrollHeight: rootEl.scrollHeight,
          },
          viewport,
          cardSize,
          76,
        );
        return { coords: { left: abs.left, top: abs.top }, origin: abs.origin, isAbsolute: true };
      }
      const nextCoords = computeHoverCardPosition(
        { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
        viewport,
        cardSize,
        76,
      );
      return {
        coords: nextCoords,
        origin: computeTransformOrigin(rect, nextCoords, cardSize),
        isAbsolute: false,
      };
    },
    [],
  );

  const recalcPosition = useCallback(() => {
    if (!anchorEl) return;
    const rect = anchorEl.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;
    const el = cardRef.current;
    const cardSize = {
      width: el && el.offsetWidth > 0 ? el.offsetWidth : DEFAULT_CARD_SIZE.width,
      height: el && el.offsetHeight > 0 ? el.offsetHeight : DEFAULT_CARD_SIZE.height,
    };
    const nextPlacement = buildPlacement(anchorEl, resolvedPortalRoot, cardSize);
    lastPlacementRef.current = nextPlacement;
    setPlacement(nextPlacement);
  }, [anchorEl, resolvedPortalRoot, buildPlacement]);

  useLayoutEffect(() => {
    if (!open || !anchorEl) {
      if (!open && !isClosing) {
        setPlacement(null);
      }
      return;
    }
    recalcPosition();
  }, [open, isClosing, anchorEl, data.anilistId, data.title, recalcPosition]);

  // Dismiss cleanly when scrolling this container/rail, resizing, losing window focus, or pressing Escape
  useEffect(() => {
    if (!open) {
      pointerDownOnCardRef.current = false;
      return;
    }
    const handleDismiss = () => {
      if (pointerDownOnCardRef.current) return;
      onClose();
    };
    const handleImmediateDismiss = () => {
      pointerDownOnCardRef.current = false;
      onClose();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        pointerDownOnCardRef.current = false;
        onClose();
      }
    };
    const handleGlobalPointerEnd = (event: PointerEvent) => {
      if (!pointerDownOnCardRef.current) return;
      const endedInsideCard =
        event.type === 'pointerup' &&
        Boolean(event.target instanceof Node && cardRef.current?.contains(event.target));
      if (pointerDownClearTimerRef.current != null) {
        window.clearTimeout(pointerDownClearTimerRef.current);
      }
      // Keep true across the synchronous click event that immediately follows pointerup.
      pointerDownClearTimerRef.current = window.setTimeout(() => {
        pointerDownClearTimerRef.current = null;
        pointerDownOnCardRef.current = false;
      }, 0);
      if (!endedInsideCard) {
        onPointerLeaveCard();
      }
    };
    const scrollTarget = portalTarget;
    const railTarget = anchorEl?.closest('.horizontal-rail') as HTMLElement | null;
    if (scrollTarget) {
      scrollTarget.addEventListener('scroll', handleDismiss, { passive: true });
    } else {
      window.addEventListener('scroll', handleDismiss, { capture: true, passive: true });
    }
    if (railTarget && railTarget !== scrollTarget) {
      railTarget.addEventListener('scroll', handleDismiss, { passive: true });
    }
    window.addEventListener('resize', handleDismiss, { passive: true });
    window.addEventListener('blur', handleImmediateDismiss);
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    window.addEventListener('pointerup', handleGlobalPointerEnd, { capture: true });
    window.addEventListener('pointercancel', handleGlobalPointerEnd, { capture: true });
    return () => {
      if (scrollTarget) {
        scrollTarget.removeEventListener('scroll', handleDismiss);
      } else {
        window.removeEventListener('scroll', handleDismiss, true);
      }
      if (railTarget && railTarget !== scrollTarget) {
        railTarget.removeEventListener('scroll', handleDismiss);
      }
      window.removeEventListener('resize', handleDismiss);
      window.removeEventListener('blur', handleImmediateDismiss);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('pointerup', handleGlobalPointerEnd, true);
      window.removeEventListener('pointercancel', handleGlobalPointerEnd, true);
    };
  }, [open, onClose, onPointerLeaveCard, portalTarget, anchorEl]);

  const followed = isFollowed(data.anilistId);
  const favoured = isFavourite(data.anilistId, data.title);
  const watchlistStatus = getWatchlistStatus(data.anilistId);

  const actionPayload = useMemo(
    () => ({
      anilistId: data.anilistId ?? null,
      idMal: data.idMal ?? null,
      title: data.title,
      posterUrl: data.posterUrl ?? null,
      status: data.status ?? null,
      episodesCount: data.episodesCount ?? data.localEpisodesCount ?? null,
      trailer: data.trailer ?? null,
    }),
    [data.anilistId, data.idMal, data.title, data.posterUrl, data.status, data.episodesCount, data.localEpisodesCount, data.trailer],
  );

  const metadataTokens = useMemo(() => {
    const tokens: Array<{ key: string; label: string; isScore?: boolean }> = [];
    const kind = formatMediaKind(data.format) ?? (data.isLocal ? 'Local Series' : null);
    if (kind) tokens.push({ key: 'kind', label: kind });

    if (data.status === 'RELEASING' && data.airedEpisodes != null && data.episodesCount != null && data.episodesCount > 0) {
      tokens.push({ key: 'eps', label: `${data.airedEpisodes}/${data.episodesCount} Episodes` });
    } else if (typeof data.episodesCount === 'number' && data.episodesCount > 0) {
      tokens.push({
        key: 'eps',
        label: `${data.episodesCount} ${data.episodesCount === 1 ? 'Episode' : 'Episodes'}`,
      });
    } else if (typeof data.localEpisodesCount === 'number' && data.localEpisodesCount > 0) {
      tokens.push({
        key: 'eps',
        label: `${data.localEpisodesCount} ${data.localEpisodesCount === 1 ? 'Episode' : 'Episodes'}`,
      });
    }

    const seasonLabel = formatSeasonLabel(data.season, data.seasonYear);
    if (seasonLabel) tokens.push({ key: 'season', label: seasonLabel });

    if (typeof data.averageScore === 'number' && data.averageScore > 0) {
      tokens.push({ key: 'score', label: `${Math.round(data.averageScore)}%`, isScore: true });
    }
    return tokens;
  }, [data.format, data.isLocal, data.status, data.airedEpisodes, data.episodesCount, data.localEpisodesCount, data.season, data.seasonYear, data.averageScore]);

  const cleanDescription = useMemo(() => stripHtmlDescription(data.description), [data.description]);
  const visibleGenres = useMemo(() => (Array.isArray(data.genres) ? data.genres.slice(0, 3) : []), [data.genres]);

  const handleWheelOnCard = useCallback(
    (event: React.WheelEvent<HTMLDivElement>) => {
      if (!open) return;
      lastPointerPos.x = event.clientX;
      lastPointerPos.y = event.clientY;
      lastPointerPos.active = true;

      // Vertical wheel scrolls natively because this portal lives inside `[data-hover-portal-root]`.
      // Only horizontal gestures (trackpad X / Shift+Wheel) need forwarding to the enclosing rail.
      const isHorizontalIntent = event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY);
      if (isHorizontalIntent) {
        const rail = anchorEl?.closest('.horizontal-rail') as HTMLElement | null;
        if (rail && rail.scrollWidth > rail.clientWidth + 1) {
          const rawDelta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
          const dx = normalizeWheelDelta(rawDelta, event.deltaMode, rail.clientWidth);
          if (dx !== 0) {
            rail.scrollBy({ left: dx, behavior: 'auto' });
            markScrollActivity();
            scheduleScrollSettleHoverCheck(170);
            onClose();
            return;
          }
        }
      }

      if (!portalTarget) {
        onClose();
      }
    },
    [open, anchorEl, portalTarget, onClose],
  );

  if ((!open && !isClosing) || typeof document === 'undefined') return null;

  let displayPlacement = placement ?? lastPlacementRef.current;
  if (!displayPlacement) {
    if (!anchorEl) return null;
    displayPlacement = buildPlacement(anchorEl, portalTarget, DEFAULT_CARD_SIZE);
    lastPlacementRef.current = displayPlacement;
  }

  const isWatchableNow = Boolean(data.isLocal || data.badgeState?.isOnPc);
  const hasTopBadges = Boolean(
    data.mediaBadge ||
      data.hasDubAudio ||
      (data.badgeState &&
        (data.badgeState.isDownloading ||
          data.badgeState.isOnPc ||
          data.badgeState.isWatched ||
          Boolean(data.badgeState.mediaBadge || data.badgeState.hasDubAudio) ||
          (data.badgeState.releaseBadges?.length ?? 0) > 0)),
  );

  const watchlistStatusTitle = watchlistStatus
    ? watchlistStatus === 'planning'
      ? 'Saved in Plan to Watch (click to remove)'
      : `In Library: ${watchlistStatus.charAt(0).toUpperCase() + watchlistStatus.slice(1)}`
    : 'Save to Plan to Watch';

  const containerTarget = portalTarget ?? document.body;

  return createPortal(
    <div
      ref={cardRef}
      role="region"
      data-hover-preview="true"
      aria-label={`${data.title} quick preview`}
      onMouseEnter={open ? onPointerEnterCard : undefined}
      onMouseLeave={
        open
          ? () => {
              if (!pointerDownOnCardRef.current) onPointerLeaveCard();
            }
          : undefined
      }
      onWheel={handleWheelOnCard}
      onPointerDown={(e) => {
        e.stopPropagation();
        if (e.button === 0 && open) {
          if (pointerDownClearTimerRef.current != null) {
            window.clearTimeout(pointerDownClearTimerRef.current);
            pointerDownClearTimerRef.current = null;
          }
          pointerDownOnCardRef.current = true;
          onPointerEnterCard();
        }
      }}
      onClick={(e) => {
        e.stopPropagation();
        if (!open && !pointerDownOnCardRef.current) return;
        pointerDownOnCardRef.current = false;
        onClose();
        onPrimaryClick();
      }}
      style={{
        left: `${displayPlacement.coords.left}px`,
        top: `${displayPlacement.coords.top}px`,
        width: `${DEFAULT_CARD_SIZE.width}px`,
        transformOrigin: displayPlacement.origin,
      }}
      className={`${
        open ? 'animate-hover-card-in' : 'animate-hover-card-out pointer-events-none'
      } ${
        displayPlacement.isAbsolute ? 'absolute z-30' : 'fixed z-[55]'
      } cursor-pointer overflow-hidden rounded-2xl border border-white/[0.14] bg-[#110d17] text-zinc-100 shadow-[0_24px_64px_rgba(0,0,0,0.88)] ring-1 ring-black/60 select-none`}
    >
      {/* Top 16:9 Banner Artwork */}
      <div className="relative h-[168px] w-full overflow-hidden bg-[#110d17] [transform:translateZ(0)]">
        {/* Aesthetic blurred placeholder backdrop using already-loaded poster (or subtle radial glow) while wide banner decodes */}
        {data.posterUrl ? (
          <img
            src={data.posterUrl}
            alt=""
            aria-hidden="true"
            draggable={false}
            className={`pointer-events-none absolute inset-0 h-full w-full scale-110 object-cover blur-2xl transition-opacity duration-200 ${
              activeArt?.isPortraitPoster || !artLoaded ? 'opacity-55' : 'opacity-0'
            }`}
          />
        ) : (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_35%_25%,rgba(255,30,109,0.16),rgba(109,40,217,0.1)_48%,transparent_80%)]"
          />
        )}

        {activeArt ? (
          <img
            ref={bannerImgRef}
            key={activeArt.url}
            src={activeArt.url}
            alt={data.title}
            decoding="async"
            draggable={false}
            onLoad={(e) => {
              const loadedUrl = activeArtUrl;
              const imgEl = e.currentTarget;
              const decodePromise = typeof imgEl.decode === 'function' ? imgEl.decode() : Promise.resolve();
              decodePromise
                .catch(() => {})
                .finally(() => {
                  if (loadedUrl) markBannerDecoded(loadedUrl);
                  if (activeArtUrlRef.current === loadedUrl) {
                    setArtLoaded(true);
                  }
                });
            }}
            onError={() => {
              setArtLoaded(false);
              setFallbackLevel((prev) => (prev + 1) as 0 | 1 | 2 | 3);
            }}
            className={`relative h-full w-full object-cover transition-[opacity,transform] duration-200 ease-out ${
              activeArt.isPortraitPoster ? 'object-[center_22%]' : ''
            } ${
              artLoaded
                ? 'opacity-100 scale-100'
                : 'opacity-0 scale-[1.03]'
            }`}
          />
        ) : (
          <div className="relative flex h-full w-full items-center justify-center bg-gradient-to-br from-[#1d1427] via-[#130e1b] to-[#0a070f]">
            <Film className="h-10 w-10 text-zinc-700" />
          </div>
        )}

        {/* Bottom & subtle top readability vignette blending into the card surface.
            Extend 2px past the edges so GPU scale animations / fractional DPI never expose a 1px seam. */}
        <div className="pointer-events-none absolute inset-x-[-1px] top-0 bottom-[-2px] bg-gradient-to-t from-[#110d17] from-[3%] via-[#110d17]/50 to-black/25" />

        {hasTopBadges && (
          <div className="pointer-events-none absolute left-3 top-2.5 z-10 flex flex-wrap items-center gap-1.5">
            {data.badgeState ? (
              <StatusBadges state={data.badgeState} size="sm" />
            ) : (() => {
              const fallbackBadge = data.mediaBadge ?? resolveMediaBadge({ hasDubAudio: data.hasDubAudio });
              if (!fallbackBadge) return null;
              const pillTone =
                fallbackBadge.tone === 'ai'
                  ? 'border-indigo-400/40 bg-indigo-600/90 text-white'
                  : fallbackBadge.tone === 'cc'
                    ? 'border-fuchsia-400/40 bg-fuchsia-600/90 text-white'
                    : fallbackBadge.tone === 'dub'
                      ? 'border-emerald-400/40 bg-emerald-600/90 text-white'
                      : 'border-white/15 bg-black/75 text-rose-200';
              return (
                <span
                  title={fallbackBadge.tooltip}
                  className={`inline-flex h-[18px] items-center justify-center rounded-md border px-1.5 text-[9px] font-extrabold leading-none shadow-md backdrop-blur ${pillTone}`}
                >
                  {fallbackBadge.shortLabel}
                </span>
              );
            })()}
          </div>
        )}
      </div>

      {/* Main Preview Body */}
      <div className="relative z-10 -mt-7 px-4 pb-4">
        <h3
          className="text-[17px] font-black leading-snug tracking-tight text-white line-clamp-2 drop-shadow-[0_2px_8px_rgba(0,0,0,0.85)] transition-colors hover:text-rose-200"
          title={data.title}
        >
          {data.title}
        </h3>

        {/* Metadata Info Row */}
        {metadataTokens.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[11.5px] font-semibold text-zinc-200">
            {metadataTokens.map((token, idx) => (
              <React.Fragment key={token.key}>
                {idx > 0 && <span className="text-zinc-500">·</span>}
                <span
                  className={
                    token.isScore
                      ? 'inline-flex items-center gap-1 font-bold text-amber-300'
                      : 'text-zinc-200'
                  }
                >
                  {token.isScore && <Star className="h-3 w-3 fill-amber-400 text-amber-400" />}
                  {token.label}
                </span>
              </React.Fragment>
            ))}
          </div>
        )}

        {/* Synopsis */}
        <p className="mt-2 text-xs leading-relaxed text-zinc-400 line-clamp-4">
          {cleanDescription || 'Open to explore episodes, audio tracks, and release downloads.'}
        </p>

        {/* Genre Chips */}
        {visibleGenres.length > 0 && (
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            {visibleGenres.map((genre) => (
              <span
                key={genre}
                className="rounded-md border border-white/[0.08] bg-white/[0.04] px-2 py-0.5 text-[10px] font-semibold text-zinc-300"
              >
                {genre}
              </span>
            ))}
          </div>
        )}

        {/* Quick Actions Bar */}
        <div className="mt-3.5 flex items-center gap-1.5">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              pointerDownOnCardRef.current = false;
              onClose();
              onPrimaryClick();
            }}
            className="inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-xl bg-white px-3 text-xs font-extrabold text-zinc-950 shadow-md transition hover:bg-zinc-200 active:scale-[0.98]"
          >
            <Play className="h-3.5 w-3.5 fill-current" />
            <span>{isWatchableNow ? 'Watch Now' : 'View Anime'}</span>
          </button>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              pointerDownOnCardRef.current = false;
              onClose();
              watchTrailer({
                title: data.title,
                anilistId: data.anilistId ?? null,
                idMal: data.idMal ?? null,
                trailer: data.trailer ?? null,
              });
            }}
            title="Watch Trailer"
            aria-label={`Watch trailer for ${data.title}`}
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-white/15 bg-white/[0.07] text-zinc-200 transition hover:border-rose-400/50 hover:bg-rose-500/20 hover:text-white active:scale-[0.96]"
          >
            <Film className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              toggleFavourite(actionPayload);
            }}
            title={favoured ? 'Remove from Favourites' : 'Add to Favourites'}
            aria-label={favoured ? `Remove ${data.title} from Favourites` : `Add ${data.title} to Favourites`}
            aria-pressed={favoured}
            className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border transition active:scale-[0.96] ${
              favoured
                ? 'border-rose-400/50 bg-rose-500/20 text-rose-400 hover:bg-rose-500/30'
                : 'border-white/15 bg-white/[0.07] text-zinc-300 hover:border-white/30 hover:bg-white/[0.14] hover:text-white'
            }`}
          >
            <Heart className={`h-4 w-4 ${favoured ? 'fill-current' : ''}`} />
          </button>

          {data.anilistId != null && (
            <>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  toggleFollow(actionPayload);
                }}
                title={followed ? 'Following new episodes' : 'Follow new episodes'}
                aria-label={followed ? `Unfollow ${data.title}` : `Follow ${data.title} for new episodes`}
                aria-pressed={followed}
                className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border transition active:scale-[0.96] ${
                  followed
                    ? 'border-emerald-400/50 bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/30'
                    : 'border-white/15 bg-white/[0.07] text-zinc-300 hover:border-white/30 hover:bg-white/[0.14] hover:text-white'
                }`}
              >
                <Bell className={`h-4 w-4 ${followed ? 'fill-current' : ''}`} />
              </button>

              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  void toggleSave(actionPayload);
                }}
                title={watchlistStatusTitle}
                aria-label={watchlistStatusTitle}
                aria-pressed={Boolean(watchlistStatus)}
                className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border transition active:scale-[0.96] ${
                  watchlistStatus === 'planning'
                    ? 'border-amber-400/50 bg-amber-500/20 text-amber-300 hover:bg-amber-500/30'
                    : watchlistStatus
                      ? 'border-violet-400/50 bg-violet-500/20 text-violet-300 hover:bg-violet-500/30'
                      : 'border-white/15 bg-white/[0.07] text-zinc-300 hover:border-white/30 hover:bg-white/[0.14] hover:text-white'
                }`}
              >
                <Bookmark className={`h-4 w-4 ${watchlistStatus ? 'fill-current' : ''}`} />
              </button>
            </>
          )}
        </div>
      </div>
    </div>,
    containerTarget,
  );
};
