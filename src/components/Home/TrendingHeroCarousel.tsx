import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion, type Variants } from 'framer-motion';
import {
  ArrowDownToLine,
  ArrowRight,
  Bookmark,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock3,
  Flame,
  HardDrive,
  Play,
  Star,
  Volume2,
  X,
} from 'lucide-react';
import type { Episode, HeroBannerSources, RemoteEpisodesResult } from '../../types';
import type { RailItem } from '../../hooks/useCatalog';
import type { LocalBadgeState } from '../../hooks/useLocalStatus';
import { useCardActions } from '../../contexts/CardActionsContext';
import {
  buildHeroBannerCandidates,
  getCachedResolvedHeroBanner,
  invalidateResolvedHeroBanner,
  prefetchHeroBanner,
  useResolvedHeroBanner,
} from '../../utils/heroBanner';
import { resolveAnimeTitle, type TitleLanguagePreference } from '../../utils/title';
import {
  cleanEpisodeTitle,
  cleanSeriesTitle,
  formatTime,
  resolveEpisodeBadgeLabel,
  resolveResumeUnitLabel,
} from '../../utils/format';
import { formatSeasonLabel } from '../../utils/hoverCard';
import { resolveMediaBadge } from '../../utils/mediaBadges';
import {
  cleanHeroSynopsis,
  hasSignificantPointerMove,
  HERO_FAST_DEV_IDLE_TIMEOUT_MS,
  HERO_IDLE_TIMEOUT_MS,
  type HeroSlide,
} from '../../utils/trendingHero';
import type { UpNextData } from './UpNextWidget';
import { FadeImage, isFadeImageLoaded, preloadFadeImage } from '../common/FadeImage';
import { hexToHue } from '../../utils/color';

interface TrendingHeroCarouselProps {
  slides: HeroSlide<UpNextData>[];
  loading: boolean;
  isActive?: boolean;
  isHomeInteractive?: boolean;
  devFastIdle?: boolean;
  titleLanguage?: TitleLanguagePreference;
  statusFor?: (item: { anilistId?: number | null; title?: string | null }) => LocalBadgeState | null;
  onSelectItem: (item: RailItem) => void;
  onPlayEpisode?: (episode: Episode, startAt?: number) => void;
  onOpenUpNextDetails?: () => void;
  onWatchTrailer?: (item: RailItem) => void;
  onActiveSlideChange?: (slide: { anilistId: number | null; fallbackImage: string | null } | null) => void;
}

const AUTO_ADVANCE_MS = 13000;
const IDLE_RESET_THROTTLE_MS = 1000;
const POINTER_MOVE_SAMPLE_MS = 250;

const HERO_EASE = [0.22, 1, 0.36, 1] as const;
const HERO_EXIT_EASE = [0.4, 0, 0.2, 1] as const;

interface HeroMotionCustom {
  dir: 1 | -1;
  reduced: boolean;
}

const backdropVariants: Variants = {
  enter: ({ dir, reduced }: HeroMotionCustom) =>
    reduced
      ? { opacity: 0 }
      : { opacity: 0, x: dir > 0 ? '3.5%' : '-3.5%', scale: 1.07 },
  center: ({ reduced }: HeroMotionCustom) =>
    reduced
      ? { opacity: 1, transition: { duration: 0.16, ease: 'easeOut' } }
      : { opacity: 1, x: '0%', scale: 1.01, transition: { duration: 0.65, ease: HERO_EASE } },
  exit: ({ dir, reduced }: HeroMotionCustom) =>
    reduced
      ? { opacity: 0, transition: { duration: 0.14 } }
      : { opacity: 0, x: dir > 0 ? '-2.5%' : '2.5%', scale: 1.04, transition: { duration: 0.48, ease: HERO_EXIT_EASE } },
};

const contentContainerVariants: Variants = {
  enter: ({ dir, reduced }: HeroMotionCustom) =>
    reduced ? { opacity: 0 } : { opacity: 0, x: dir > 0 ? 24 : -24 },
  center: ({ reduced }: HeroMotionCustom) =>
    reduced
      ? { opacity: 1, transition: { duration: 0.14 } }
      : {
          opacity: 1,
          x: 0,
          transition: { duration: 0.38, ease: HERO_EASE, staggerChildren: 0.045, delayChildren: 0.02 },
        },
  exit: ({ dir, reduced }: HeroMotionCustom) =>
    reduced
      ? { opacity: 0, transition: { duration: 0.1 } }
      : { opacity: 0, x: dir > 0 ? -18 : 18, transition: { duration: 0.18, ease: [0.4, 0, 1, 1] } },
};

const contentTierVariants: Variants = {
  enter: ({ dir, reduced }: HeroMotionCustom) =>
    reduced ? { opacity: 0 } : { opacity: 0, x: dir > 0 ? 14 : -14, y: 4 },
  center: ({ reduced }: HeroMotionCustom) =>
    reduced
      ? { opacity: 1, transition: { duration: 0.14 } }
      : { opacity: 1, x: 0, y: 0, transition: { duration: 0.36, ease: HERO_EASE } },
  exit: { opacity: 0, transition: { duration: 0.14 } },
};

const hueByUrlCache = new Map<string, number | null>();
const verifiedLogoByUrlCache = new Map<string, boolean>();
const logoProbeInFlight = new Map<string, Promise<boolean>>();
const hueProbeInFlight = new Map<string, Promise<number | null>>();

function probeClearLogoUrl(url: string): Promise<boolean> {
  if (verifiedLogoByUrlCache.has(url)) {
    return Promise.resolve(verifiedLogoByUrlCache.get(url) ?? false);
  }
  const existing = logoProbeInFlight.get(url);
  if (existing) return existing;

  const task = preloadFadeImage(url)
    .then((img) => {
      const valid = Boolean(img && img.naturalHeight > 0 && img.naturalWidth / img.naturalHeight >= 1.25);
      verifiedLogoByUrlCache.set(url, valid);
      return valid;
    })
    .catch(() => {
      verifiedLogoByUrlCache.set(url, false);
      return false;
    })
    .finally(() => {
      logoProbeInFlight.delete(url);
    });

  logoProbeInFlight.set(url, task);
  return task;
}

function warmArtworkHue(sourceUrl?: string | null): Promise<number | null> {
  const url = typeof sourceUrl === 'string' ? sourceUrl.trim() : '';
  if (!url || typeof Image === 'undefined') return Promise.resolve(null);
  if (hueByUrlCache.has(url)) {
    return Promise.resolve(hueByUrlCache.get(url) ?? null);
  }
  const existing = hueProbeInFlight.get(url);
  if (existing) return existing;

  const task = new Promise<number | null>((resolve) => {
    const probe = new Image();
    probe.crossOrigin = 'anonymous';
    probe.onload = () => {
      resolve(extractDominantHue(probe, url));
    };
    probe.onerror = () => {
      hueByUrlCache.set(url, null);
      resolve(null);
    };
    probe.src = url;
  }).finally(() => {
    hueProbeInFlight.delete(url);
  });

  hueProbeInFlight.set(url, task);
  return task;
}

const HeroMetaChip: React.FC<{ children: React.ReactNode; className?: string; title?: string }> = ({
  children,
  className,
  title,
}) => {
  const hasDisplay = /\b(?:hidden|inline-flex|flex|block|inline-block)\b/.test(className || '');
  return (
    <span
      title={title}
      className={`kbadge ${hasDisplay ? '' : 'inline-flex '}max-w-full border border-white/[0.10] bg-[#0e0914]/72 text-zinc-100/95 backdrop-blur-md shadow-[0_2px_10px_rgba(0,0,0,0.28)] ${className || ''}`}
    >
      {children}
    </span>
  );
};

function computeFallbackHue(seedInput: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seedInput.length; i++) {
    hash = Math.imul(hash ^ seedInput.charCodeAt(i), 16777619);
  }
  return (hash >>> 0) % 360;
}

function isPauseHoverTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('[data-hero-pause-hover="true"]'));
}

function hasBlockingOverlay(): boolean {
  if (typeof document === 'undefined') return false;
  return Boolean(
    document.querySelector(
      '[role="dialog"], [data-modal="true"], [data-notifications-drawer="true"], [data-select-menu-open="true"], .glass-dropdown',
    ),
  );
}

function extractDominantHue(image: HTMLImageElement, sourceUrl: string): number | null {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 24;
    canvas.height = 24;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(image, 0, 0, 24, 24);
    const pixels = context.getImageData(0, 0, 24, 24).data;
    const bins = Array.from({ length: 18 }, () => 0);
    for (let i = 0; i < pixels.length; i += 4) {
      const r = pixels[i] / 255;
      const g = pixels[i + 1] / 255;
      const b = pixels[i + 2] / 255;
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const delta = max - min;
      const light = (max + min) / 2;
      if (delta < 0.08 || light < 0.14 || light > 0.9) continue;
      let hue = 0;
      if (max === r) hue = ((g - b) / delta) % 6;
      else if (max === g) hue = (b - r) / delta + 2;
      else hue = (r - g) / delta + 4;
      hue = (hue * 60 + 360) % 360;
      const saturation = delta / (1 - Math.abs(2 * light - 1));
      bins[Math.floor(hue / 20) % bins.length] += saturation * (1 - Math.abs(light - 0.5));
    }
    const strongest = bins.indexOf(Math.max(...bins));
    const hue = strongest >= 0 && bins[strongest] > 0 ? strongest * 20 + 10 : null;
    hueByUrlCache.set(sourceUrl, hue);
    return hue;
  } catch {
    hueByUrlCache.set(sourceUrl, null);
    return null;
  }
}

const isReleaseText = (value: string | null | undefined): boolean =>
  !value ||
  /[\[\]]/.test(value) ||
  /\b(?:2160p|1080p|720p|web[- ]?rip|web[- ]?dl|bluray|h\.?265|x265|hevc|e[- ]?ac[- ]?3|multi[- ]audio|dual[- ]audio|repack)\b/i.test(
    value,
  );

interface EnrichedSlideDetails {
  description?: string | null;
  rawTitle?: RailItem['rawTitle'];
  synonyms?: string[];
  season?: string | null;
  seasonYear?: number | null;
  format?: string | null;
  coverColor?: string | null;
}

function mergeHeroArtwork(
  existing: HeroBannerSources | undefined,
  incoming: Partial<HeroBannerSources>,
): HeroBannerSources {
  return {
    kitsuBannerUrl: existing?.kitsuBannerUrl ?? incoming.kitsuBannerUrl ?? null,
    tvdbSeasonBannerUrl: existing?.tvdbSeasonBannerUrl ?? incoming.tvdbSeasonBannerUrl ?? null,
    aniListBannerUrl: existing?.aniListBannerUrl ?? incoming.aniListBannerUrl ?? null,
    bannerUrl: existing?.bannerUrl ?? incoming.bannerUrl ?? null,
    fallbackBannerUrl: existing?.fallbackBannerUrl ?? incoming.fallbackBannerUrl ?? null,
    logoUrl: existing?.logoUrl ?? incoming.logoUrl ?? null,
    fallbackLogoUrl: existing?.fallbackLogoUrl ?? incoming.fallbackLogoUrl ?? null,
    posterUrl: existing?.posterUrl ?? incoming.posterUrl ?? null,
  };
}

function heroArtworkEqual(a: HeroBannerSources, b: HeroBannerSources): boolean {
  return (
    a.kitsuBannerUrl === b.kitsuBannerUrl &&
    a.tvdbSeasonBannerUrl === b.tvdbSeasonBannerUrl &&
    a.aniListBannerUrl === b.aniListBannerUrl &&
    a.bannerUrl === b.bannerUrl &&
    a.fallbackBannerUrl === b.fallbackBannerUrl &&
    a.logoUrl === b.logoUrl &&
    a.fallbackLogoUrl === b.fallbackLogoUrl &&
    a.posterUrl === b.posterUrl
  );
}

const TrendingHeroCarouselImpl: React.FC<TrendingHeroCarouselProps> = ({
  slides,
  loading,
  isActive = true,
  isHomeInteractive = true,
  devFastIdle = false,
  titleLanguage = 'english',
  statusFor,
  onSelectItem,
  onPlayEpisode,
  onOpenUpNextDetails,
  onWatchTrailer,
  onActiveSlideChange,
}) => {
  const { getWatchlistStatus, toggleSave } = useCardActions();
  const [activeIndex, setActiveIndex] = useState(0);
  const [slideDirection, setSlideDirection] = useState<1 | -1>(1);
  const [cycleGen, setCycleGen] = useState(0);
  const [isHovered, setIsHovered] = useState(false);
  const [isFocused, setIsFocused] = useState(false);
  const [isIdleAutoPlay, setIsIdleAutoPlay] = useState(false);
  const [isDocHidden, setIsDocHidden] = useState(
    () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
  );
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(
    () => typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches),
  );
  const [descriptionReaderOpen, setDescriptionReaderOpen] = useState(false);

  const [artworkById, setArtworkById] = useState<Record<number, HeroBannerSources>>({});
  const [settledIds, setSettledIds] = useState<Record<number, boolean>>({});
  const [resolvedLogoById, setResolvedLogoById] = useState<Record<number, string | null>>({});
  const [enrichedDetailsById, setEnrichedDetailsById] = useState<Record<number, EnrichedSlideDetails>>({});
  const [upNextRemoteMeta, setUpNextRemoteMeta] = useState<{
    key: string;
    episodeTitle: string | null;
    episodeSynopsis: string | null;
  } | null>(null);

  const artworkByIdRef = useRef(artworkById);
  artworkByIdRef.current = artworkById;
  const resolvedLogoByIdRef = useRef(resolvedLogoById);
  resolvedLogoByIdRef.current = resolvedLogoById;
  const enrichedDetailsByIdRef = useRef(enrichedDetailsById);
  enrichedDetailsByIdRef.current = enrichedDetailsById;
  const warmedSlideKeysRef = useRef(new Set<string>());
  const inFlightSlideWarmupRef = useRef(new Map<string, Promise<void>>());
  const mountedRef = useRef(true);
  const sectionRef = useRef<HTMLElement | null>(null);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);

  const [bannerFailedKeyUrl, setBannerFailedKeyUrl] = useState<string | null>(null);
  const [bannerLoadedUrl, setBannerLoadedUrl] = useState<string | null>(null);
  const [failedPosterKeys, setFailedPosterKeys] = useState<Record<string, boolean>>({});
  const [artworkHue, setArtworkHue] = useState<number | null>(null);

  const descriptionRef = useRef<HTMLParagraphElement | null>(null);
  const [descriptionClamped, setDescriptionClamped] = useState(false);

  const remainingMsRef = useRef(AUTO_ADVANCE_MS);
  const startedAtRef = useRef(0);
  const isIdleAutoPlayRef = useRef(false);
  const scheduleIdleTimerRef = useRef<((force?: boolean) => void) | null>(null);
  const goNextAutoRef = useRef<() => void>(() => {});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const hasUpNextSlide = slides.some((slide) => slide.kind === 'upNext');
  const upNextSlide = useMemo(
    () => slides.find((slide): slide is Extract<HeroSlide<UpNextData>, { kind: 'upNext' }> => slide.kind === 'upNext') ?? null,
    [slides],
  );
  const upNextIdentity = upNextSlide
    ? `${upNextSlide.anilistId ?? ''}:${upNextSlide.data.episode.filePath}:${upNextSlide.data.isUpNext ? '1' : '0'}`
    : '';
  const prevUpNextIdentityRef = useRef<string | null>(null);

  // When the watched anime changes (or transitions between 7-slide and 6-slide modes),
  // return cleanly to Slide #0 and reset idle auto-play state.
  useEffect(() => {
    if (prevUpNextIdentityRef.current === null) {
      prevUpNextIdentityRef.current = upNextIdentity;
      return;
    }
    if (prevUpNextIdentityRef.current !== upNextIdentity) {
      prevUpNextIdentityRef.current = upNextIdentity;
      isIdleAutoPlayRef.current = false;
      setIsIdleAutoPlay(false);
      remainingMsRef.current = AUTO_ADVANCE_MS;
      startedAtRef.current = 0;
      setSlideDirection(1);
      setActiveIndex(0);
      setCycleGen((g) => g + 1);
    }
  }, [upNextIdentity]);

  const safeIndex = slides.length > 0 ? Math.min(activeIndex, slides.length - 1) : 0;
  const safeIndexRef = useRef(safeIndex);
  safeIndexRef.current = safeIndex;
  const activeSlide = slides[safeIndex] ?? null;

  useEffect(() => {
    if (activeIndex !== safeIndex) {
      setActiveIndex(safeIndex);
    }
  }, [activeIndex, safeIndex]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVis = () => setIsDocHidden(document.visibilityState === 'hidden');
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = (e: MediaQueryListEvent) => setPrefersReducedMotion(e.matches);
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, []);

  // Fetch per-episode title & synopsis for the Up Next slide and merge remote hero artwork.
  const upNextKey = upNextSlide?.key ?? null;
  const upNextAnilistId = upNextSlide?.anilistId ?? null;
  const upNextFileName = upNextSlide?.data.episode.fileName ?? '';
  const upNextProgressEp = upNextSlide?.data.progress.episodeNumber ?? null;
  const upNextEpisodeEp = upNextSlide?.data.episode.episodeNumber ?? null;

  useEffect(() => {
    if (!upNextKey || !upNextAnilistId || typeof window === 'undefined' || !window.electronAPI?.getRemoteEpisodes) {
      setUpNextRemoteMeta(null);
      return;
    }
    let cancelled = false;
    setUpNextRemoteMeta({ key: upNextKey, episodeTitle: null, episodeSynopsis: null });
    const parsedNumber =
      cleanEpisodeTitle(upNextFileName).episodeNumber ??
      (parseInt(String(upNextProgressEp || upNextEpisodeEp || '').replace(/\D/g, ''), 10) || null);

    const applyRemoteResult = (result?: RemoteEpisodesResult | null) => {
      if (cancelled || !mountedRef.current || !result) return;
      const match = (result.episodes ?? []).find((item) => item.number === parsedNumber);
      if (match?.title || match?.synopsis) {
        setUpNextRemoteMeta((prev) => ({
          key: upNextKey,
          episodeTitle: match?.title ?? (prev?.key === upNextKey ? prev.episodeTitle : null),
          episodeSynopsis: match?.synopsis ?? (prev?.key === upNextKey ? prev.episodeSynopsis : null),
        }));
      }

      if (
        result.kitsuBannerUrl ||
        result.tvdbSeasonBannerUrl ||
        result.aniListBannerUrl ||
        result.bannerUrl ||
        result.fallbackBannerUrl ||
        result.logoUrl ||
        result.fallbackLogoUrl
      ) {
        setArtworkById((prev) => {
          const existing = prev[upNextAnilistId];
          const merged = mergeHeroArtwork(existing, result);
          if (existing && heroArtworkEqual(existing, merged)) {
            return prev;
          }
          return { ...prev, [upNextAnilistId]: merged };
        });
      }

      if (!resolvedLogoByIdRef.current[upNextAnilistId]) {
        const remoteLogoCandidates = [result.logoUrl, result.fallbackLogoUrl].filter(
          (u): u is string => typeof u === 'string' && u.trim().length > 0,
        );
        if (remoteLogoCandidates.length > 0) {
          void (async () => {
            for (const candidateUrl of remoteLogoCandidates) {
              const ok = await probeClearLogoUrl(candidateUrl);
              if (cancelled || !mountedRef.current) return;
              if (ok) {
                setResolvedLogoById((prev) =>
                  prev[upNextAnilistId] ? prev : { ...prev, [upNextAnilistId]: candidateUrl },
                );
                break;
              }
            }
          })();
        }
      }
    };

    window.electronAPI
      .getRemoteEpisodes(upNextAnilistId)
      .then((result) => applyRemoteResult(result))
      .catch(() => {});

    const unsubscribe = window.electronAPI?.onRemoteEpisodesUpdated?.((updatedId, result) => {
      if (updatedId === upNextAnilistId) applyRemoteResult(result);
    });

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [upNextKey, upNextAnilistId, upNextFileName, upNextProgressEp, upNextEpisodeEp]);

  // Eagerly resolve & decode banners, clearlogos, dominant hues, titles, and
  // descriptions for ALL slides upfront (active slide first, remaining slides
  // immediately in parallel) so slide transitions have zero loading lag.
  const warmSlideAssets = useCallback((slide: HeroSlide<UpNextData>, options?: { forceRefresh?: boolean }): Promise<void> => {
    if (!slide || typeof window === 'undefined') return Promise.resolve();
    const forceRefresh = Boolean(options?.forceRefresh);
    const existingTask = inFlightSlideWarmupRef.current.get(slide.key);
    if (existingTask) {
      if (!forceRefresh) return existingTask;
      return existingTask.catch(() => {}).then(() => warmSlideAssets(slide, { forceRefresh: true }));
    }
    if (!forceRefresh && warmedSlideKeysRef.current.has(slide.key)) return Promise.resolve();

    const task = (async () => {
      try {
        const api = window.electronAPI;
        const id = slide.anilistId;

        if (id == null) {
          if (slide.kind === 'upNext') {
            const banner = slide.data.bannerUrl ?? null;
            const poster = slide.data.posterUrl ?? null;
            const thumb = slide.data.episode.kitsuThumbnail ?? null;
            const primaryVisual = banner || poster || thumb;
            await Promise.all([
              banner ? preloadFadeImage(banner) : Promise.resolve(null),
              poster ? preloadFadeImage(poster) : Promise.resolve(null),
              thumb ? preloadFadeImage(thumb) : Promise.resolve(null),
              primaryVisual ? warmArtworkHue(primaryVisual) : Promise.resolve(null),
            ]);
          }
          warmedSlideKeysRef.current.add(slide.key);
          return;
        }

        const rawBanner = slide.kind === 'upNext' ? slide.data.bannerUrl : slide.item.bannerUrl;
        const rawPoster = slide.kind === 'upNext' ? slide.data.posterUrl : slide.item.posterUrl;
        const rawThumb = slide.kind === 'upNext' ? slide.data.episode.kitsuThumbnail : null;
        const knownCoverHue = hexToHue(slide.kind === 'trending' ? slide.item.coverColor : null);

        // 1. Metadata (description, rawTitle, synonyms, season, format) if missing
        const needsDetails =
          (slide.kind === 'upNext' || !cleanHeroSynopsis(slide.item.description) || !slide.item.rawTitle) &&
          !enrichedDetailsByIdRef.current[id] &&
          typeof api?.getCatalogDetails === 'function';
        const detailsPromise = needsDetails
          ? api!
              .getCatalogDetails(id)
              .then((details) => {
                if (!details || !mountedRef.current) return;
                const fallbackItem = slide.kind === 'trending' ? slide.item : null;
                setEnrichedDetailsById((prev) => ({
                  ...prev,
                  [id]: {
                    description: details.description ?? fallbackItem?.description ?? null,
                    rawTitle: details.title ?? fallbackItem?.rawTitle,
                    synonyms: Array.isArray(details.synonyms) ? details.synonyms : fallbackItem?.synonyms,
                    season: details.season ?? fallbackItem?.season ?? null,
                    seasonYear: details.seasonYear ?? details.startDate?.year ?? fallbackItem?.seasonYear ?? null,
                    format: details.format ?? fallbackItem?.format ?? null,
                    coverColor: details.coverColor ?? fallbackItem?.coverColor ?? null,
                  },
                }));
              })
              .catch(() => {})
          : Promise.resolve();

        // 2. Fast hero artwork sources (Kitsu / TVDB / Metahub backdrops + logos)
        let artwork: HeroBannerSources | null = artworkByIdRef.current[id] ?? null;
        const needsArtworkFetch =
          forceRefresh ||
          !artwork ||
          (!artwork.bannerUrl && !artwork.kitsuBannerUrl && !artwork.tvdbSeasonBannerUrl && !artwork.logoUrl);
        if (needsArtworkFetch && typeof api?.getFastHeroBannerSources === 'function') {
          try {
            const fetched = await api.getFastHeroBannerSources(id);
            if (fetched) {
              artwork = mergeHeroArtwork(artworkByIdRef.current[id], fetched);
              if (mountedRef.current) {
                setArtworkById((prev) => {
                  const current = prev[id];
                  const next = mergeHeroArtwork(current, fetched);
                  if (current && heroArtworkEqual(current, next)) return prev;
                  return { ...prev, [id]: next };
                });
              }
            }
          } catch {}
        }
        if (mountedRef.current) {
          setSettledIds((prev) => (prev[id] ? prev : { ...prev, [id]: true }));
        }

        // 3. Resolve best HD widescreen banner, preload + decode image, & warm hue
        const candidates = buildHeroBannerCandidates(
          [
            artwork?.kitsuBannerUrl,
            artwork?.tvdbSeasonBannerUrl,
            artwork?.aniListBannerUrl,
            rawBanner,
          ],
          [artwork?.bannerUrl, artwork?.fallbackBannerUrl],
        );
        const winnerPromise = prefetchHeroBanner(id, candidates)
          .then(async (winner) => {
            const hueSource = rawPoster || rawThumb || winner || null;
            await Promise.all([
              winner ? preloadFadeImage(winner) : Promise.resolve(null),
              rawPoster ? preloadFadeImage(rawPoster) : Promise.resolve(null),
              rawThumb ? preloadFadeImage(rawThumb) : Promise.resolve(null),
              knownCoverHue == null && hueSource ? warmArtworkHue(hueSource) : Promise.resolve(null),
            ]);
          })
          .catch(() => {});

        // 4. Verify clearlogo aspect ratio & pre-decode logo image upfront
        const logoPromise = (async () => {
          if (resolvedLogoByIdRef.current[id]) return;
          const logoCandidates = [artwork?.logoUrl, artwork?.fallbackLogoUrl].filter(
            (u): u is string => typeof u === 'string' && u.trim().length > 0,
          );
          let chosenLogo: string | null = null;
          for (const candidateUrl of logoCandidates) {
            const ok = await probeClearLogoUrl(candidateUrl);
            if (ok) {
              chosenLogo = candidateUrl;
              break;
            }
          }
          if (mountedRef.current && chosenLogo) {
            setResolvedLogoById((prev) => (prev[id] ? prev : { ...prev, [id]: chosenLogo }));
          } else if (mountedRef.current && !(id in resolvedLogoByIdRef.current)) {
            setResolvedLogoById((prev) => (id in prev ? prev : { ...prev, [id]: null }));
          }
        })();

        await Promise.all([detailsPromise, winnerPromise, logoPromise]);
        const hasArtworkSource = Boolean(
          artwork?.kitsuBannerUrl ||
            artwork?.tvdbSeasonBannerUrl ||
            artwork?.bannerUrl ||
            artwork?.fallbackBannerUrl ||
            artwork?.logoUrl ||
            artwork?.fallbackLogoUrl,
        );
        if (hasArtworkSource || forceRefresh) {
          warmedSlideKeysRef.current.add(slide.key);
        }
      } finally {
        inFlightSlideWarmupRef.current.delete(slide.key);
      }
    })();

    inFlightSlideWarmupRef.current.set(slide.key, task);
    return task;
  }, []);

  const slidesSignature = useMemo(() => slides.map((slide) => slide.key).join('|'), [slides]);

  useEffect(() => {
    if (slides.length === 0) return;
    let cancelled = false;
    const currentIdx = Math.min(safeIndex, slides.length - 1);
    const seenIndices = new Set<number>();
    const priorityIndices: number[] = [];
    const pushIdx = (idx: number) => {
      const wrapped = ((idx % slides.length) + slides.length) % slides.length;
      if (!seenIndices.has(wrapped)) {
        seenIndices.add(wrapped);
        priorityIndices.push(wrapped);
      }
    };
    // Active -> Next -> Prev -> remaining slides sequentially.
    pushIdx(currentIdx);
    pushIdx(currentIdx + 1);
    pushIdx(currentIdx - 1);
    for (let offset = 2; offset < slides.length; offset++) {
      pushIdx(currentIdx + offset);
    }

    void (async () => {
      for (let step = 0; step < priorityIndices.length; step++) {
        if (cancelled) return;
        const targetSlide = slides[priorityIndices[step]];
        await warmSlideAssets(targetSlide);
        if (cancelled) return;
        if (step >= 2 && step + 1 < priorityIndices.length) {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 160));
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [slidesSignature, safeIndex, slides, warmSlideAssets]);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.electronAPI?.onFribbReady || slides.length === 0) return;
    const unsubscribe = window.electronAPI.onFribbReady(() => {
      if (!mountedRef.current) return;
      const startIdx = Math.min(safeIndexRef.current, slides.length - 1);
      const ordered: HeroSlide<UpNextData>[] = [];
      for (let offset = 0; offset < slides.length; offset++) {
        ordered.push(slides[(startIdx + offset) % slides.length]);
      }
      void (async () => {
        for (const targetSlide of ordered) {
          if (!mountedRef.current) return;
          if (targetSlide.anilistId == null) continue;
          const needsBannerUpgrade = !getCachedResolvedHeroBanner(targetSlide.anilistId);
          const needsLogoUpgrade = !resolvedLogoByIdRef.current[targetSlide.anilistId];
          if (!needsBannerUpgrade && !needsLogoUpgrade) continue;
          warmedSlideKeysRef.current.delete(targetSlide.key);
          await warmSlideAssets(targetSlide, { forceRefresh: true });
        }
      })();
    });
    return unsubscribe;
  }, [slidesSignature, slides, warmSlideAssets]);

  const activeSlideKey = activeSlide?.key ?? null;
  const activeAnilistId = activeSlide?.anilistId ?? null;
  const activeRawBannerUrl = activeSlide
    ? activeSlide.kind === 'upNext'
      ? activeSlide.data.bannerUrl ?? null
      : activeSlide.item.bannerUrl ?? null
    : null;
  const activeRawPosterCandidates = useMemo(() => {
    if (!activeSlide) return [];
    const list =
      activeSlide.kind === 'upNext'
        ? [activeSlide.data.posterUrl, activeSlide.data.episode.kitsuThumbnail]
        : [activeSlide.item.posterUrl];
    return list.filter((u): u is string => typeof u === 'string' && u.trim().length > 0);
  }, [activeSlide]);

  const posterSrc = useMemo(() => {
    if (!activeSlideKey) return null;
    return activeRawPosterCandidates.find((url) => !failedPosterKeys[`${activeSlideKey}:${url}`]) ?? null;
  }, [activeSlideKey, activeRawPosterCandidates, failedPosterKeys]);

  const activeArtwork = activeAnilistId != null ? artworkById[activeAnilistId] ?? null : null;
  const heroSourcesSettled =
    !activeSlide ||
    activeAnilistId == null ||
    typeof window === 'undefined' ||
    Boolean(settledIds[activeAnilistId]) ||
    !window.electronAPI?.getFastHeroBannerSources;

  const bannerCandidates = useMemo(
    () =>
      activeSlide
        ? buildHeroBannerCandidates(
            [
              activeArtwork?.kitsuBannerUrl,
              activeArtwork?.tvdbSeasonBannerUrl,
              activeArtwork?.aniListBannerUrl,
              activeRawBannerUrl,
            ],
            [activeArtwork?.bannerUrl, activeArtwork?.fallbackBannerUrl],
          )
        : [],
    [activeSlide, activeArtwork, activeRawBannerUrl],
  );

  const { bannerUrl: resolvedBannerUrl } = useResolvedHeroBanner({
    anilistId: activeAnilistId,
    settled: heroSourcesSettled,
    candidates: bannerCandidates,
  });

  const activeBannerFailKey = activeSlideKey && resolvedBannerUrl ? `${activeSlideKey}:${resolvedBannerUrl}` : null;
  const activeBannerUrl =
    resolvedBannerUrl && bannerFailedKeyUrl !== activeBannerFailKey ? resolvedBannerUrl : null;
  const bannerLoaded = Boolean(
    activeBannerUrl && (bannerLoadedUrl === activeBannerUrl || isFadeImageLoaded(activeBannerUrl)),
  );

  useEffect(() => {
    setBannerFailedKeyUrl(null);
    setBannerLoadedUrl(activeBannerUrl && isFadeImageLoaded(activeBannerUrl) ? activeBannerUrl : null);
  }, [activeBannerUrl, activeSlideKey]);

  // Notify parent so Navbar backdrop tracks whichever slide (Up Next OR Trending) is currently shown.
  useEffect(() => {
    if (!activeSlide) {
      onActiveSlideChange?.(null);
      return;
    }
    const fallbackImage =
      activeAnilistId != null
        ? activeRawBannerUrl || posterSrc || null
        : activeBannerUrl || posterSrc || activeRawBannerUrl || null;
    onActiveSlideChange?.({
      anilistId: activeAnilistId,
      fallbackImage,
    });
  }, [activeSlide, activeAnilistId, activeBannerUrl, posterSrc, activeRawBannerUrl, onActiveSlideChange]);

  const activeLogoUrl = activeAnilistId != null ? resolvedLogoById[activeAnilistId] ?? null : null;
  const showLogo = Boolean(activeLogoUrl);

  const activeEnriched = activeAnilistId != null ? enrichedDetailsById[activeAnilistId] : undefined;

  const displayTitle = useMemo(() => {
    if (!activeSlide) return '';
    if (activeSlide.kind === 'upNext') {
      return cleanSeriesTitle(activeSlide.data.seasonName) || activeSlide.data.seasonName;
    }
    return (
      resolveAnimeTitle(
        activeEnriched?.rawTitle ?? activeSlide.item.rawTitle,
        activeEnriched?.synonyms ?? activeSlide.item.synonyms,
        titleLanguage,
      ) || activeSlide.item.title
    );
  }, [activeSlide, activeEnriched, titleLanguage]);

  const activeCoverColor =
    activeSlide?.kind === 'trending'
      ? (activeEnriched?.coverColor ?? activeSlide.item.coverColor ?? null)
      : null;
  const coverHue = useMemo(() => hexToHue(activeCoverColor), [activeCoverColor]);

  const fallbackHue = useMemo(
    () => computeFallbackHue(`${activeAnilistId ?? activeSlideKey ?? ''}:${displayTitle}`),
    [activeAnilistId, activeSlideKey, displayTitle],
  );
  const cachedSourceHue =
    (posterSrc && hueByUrlCache.has(posterSrc) ? hueByUrlCache.get(posterSrc) : undefined) ??
    (activeBannerUrl && hueByUrlCache.has(activeBannerUrl) ? hueByUrlCache.get(activeBannerUrl) : undefined);
  const themeHue = coverHue ?? cachedSourceHue ?? artworkHue ?? fallbackHue;

  useEffect(() => {
    if (coverHue != null) {
      setArtworkHue(null);
      return;
    }
    const source = posterSrc || activeBannerUrl;
    if (!source || typeof Image === 'undefined') {
      setArtworkHue(null);
      return;
    }
    if (hueByUrlCache.has(source)) {
      setArtworkHue(hueByUrlCache.get(source) ?? null);
      return;
    }
    setArtworkHue(null);
    let cancelled = false;
    void warmArtworkHue(source).then((hue) => {
      if (!cancelled && hue != null) setArtworkHue(hue);
    });
    return () => {
      cancelled = true;
    };
  }, [coverHue, activeBannerUrl, posterSrc]);

  const synopsis = useMemo(() => {
    if (!activeSlide) return null;
    if (activeSlide.kind === 'upNext') {
      const remoteEpSynopsis =
        upNextRemoteMeta?.key === activeSlide.key ? upNextRemoteMeta.episodeSynopsis : null;
      const epRaw = remoteEpSynopsis || activeSlide.data.episode.kitsuSynopsis || null;
      const cleanedEp = cleanHeroSynopsis(epRaw);
      if (cleanedEp) return cleanedEp;
      const enrichedAnimeDesc = cleanHeroSynopsis(activeEnriched?.description);
      if (enrichedAnimeDesc) return enrichedAnimeDesc;
      return cleanHeroSynopsis(activeSlide.data.synopsis);
    }
    return cleanHeroSynopsis(activeEnriched?.description ?? activeSlide.item.description);
  }, [activeSlide, upNextRemoteMeta, activeEnriched?.description]);

  useEffect(() => {
    const el = descriptionRef.current;
    setDescriptionClamped(Boolean(el && el.scrollHeight > el.clientHeight + 1));
  }, [synopsis, activeSlideKey]);

  useEffect(() => {
    setDescriptionReaderOpen(false);
  }, [activeSlideKey]);

  useEffect(() => {
    if (!descriptionReaderOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setDescriptionReaderOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [descriptionReaderOpen]);

  const selectSlide = useCallback(
    (nextIdx: number, options?: { fromAuto?: boolean; direction?: 1 | -1 }) => {
      if (slides.length === 0) return;
      const wrapped = ((nextIdx % slides.length) + slides.length) % slides.length;
      const dir: 1 | -1 =
        options?.direction ??
        (wrapped === safeIndexRef.current ? 1 : wrapped > safeIndexRef.current ? 1 : -1);
      remainingMsRef.current = AUTO_ADVANCE_MS;
      startedAtRef.current = 0;
      if (!options?.fromAuto && hasUpNextSlide) {
        isIdleAutoPlayRef.current = false;
        setIsIdleAutoPlay(false);
        scheduleIdleTimerRef.current?.(true);
      }
      setSlideDirection(dir);
      setActiveIndex(wrapped);
      setCycleGen((g) => g + 1);
    },
    [slides.length, hasUpNextSlide],
  );

  const goPrev = useCallback(() => selectSlide(safeIndex - 1, { direction: -1 }), [selectSlide, safeIndex]);
  const goNext = useCallback(() => selectSlide(safeIndex + 1, { direction: 1 }), [selectSlide, safeIndex]);
  const goNextAuto = useCallback(
    () => selectSlide(safeIndexRef.current + 1, { fromAuto: true, direction: 1 }),
    [selectSlide],
  );
  goNextAutoRef.current = goNextAuto;

  useEffect(() => {
    const pt = lastPointerRef.current;
    if (!pt || typeof document === 'undefined') return;
    const syncPointerHover = () => {
      const root = sectionRef.current;
      const latest = lastPointerRef.current;
      if (!root || !latest) return;
      const el = document.elementFromPoint(latest.x, latest.y);
      setIsHovered(Boolean(el && root.contains(el) && isPauseHoverTarget(el)));
    };
    const raf = window.requestAnimationFrame(syncPointerHover);
    const timer = window.setTimeout(syncPointerHover, 180);
    const settleTimer = window.setTimeout(syncPointerHover, 420);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(timer);
      window.clearTimeout(settleTimer);
    };
  }, [activeSlideKey]);

  const canCountIdle =
    hasUpNextSlide &&
    slides.length > 1 &&
    isActive &&
    isHomeInteractive &&
    !isDocHidden &&
    !prefersReducedMotion &&
    !descriptionReaderOpen &&
    !isHovered &&
    !isFocused;
  const canCountIdleRef = useRef(canCountIdle);
  canCountIdleRef.current = canCountIdle;

  const idleTimeoutMs = devFastIdle ? HERO_FAST_DEV_IDLE_TIMEOUT_MS : HERO_IDLE_TIMEOUT_MS;
  const monitorUserIdle =
    hasUpNextSlide &&
    slides.length > 1 &&
    isActive &&
    isHomeInteractive &&
    !isDocHidden &&
    !prefersReducedMotion;

  // Exit idle mode immediately whenever Home stops being eligible (tab switch,
  // modal/player opening, 6-slide mode, etc.).
  useEffect(() => {
    if (!monitorUserIdle && isIdleAutoPlayRef.current) {
      isIdleAutoPlayRef.current = false;
      setIsIdleAutoPlay(false);
    }
  }, [monitorUserIdle]);

  // Zero-re-render 2-minute user inactivity detector for the 7-slide Home hero.
  useEffect(() => {
    if (!monitorUserIdle || typeof window === 'undefined') {
      scheduleIdleTimerRef.current = null;
      return;
    }

    let idleTimerId: number | null = null;
    let lastScheduledAt = 0;
    let lastMoveCheckedAt = 0;
    let anchorPoint: { x: number; y: number } | null = null;

    const clearIdleTimer = () => {
      if (idleTimerId != null) {
        window.clearTimeout(idleTimerId);
        idleTimerId = null;
      }
    };

    const scheduleIdleTimer = (force = false) => {
      const now = Date.now();
      if (!force && idleTimerId != null && now - lastScheduledAt < IDLE_RESET_THROTTLE_MS) {
        return;
      }
      clearIdleTimer();
      lastScheduledAt = now;
      idleTimerId = window.setTimeout(() => {
        idleTimerId = null;
        if (!canCountIdleRef.current || hasBlockingOverlay()) {
          scheduleIdleTimer(true);
          return;
        }
        isIdleAutoPlayRef.current = true;
        setIsIdleAutoPlay(true);
        goNextAutoRef.current();
      }, idleTimeoutMs);
    };

    scheduleIdleTimerRef.current = scheduleIdleTimer;

    const recordUserActivity = () => {
      if (isIdleAutoPlayRef.current) {
        isIdleAutoPlayRef.current = false;
        setIsIdleAutoPlay(false);
        scheduleIdleTimer(true);
      } else {
        scheduleIdleTimer(false);
      }
    };

    const onPointerMove = (event: PointerEvent) => {
      const now = Date.now();
      if (now - lastMoveCheckedAt < POINTER_MOVE_SAMPLE_MS) return;
      lastMoveCheckedAt = now;
      const point = { x: event.clientX, y: event.clientY };
      if (!anchorPoint) {
        anchorPoint = point;
        return;
      }
      if (hasSignificantPointerMove(anchorPoint, point)) {
        anchorPoint = point;
        recordUserActivity();
      }
    };

    const onScrollActivity = () => recordUserActivity();

    window.addEventListener('wheel', recordUserActivity, { passive: true });
    window.addEventListener('scroll', onScrollActivity, { capture: true, passive: true });
    window.addEventListener('keydown', recordUserActivity, { passive: true });
    window.addEventListener('pointerdown', recordUserActivity, { passive: true });
    window.addEventListener('touchstart', recordUserActivity, { passive: true });
    window.addEventListener('pointermove', onPointerMove, { passive: true });

    scheduleIdleTimer(true);

    return () => {
      clearIdleTimer();
      scheduleIdleTimerRef.current = null;
      window.removeEventListener('wheel', recordUserActivity);
      window.removeEventListener('scroll', onScrollActivity, true);
      window.removeEventListener('keydown', recordUserActivity);
      window.removeEventListener('pointerdown', recordUserActivity);
      window.removeEventListener('touchstart', recordUserActivity);
      window.removeEventListener('pointermove', onPointerMove);
    };
  }, [monitorUserIdle, idleTimeoutMs]);

  // Re-arm the idle timer whenever a temporary pause (hovering buttons or
  // reading full synopsis) releases while parked in 7-slide mode.
  const prevCanCountIdleRef = useRef(canCountIdle);
  useEffect(() => {
    const wasCounting = prevCanCountIdleRef.current;
    prevCanCountIdleRef.current = canCountIdle;
    if (canCountIdle && !wasCounting && !isIdleAutoPlayRef.current) {
      scheduleIdleTimerRef.current?.(true);
    }
  }, [canCountIdle]);

  const autoPlayEnabled = !hasUpNextSlide || isIdleAutoPlay;
  const paused =
    !autoPlayEnabled ||
    !isActive ||
    !isHomeInteractive ||
    isHovered ||
    isFocused ||
    descriptionReaderOpen ||
    slides.length <= 1 ||
    isDocHidden ||
    prefersReducedMotion;

  useEffect(() => {
    remainingMsRef.current = AUTO_ADVANCE_MS;
    startedAtRef.current = 0;
  }, [activeSlideKey, cycleGen]);

  useEffect(() => {
    if (slides.length <= 1 || !activeSlide) return;
    if (paused) {
      if (startedAtRef.current > 0) {
        const elapsed = Date.now() - startedAtRef.current;
        remainingMsRef.current = Math.max(80, remainingMsRef.current - elapsed);
        startedAtRef.current = 0;
      }
      return;
    }
    let cancelled = false;
    startedAtRef.current = Date.now();
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      const nextSlide = slides[(safeIndexRef.current + 1) % slides.length];
      if (nextSlide && !warmedSlideKeysRef.current.has(nextSlide.key)) {
        void Promise.race([
          warmSlideAssets(nextSlide),
          new Promise<void>((resolve) => window.setTimeout(resolve, 3500)),
        ]).then(() => {
          if (!cancelled) goNextAutoRef.current();
        });
        return;
      }
      goNextAutoRef.current();
    }, Math.max(80, remainingMsRef.current));
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [paused, activeSlide, cycleGen, slides, warmSlideAssets]);

  const motionCustom = useMemo<HeroMotionCustom>(
    () => ({ dir: slideDirection, reduced: prefersReducedMotion }),
    [slideDirection, prefersReducedMotion],
  );

  const heroMinHeight = 'var(--home-hero-min-h, clamp(540px, calc(100vh - 295px), 1200px))';

  // Cold startup / catalog fetch skeleton
  if (loading && slides.length === 0) {
    return (
      <div
        data-backdrop-hero
        style={{ minHeight: heroMinHeight }}
        className="home-hero-shell relative w-full overflow-hidden bg-[#07060A]"
        aria-busy="true"
        aria-label="Loading Home showcase"
      >
        <div
          className="pointer-events-none absolute inset-0"
          style={{
            background: 'radial-gradient(ellipse at 75% 24%, rgba(255, 30, 109, 0.14), transparent 56%)',
          }}
        />
        <div className="home-hero-grad-y pointer-events-none absolute inset-0 bg-[linear-gradient(180deg,rgba(7,6,10,0.46)_0%,rgba(7,6,10,0.1)_40%,#07060A_100%)]" />
        <div
          style={{ minHeight: heroMinHeight }}
          className="home-hero-inner relative z-10 flex w-full flex-col justify-end px-6 pb-7 pt-28 md:pb-9 md:pt-32 2xl:px-8 2xl:pb-10"
        >
          <div className="home-hero-content max-w-2xl space-y-3">
            <div className="flex gap-2">
              <div className="kaiko-shimmer h-6 w-28 rounded-full" />
              <div className="kaiko-shimmer h-6 w-16 rounded-full" />
              <div className="kaiko-shimmer h-6 w-20 rounded-full" />
            </div>
            <div className="kaiko-shimmer h-12 w-3/4 rounded-2xl md:h-16" />
            <div className="kaiko-shimmer h-4 w-full max-w-lg rounded-lg" />
            <div className="kaiko-shimmer h-4 w-2/3 max-w-md rounded-lg" />
            <div className="flex gap-3 pt-2">
              <div className="kaiko-shimmer h-11 w-40 rounded-xl" />
              <div className="kaiko-shimmer h-11 w-36 rounded-xl" />
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (!activeSlide) return null;

  const isUpNextActive = activeSlide.kind === 'upNext';
  const upNextData = isUpNextActive ? activeSlide.data : null;
  const trendingItem = !isUpNextActive ? activeSlide.item : null;

  const badgeLookupTarget = upNextData
    ? { anilistId: activeAnilistId, title: upNextData.seasonName }
    : trendingItem!;
  const badgeState = statusFor?.(badgeLookupTarget) ?? null;
  const isLocalComplete = Boolean(
    badgeState?.isOnPc &&
      badgeState.downloadedEpisodes > 0 &&
      badgeState.downloadedEpisodes >= badgeState.totalEpisodes &&
      badgeState.totalEpisodes > 0,
  );
  const localMediaBadge =
    badgeState?.mediaBadge ??
    (badgeState?.hasDubAudio ? resolveMediaBadge({ hasDubAudio: true }) : null);

  const seasonLabel = formatSeasonLabel(
    activeEnriched?.season ?? trendingItem?.season,
    activeEnriched?.seasonYear ?? trendingItem?.seasonYear,
  );
  const episodeInfo = trendingItem
    ? trendingItem.status === 'RELEASING' && trendingItem.airingEpisode != null
      ? `Ep ${trendingItem.airingEpisode} airing`
      : trendingItem.episodesCount != null
        ? `${trendingItem.episodesCount} ${trendingItem.episodesCount === 1 ? 'ep' : 'eps'}`
        : null
    : null;
  const genres = trendingItem && Array.isArray(trendingItem.genres) ? trendingItem.genres.slice(0, 3) : [];

  const watchlistStatus = trendingItem ? getWatchlistStatus(trendingItem.anilistId) : null;
  const inPlanning = watchlistStatus === 'planning';
  const watchlistLabel =
    watchlistStatus === null
      ? 'Plan to Watch'
      : watchlistStatus === 'planning'
        ? 'In Plan to Watch'
        : watchlistStatus.charAt(0).toUpperCase() + watchlistStatus.slice(1);

  // Up Next episode formatting (mirrors UpNextWidget)
  const upNextProgress = upNextData?.progress ?? null;
  const upNextPercent =
    upNextProgress && upNextProgress.duration > 0
      ? Math.min(100, Math.round((upNextProgress.currentTime / upNextProgress.duration) * 100))
      : 0;
  const upNextStartAt = upNextProgress && !upNextProgress.completed ? upNextProgress.currentTime || 0 : 0;
  const upNextRemaining = upNextProgress ? Math.max(0, upNextProgress.duration - upNextProgress.currentTime) : 0;
  const upNextIsMovie = activeEnriched?.format
    ? activeEnriched.format.toUpperCase() === 'MOVIE'
    : Boolean(upNextData?.isMovie);
  const upNextKindHints = upNextData
    ? [
        activeEnriched?.format,
        upNextData.episode.fileName,
        upNextData.episode.kitsuTitle,
        upNextData.episode.episodeTitle,
        upNextData.seasonName,
      ]
    : [];
  const upNextBadgeLabel = upNextData
    ? resolveEpisodeBadgeLabel(upNextData.progress.episodeNumber, upNextIsMovie, ...upNextKindHints)
    : null;
  const upNextResumeTarget = upNextData
    ? resolveResumeUnitLabel(upNextData.progress.episodeNumber, upNextIsMovie, ...upNextKindHints)
    : '';
  const upNextParsedEpisodeTitle = upNextData ? cleanEpisodeTitle(upNextData.episode.fileName).displayTitle : null;
  const upNextRemoteEpTitle =
    upNextData && upNextRemoteMeta?.key === activeSlide.key ? upNextRemoteMeta.episodeTitle : null;
  const upNextEpisodeTitle = upNextData
    ? [
        upNextRemoteEpTitle,
        upNextData.episode.kitsuTitle,
        upNextData.episode.episodeTitle,
        upNextParsedEpisodeTitle,
      ].find((candidate) => !isReleaseText(candidate) && !/^episode\s*\d*$/i.test(candidate || '')) ||
      (upNextIsMovie && upNextBadgeLabel === 'Movie'
        ? 'Movie'
        : `Episode ${upNextData.progress.episodeNumber || upNextData.episode.episodeNumber || ''}`.trim())
    : null;

  return (
    <>
      <motion.section
        ref={sectionRef}
        data-backdrop-hero
        aria-roledescription="carousel"
        aria-label={hasUpNextSlide ? 'Featured anime spotlight' : 'Trending anime spotlight'}
        tabIndex={0}
        onPointerOver={(e) => {
          lastPointerRef.current = { x: e.clientX, y: e.clientY };
          setIsHovered(isPauseHoverTarget(e.target));
        }}
        onPointerMove={(e) => {
          lastPointerRef.current = { x: e.clientX, y: e.clientY };
          const over = isPauseHoverTarget(e.target);
          setIsHovered((prev) => (prev === over ? prev : over));
        }}
        onPointerOut={(e) => {
          const next = e.relatedTarget;
          if (!(next instanceof Node) || !e.currentTarget.contains(next)) {
            setIsHovered(false);
          } else {
            setIsHovered(isPauseHoverTarget(next));
          }
        }}
        onPointerLeave={() => {
          lastPointerRef.current = null;
          setIsHovered(false);
        }}
        onFocus={(e) => {
          if (e.target !== e.currentTarget && isPauseHoverTarget(e.target)) {
            setIsFocused(true);
          }
        }}
        onBlur={(e) => {
          const next = e.relatedTarget;
          if (!(next instanceof Element) || !e.currentTarget.contains(next) || !isPauseHoverTarget(next)) {
            setIsFocused(false);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft') {
            e.preventDefault();
            goPrev();
          } else if (e.key === 'ArrowRight') {
            e.preventDefault();
            goNext();
          }
        }}
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.35, ease: 'easeOut' }}
        style={{
          '--anime-hue': themeHue,
          minHeight: heroMinHeight,
          background: `radial-gradient(ellipse at 78% 24%, hsla(${themeHue}, 80%, 48%, .2), transparent 56%), #07060A`,
        } as React.CSSProperties}
        className="home-hero-shell group relative w-full overflow-hidden outline-none"
      >
        {/* Full-bleed backdrop artwork dissolved smoothly into --bg-void */}
        <div className="pointer-events-none absolute inset-0 overflow-hidden">
          <AnimatePresence mode="sync" custom={motionCustom} initial={false}>
            <motion.div
              key={activeSlide.key}
              custom={motionCustom}
              variants={backdropVariants}
              initial="enter"
              animate="center"
              exit="exit"
              className="absolute inset-0 will-change-transform transform-gpu"
            >
              {!(bannerLoaded && activeBannerUrl) && (
                <>
                  <div
                    aria-hidden
                    className="pointer-events-none absolute inset-0"
                    style={{
                      background: activeCoverColor
                        ? `radial-gradient(ellipse at 72% 28%, ${activeCoverColor}44, transparent 62%), radial-gradient(ellipse at 24% 82%, hsla(${themeHue}, 75%, 36%, 0.25), transparent 60%)`
                        : `radial-gradient(ellipse at 72% 28%, hsla(${themeHue}, 75%, 42%, 0.28), transparent 62%)`,
                    }}
                  />
                  {posterSrc && (
                    <FadeImage
                      key={`poster-${activeSlide.key}-${posterSrc}`}
                      src={posterSrc}
                      alt=""
                      aria-hidden
                      loading="eager"
                      decoding="async"
                      onError={() =>
                        setFailedPosterKeys((prev) => ({
                          ...prev,
                          [`${activeSlide.key}:${posterSrc}`]: true,
                        }))
                      }
                      loadedClassName="opacity-35"
                      fadeClassName="transition-opacity duration-500 ease-out motion-reduce:transition-none"
                      className="home-hero-art pointer-events-none absolute inset-0 h-full w-full scale-115 object-cover object-[center_14%] blur-2xl saturate-[1.2] select-none transform-gpu"
                    />
                  )}
                </>
              )}
              {activeBannerUrl && (
                <FadeImage
                  key={activeBannerUrl}
                  src={activeBannerUrl}
                  alt=""
                  aria-hidden
                  loading="eager"
                  decoding="async"
                  fetchPriority="high"
                  loadedClassName="opacity-90"
                  fadeClassName="transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none"
                  onImageReady={() => setBannerLoadedUrl(activeBannerUrl)}
                  onError={() => {
                    invalidateResolvedHeroBanner(activeAnilistId, activeBannerUrl);
                    setBannerFailedKeyUrl(`${activeSlide.key}:${activeBannerUrl}`);
                  }}
                  className="home-hero-art pointer-events-none absolute inset-0 h-full w-full origin-[center_20%] object-cover object-[center_14%] saturate-[1.18] group-hover:scale-[1.02] select-none"
                />
              )}
            </motion.div>
          </AnimatePresence>
        </div>

        {/* Cinematic gradients */}
        <div className="home-hero-grad-x pointer-events-none absolute inset-0 bg-[linear-gradient(90deg,rgba(7,6,10,0.88)_0%,rgba(7,6,10,0.46)_34%,rgba(7,6,10,0.04)_68%)]" />
        <div className="home-hero-grad-y pointer-events-none absolute inset-0 bg-[linear-gradient(180deg,rgba(7,6,10,0.46)_0%,rgba(7,6,10,0.0)_22%,rgba(7,6,10,0.18)_54%,rgba(7,6,10,0.78)_80%,rgba(7,6,10,0.96)_92%,#07060A_100%)]" />
        <div
          className="pointer-events-none absolute inset-0"
          style={{
            background:
              'radial-gradient(ellipse 56% 78% at 10% 92%, rgba(7,6,10,0.82) 0%, rgba(7,6,10,0.38) 55%, transparent 100%)',
          }}
        />
        <div
          className="pointer-events-none absolute inset-0"
          style={{
            background: `radial-gradient(ellipse at 80% 18%, hsla(${themeHue}, 90%, 58%, .2), transparent 58%)`,
          }}
        />

        {/* Foreground layout */}
        <div
          style={{ minHeight: heroMinHeight }}
          className="home-hero-inner relative z-10 flex w-full flex-col justify-end px-6 pb-7 pt-28 md:pb-9 md:pt-32 2xl:px-8 2xl:pb-10"
        >
          <div className="flex flex-col gap-5 lg:flex-row lg:items-end lg:justify-between">
            <AnimatePresence mode="wait" custom={motionCustom} initial={false}>
              <motion.div
                key={activeSlide.key}
                custom={motionCustom}
                variants={contentContainerVariants}
                initial="enter"
                animate="center"
                exit="exit"
                className="home-hero-content flex max-w-3xl flex-col"
              >
                {/* Metadata badges */}
                <motion.div
                  custom={motionCustom}
                  variants={contentTierVariants}
                  className="home-hero-badges mb-2.5 flex flex-wrap items-center gap-1.5"
                >
                  {isUpNextActive && upNextData ? (
                    <>
                      <HeroMetaChip className="border-white/[0.15] bg-[#0e0914]/80 text-white">
                        <Play
                          className="h-3 w-3 shrink-0 fill-current"
                          style={{ color: `hsl(${themeHue} 88% 66%)` }}
                        />
                        <span>{upNextData.isUpNext ? 'Up next' : 'Continue watching'}</span>
                      </HeroMetaChip>

                      {upNextBadgeLabel && (
                        <HeroMetaChip>
                          <span>{upNextBadgeLabel}</span>
                        </HeroMetaChip>
                      )}

                      {seasonLabel && (
                        <HeroMetaChip>
                          <span>{seasonLabel}</span>
                        </HeroMetaChip>
                      )}
                    </>
                  ) : trendingItem ? (
                    <>
                      <HeroMetaChip className="border-white/[0.15] bg-[#0e0914]/80 text-white">
                        <Flame
                          className="h-3 w-3 shrink-0"
                          style={{ color: `hsl(${themeHue} 88% 66%)` }}
                        />
                        <span>Trending #{activeSlide.kind === 'trending' ? activeSlide.trendingRank : safeIndex + 1}</span>
                      </HeroMetaChip>

                      {trendingItem.averageScore != null && (
                        <HeroMetaChip>
                          <Star className="h-3 w-3 fill-amber-400 text-amber-400" />
                          <span className="tabular-nums">{Math.round(trendingItem.averageScore)}%</span>
                        </HeroMetaChip>
                      )}

                      {seasonLabel && (
                        <HeroMetaChip>
                          <span>{seasonLabel}</span>
                        </HeroMetaChip>
                      )}

                      {episodeInfo && (
                        <HeroMetaChip>
                          <span>{episodeInfo}</span>
                        </HeroMetaChip>
                      )}

                      {genres.map((genre) => (
                        <HeroMetaChip key={genre} className="hidden sm:inline-flex text-zinc-300">
                          <span>{genre}</span>
                        </HeroMetaChip>
                      ))}
                    </>
                  ) : null}

                  {badgeState?.isDownloading && (
                    <HeroMetaChip title="Downloading to this PC" className="animate-pulse text-rose-200">
                      <ArrowDownToLine className="h-3 w-3 text-rose-300" />
                      <span className="tabular-nums">{Math.round(badgeState.downloadProgress ?? 0)}%</span>
                    </HeroMetaChip>
                  )}

                  {badgeState?.isOnPc && (
                    <HeroMetaChip
                      title={isLocalComplete ? 'Fully downloaded on this PC' : 'On this PC'}
                      className={isLocalComplete ? 'text-emerald-200' : 'text-zinc-200'}
                    >
                      <HardDrive className={`h-3 w-3 ${isLocalComplete ? 'text-emerald-300' : 'text-zinc-400'}`} />
                      <span className="tabular-nums">
                        {badgeState.downloadedEpisodes}/{badgeState.totalEpisodes}
                      </span>
                    </HeroMetaChip>
                  )}

                  {badgeState?.isWatched && (
                    <HeroMetaChip title="Watched" className="text-emerald-200">
                      <Check className="h-3 w-3 text-emerald-300" />
                      <span>Watched</span>
                    </HeroMetaChip>
                  )}

                  {localMediaBadge && (
                    <HeroMetaChip
                      title={localMediaBadge.tooltip}
                      className={
                        localMediaBadge.tone === 'ai'
                          ? 'text-indigo-200'
                          : localMediaBadge.tone === 'cc'
                            ? 'text-fuchsia-200'
                            : localMediaBadge.hasDub
                              ? 'text-emerald-200'
                              : undefined
                      }
                    >
                      {localMediaBadge.hasDub ? (
                        <Volume2
                          className={`h-3 w-3 ${
                            localMediaBadge.tone === 'ai'
                              ? 'text-indigo-300'
                              : localMediaBadge.tone === 'cc'
                                ? 'text-fuchsia-300'
                                : 'text-emerald-300'
                          }`}
                        />
                      ) : (
                        <span className={`kchip-dot ${localMediaBadge.dotClass}`} />
                      )}
                      <span>{localMediaBadge.label}</span>
                    </HeroMetaChip>
                  )}
                </motion.div>

                {/* Clearlogo or typographic fallback title + Up Next episode title */}
                <motion.div custom={motionCustom} variants={contentTierVariants} className="flex flex-col">
                  {activeLogoUrl && activeAnilistId != null && (
                    <img
                      key={activeLogoUrl}
                      src={activeLogoUrl}
                      alt={displayTitle}
                      title={displayTitle}
                      decoding="async"
                      data-hero-pause-hover="true"
                      onError={() => {
                        const failedTarget = activeLogoUrl;
                        verifiedLogoByUrlCache.set(failedTarget, false);
                        const fallbackUrl = activeArtwork?.fallbackLogoUrl;
                        setResolvedLogoById((prev) => {
                          if (prev[activeAnilistId] !== failedTarget) return prev;
                          return {
                            ...prev,
                            [activeAnilistId]:
                              fallbackUrl && fallbackUrl !== failedTarget && verifiedLogoByUrlCache.get(fallbackUrl) === true
                                ? fallbackUrl
                                : null,
                          };
                        });
                      }}
                      className="home-hero-logo mb-1.5 max-h-24 w-auto max-w-[min(100%,420px)] self-start object-contain object-left drop-shadow-[0_10px_28px_rgba(0,0,0,0.85)] select-none md:max-h-32 md:max-w-[520px] 2xl:max-h-36 2xl:max-w-[580px]"
                    />
                  )}
                  <h2
                    data-hero-pause-hover={showLogo ? undefined : 'true'}
                    className={
                      showLogo
                        ? 'sr-only'
                        : "home-hero-title w-fit self-start max-w-3xl font-sans text-4xl font-black leading-[1.03] tracking-tight text-white drop-shadow-lg md:text-6xl 2xl:text-7xl"
                    }
                    title={displayTitle}
                  >
                    {displayTitle}
                  </h2>

                  {isUpNextActive && upNextEpisodeTitle && (
                    <p className="home-hero-ep-title mt-2 font-sans text-lg font-bold tracking-[-0.01em] text-zinc-100 [text-shadow:0_2px_12px_rgba(0,0,0,0.9)] md:text-xl 2xl:text-[22px]">
                      {upNextEpisodeTitle}
                    </p>
                  )}
                </motion.div>

                {(synopsis || (isUpNextActive && upNextProgress && upNextProgress.duration > 0)) && (
                  <motion.div custom={motionCustom} variants={contentTierVariants} className="flex flex-col">
                    {synopsis && (
                      <>
                        <p
                          ref={descriptionRef}
                          data-hero-pause-hover="true"
                          onClick={() => {
                            if (descriptionClamped) setDescriptionReaderOpen(true);
                          }}
                          title={descriptionClamped ? 'Show full description' : undefined}
                          className={`home-hero-desc mt-2.5 w-fit max-w-xl text-[13.5px] leading-relaxed text-zinc-300/90 [text-shadow:0_2px_10px_rgba(0,0,0,0.95)] transition-colors md:text-sm 2xl:max-w-2xl 2xl:text-[15px] line-clamp-2 ${
                            descriptionClamped ? 'cursor-pointer hover:text-white' : ''
                          }`}
                        >
                          {synopsis}
                        </p>
                        {descriptionClamped && (
                          <button
                            type="button"
                            data-hero-pause-hover="true"
                            onClick={() => setDescriptionReaderOpen(true)}
                            className="home-hero-show-more mt-1 inline-flex items-center gap-1 self-start font-sans text-xs font-semibold text-rose-300/90 [text-shadow:0_1px_6px_rgba(0,0,0,0.95)] transition-colors hover:text-rose-200"
                          >
                            Read full synopsis <span aria-hidden="true">↗</span>
                          </button>
                        )}
                      </>
                    )}

                    {/* Up Next playback progress bar */}
                    {isUpNextActive && upNextProgress && upNextProgress.duration > 0 && (
                      <div className={`home-hero-progress max-w-md 2xl:max-w-lg ${synopsis ? 'mt-4' : 'mt-5'}`}>
                        <div className="home-hero-progress-meta mb-1.5 flex items-center justify-between font-sans text-xs font-medium text-zinc-300/90 tabular-nums [text-shadow:0_1px_8px_rgba(0,0,0,0.95)]">
                          <span className="inline-flex items-center gap-1.5">
                            <Clock3 className="h-3.5 w-3.5 text-zinc-400" />
                            {upNextProgress.currentTime > 0
                              ? `${formatTime(upNextProgress.currentTime)} / ${formatTime(upNextProgress.duration)}`
                              : formatTime(upNextProgress.duration)}
                          </span>
                          <span className="text-zinc-400">
                            {upNextProgress.currentTime > 0
                              ? `${upNextPercent > 0 ? `${upNextPercent}% · ` : ''}${Math.max(1, Math.round(upNextRemaining / 60))} min left`
                              : 'Ready to start'}
                          </span>
                        </div>
                        <div className="home-hero-progress-track h-1 overflow-hidden rounded-full bg-white/[0.14] backdrop-blur-sm">
                          <div
                            className="h-full rounded-full transition-all duration-300"
                            style={{
                              width: `${upNextProgress.currentTime > 0 ? Math.max(2, upNextPercent) : 0}%`,
                              background: `linear-gradient(90deg, hsl(${themeHue} 78% 48%), #FF4D8D)`,
                              boxShadow: '0 0 12px rgba(255, 50, 120, 0.45)',
                            }}
                          />
                        </div>
                      </div>
                    )}
                  </motion.div>
                )}

                {/* Action buttons */}
                <motion.div
                  custom={motionCustom}
                  variants={contentTierVariants}
                  className="home-hero-actions mt-5 flex flex-wrap items-center gap-3"
                >
                  {isUpNextActive && upNextData ? (
                    <>
                      <button
                        type="button"
                        data-hero-pause-hover="true"
                        onClick={() => onPlayEpisode?.(upNextData.episode, upNextStartAt)}
                        title={`${upNextStartAt > 0 ? 'Resume' : 'Play'} ${upNextResumeTarget}`}
                        className="home-hero-btn-primary btn-hue inline-flex items-center gap-2.5 rounded-xl px-6 py-3.5 font-sans text-sm font-bold tracking-[0.01em] text-white transition hover:-translate-y-0.5 active:translate-y-0"
                      >
                        <Play className="h-4 w-4 fill-current" />
                        <span>
                          {upNextStartAt > 0 ? `Resume ${upNextResumeTarget}` : `Play ${upNextResumeTarget}`}
                        </span>
                      </button>

                      {onOpenUpNextDetails && (
                        <button
                          type="button"
                          data-hero-pause-hover="true"
                          onClick={onOpenUpNextDetails}
                          className="group/btn home-hero-btn-secondary inline-flex items-center gap-2 rounded-xl border border-white/[0.12] bg-[#0e0915]/70 px-5 py-3.5 font-sans text-sm font-semibold text-zinc-100 shadow-[0_4px_18px_rgba(0,0,0,0.3)] backdrop-blur-md transition hover:border-white/25 hover:bg-[#171024]/85 hover:text-white"
                        >
                          <span>Anime overview</span>
                          <ArrowRight className="h-4 w-4 text-zinc-300 transition-transform duration-150 group-hover/btn:translate-x-0.5 group-hover/btn:text-white" />
                        </button>
                      )}
                    </>
                  ) : trendingItem ? (
                    <>
                      <button
                        type="button"
                        data-hero-pause-hover="true"
                        onClick={() => onSelectItem(trendingItem)}
                        className="group/explore home-hero-btn-primary btn-hue inline-flex items-center gap-2.5 rounded-xl px-6 py-3.5 font-sans text-sm font-bold tracking-[0.01em] text-white transition hover:-translate-y-0.5 active:translate-y-0"
                      >
                        <span>Explore anime</span>
                        <ArrowRight className="h-4 w-4 transition-transform duration-150 group-hover/explore:translate-x-0.5" />
                      </button>

                      {onWatchTrailer && (
                        <button
                          type="button"
                          data-hero-pause-hover="true"
                          onClick={() => onWatchTrailer(trendingItem)}
                          className="home-hero-btn-secondary inline-flex items-center gap-2 rounded-xl border border-white/[0.12] bg-[#0e0915]/70 px-5 py-3.5 font-sans text-sm font-semibold text-zinc-100 shadow-[0_4px_18px_rgba(0,0,0,0.3)] backdrop-blur-md transition hover:border-white/25 hover:bg-[#171024]/85 hover:text-white"
                        >
                          <Play className="h-4 w-4 fill-current" />
                          <span>Watch trailer</span>
                        </button>
                      )}

                      <button
                        type="button"
                        data-hero-pause-hover="true"
                        onClick={() =>
                          void toggleSave({
                            anilistId: trendingItem.anilistId,
                            idMal: trendingItem.idMal,
                            title: displayTitle,
                            posterUrl: trendingItem.posterUrl,
                            episodesCount: trendingItem.episodesCount,
                          })
                        }
                        className={`home-hero-btn-secondary inline-flex items-center gap-2 rounded-xl border px-4 py-3.5 font-sans text-sm font-semibold shadow-[0_4px_18px_rgba(0,0,0,0.3)] backdrop-blur-md transition ${
                          inPlanning
                            ? 'border-rose-400/40 bg-rose-500/20 text-rose-100 hover:bg-rose-500/30'
                            : 'border-white/[0.12] bg-[#0e0915]/70 text-zinc-100 hover:border-white/25 hover:bg-[#171024]/85 hover:text-white'
                        }`}
                      >
                        {watchlistStatus ? <Check className="h-4 w-4 text-rose-300" /> : <Bookmark className="h-4 w-4" />}
                        <span>{watchlistLabel}</span>
                      </button>
                    </>
                  ) : null}
                </motion.div>
              </motion.div>
            </AnimatePresence>

            {/* Bottom-right Carousel Controls: Frosted hairline progress + split rocker */}
            {slides.length > 1 && (
              <div className="flex shrink-0 items-center gap-2 self-start lg:self-end">
                <div
                  role="tablist"
                  aria-label="Featured slides"
                  data-hero-pause-hover="true"
                  className="trending-hero-control-bar flex h-10 items-center gap-1.5 rounded-xl border border-white/[0.13] bg-[#140e20]/38 px-3.5 backdrop-blur-md backdrop-saturate-150 shadow-[inset_0_1px_0_rgba(255,255,255,0.12),0_8px_24px_rgba(0,0,0,0.32)]"
                >
                  {slides.map((slide, idx) => {
                    const isSlideActive = idx === safeIndex;
                    const slideEnriched = slide.anilistId != null ? enrichedDetailsById[slide.anilistId] : undefined;
                    const slideTitle =
                      slide.kind === 'upNext'
                        ? cleanSeriesTitle(slide.data.seasonName) || slide.data.seasonName
                        : resolveAnimeTitle(
                            slideEnriched?.rawTitle ?? slide.item.rawTitle,
                            slideEnriched?.synonyms ?? slide.item.synonyms,
                            titleLanguage,
                          ) || slide.item.title;
                    return (
                      <button
                        key={slide.key}
                        type="button"
                        role="tab"
                        aria-selected={isSlideActive}
                        aria-label={`Slide ${idx + 1}: ${slideTitle}`}
                        title={slideTitle}
                        onMouseDown={(e) => e.preventDefault()}
                        onMouseEnter={() => void warmSlideAssets(slide)}
                        onFocus={() => void warmSlideAssets(slide)}
                        onClick={() => selectSlide(idx)}
                        className="group/seg relative flex h-7 items-center py-2 outline-none focus:outline-none focus-visible:outline-none"
                      >
                        <span
                          className={`block h-[3px] overflow-hidden rounded-full transition-all duration-300 ${
                            isSlideActive
                              ? 'w-9 bg-white/20'
                              : 'w-3.5 bg-white/25 group-hover/seg:w-5 group-hover/seg:bg-white/55 group-focus-visible/seg:bg-white/75'
                          }`}
                        >
                          {isSlideActive &&
                            (autoPlayEnabled ? (
                              <span
                                key={`${slide.key}-${cycleGen}`}
                                className="trending-hero-progress-fill block h-full w-full rounded-full bg-white shadow-[0_0_8px_rgba(255,255,255,0.65)]"
                                style={{
                                  animationDuration: `${AUTO_ADVANCE_MS}ms`,
                                  animationPlayState: paused ? 'paused' : 'running',
                                }}
                              />
                            ) : (
                              <span className="block h-full w-full rounded-full bg-white/90 shadow-[0_0_8px_rgba(255,255,255,0.5)]" />
                            ))}
                        </span>
                      </button>
                    );
                  })}
                </div>

                <div
                  data-hero-pause-hover="true"
                  className="trending-hero-control-bar flex h-10 items-center overflow-hidden rounded-xl border border-white/[0.13] bg-[#140e20]/38 backdrop-blur-md backdrop-saturate-150 shadow-[inset_0_1px_0_rgba(255,255,255,0.12),0_8px_24px_rgba(0,0,0,0.32)]"
                >
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => {
                      const prevSlide = slides[(safeIndex - 1 + slides.length) % slides.length];
                      if (prevSlide) void warmSlideAssets(prevSlide);
                    }}
                    onFocus={() => {
                      const prevSlide = slides[(safeIndex - 1 + slides.length) % slides.length];
                      if (prevSlide) void warmSlideAssets(prevSlide);
                    }}
                    onClick={goPrev}
                    aria-label="Previous slide"
                    title="Previous slide"
                    className="group/prev trending-hero-rocker-btn flex h-full w-10 items-center justify-center text-zinc-200/90 outline-none transition-colors duration-150 hover:bg-white/[0.10] hover:text-white active:bg-white/[0.16] focus:outline-none focus-visible:outline-none focus-visible:bg-white/[0.14]"
                  >
                    <ChevronLeft className="h-4 w-4 transition-transform duration-150 group-hover/prev:-translate-x-0.5" />
                  </button>
                  <span aria-hidden className="h-4 w-px bg-white/[0.12]" />
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => {
                      const nextSlide = slides[(safeIndex + 1) % slides.length];
                      if (nextSlide) void warmSlideAssets(nextSlide);
                    }}
                    onFocus={() => {
                      const nextSlide = slides[(safeIndex + 1) % slides.length];
                      if (nextSlide) void warmSlideAssets(nextSlide);
                    }}
                    onClick={goNext}
                    aria-label="Next slide"
                    title="Next slide"
                    className="group/next trending-hero-rocker-btn flex h-full w-10 items-center justify-center text-zinc-200/90 outline-none transition-colors duration-150 hover:bg-white/[0.10] hover:text-white active:bg-white/[0.16] focus:outline-none focus-visible:outline-none focus-visible:bg-white/[0.14]"
                  >
                    <ChevronRight className="h-4 w-4 transition-transform duration-150 group-hover/next:translate-x-0.5" />
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </motion.section>

      {/* Full-description reader modal */}
      {descriptionReaderOpen && synopsis && (
        <div
          className="fixed inset-0 z-[80] flex items-center justify-center modal-dimmer p-4 animate-in fade-in duration-150"
          onClick={() => setDescriptionReaderOpen(false)}
        >
          <section
            role="dialog"
            aria-modal="true"
            data-modal="true"
            aria-labelledby="trending-hero-description-title"
            className="modal-glass flex max-h-[min(78vh,760px)] w-full max-w-2xl flex-col overflow-hidden rounded-2xl animate-in zoom-in-95 duration-150"
            onClick={(event) => event.stopPropagation()}
          >
            <header className="flex items-start justify-between gap-4 border-b border-white/[0.07] px-5 py-4 sm:px-6">
              <div className="min-w-0">
                <p className="text-[10px] font-bold uppercase tracking-[0.2em] text-rose-300">
                  {isUpNextActive
                    ? upNextData?.isUpNext
                      ? 'Up Next · Synopsis'
                      : 'Continue Watching · Synopsis'
                    : `Trending #${activeSlide.kind === 'trending' ? activeSlide.trendingRank : safeIndex + 1} · Synopsis`}
                </p>
                <h2
                  id="trending-hero-description-title"
                  className="mt-1 line-clamp-2 text-base font-bold text-white sm:text-lg"
                >
                  {displayTitle}
                </h2>
                <p className="mt-0.5 truncate text-[11px] text-zinc-500">
                  {isUpNextActive
                    ? upNextEpisodeTitle || [upNextBadgeLabel, seasonLabel].filter(Boolean).join(' · ')
                    : [seasonLabel, episodeInfo].filter(Boolean).join(' · ')}
                </p>
              </div>
              <button
                type="button"
                autoFocus
                aria-label="Close full description"
                onClick={() => setDescriptionReaderOpen(false)}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-white/10 text-zinc-400 transition hover:bg-white/10 hover:text-white focus:outline-none focus:ring-2 focus:ring-white/30"
              >
                <X className="h-4 w-4" />
              </button>
            </header>
            <div className="overflow-y-auto px-5 py-5 text-sm leading-7 text-zinc-200 sm:px-6 sm:py-6">
              {synopsis}
            </div>
            <footer className="flex justify-end border-t border-white/[0.07] px-5 py-3 sm:px-6">
              <button
                type="button"
                onClick={() => setDescriptionReaderOpen(false)}
                className="rounded-lg px-3 py-2 text-xs font-semibold text-zinc-300 transition hover:bg-white/10 hover:text-white"
              >
                Close
              </button>
            </footer>
          </section>
        </div>
      )}
    </>
  );
};

export const TrendingHeroCarousel = React.memo(TrendingHeroCarouselImpl);
