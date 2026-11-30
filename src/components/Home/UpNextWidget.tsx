import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { ArrowRight, Clock3, Play, X } from 'lucide-react';
import { Episode, HeroBannerSources, PlaybackProgress, RemoteEpisodesResult } from '../../types';
import { formatTime, cleanSeriesTitle, cleanEpisodeTitle, resolveEpisodeBadgeLabel, resolveResumeUnitLabel } from '../../utils/format';
import { buildHeroBannerCandidates, invalidateResolvedHeroBanner, useResolvedHeroBanner } from '../../utils/heroBanner';
import { FadeImage } from '../common/FadeImage';

export interface UpNextData {
  progress: PlaybackProgress;
  episode: Episode;
  seasonName: string;
  posterUrl?: string | null;
  bannerUrl?: string | null;
  synopsis?: string | null;
  anilistId?: number | null;
  isUpNext: boolean;
  isMovie?: boolean;
}

interface UpNextWidgetProps {
  data: UpNextData;
  isActive?: boolean;
  onPlay: (episode: Episode, startAt?: number) => void;
  onOpenDetails?: () => void;
  onWatchTrailer?: () => void;
}

const hueByUrlCache = new Map<string, number | null>();

const UpNextWidgetImpl: React.FC<UpNextWidgetProps> = ({ data, isActive = true, onPlay, onOpenDetails }) => {
  const { progress, episode, seasonName, posterUrl, bannerUrl, synopsis, anilistId } = data;

  // Use hosted artwork only. The local thumbnail endpoint may need to seek and
  // decode the full episode file, which is too expensive for the Home banner.
  const posterCandidates = useMemo(
    () => [posterUrl, episode.kitsuThumbnail].filter(
      (src): src is string => Boolean(src)
    ),
    [posterUrl, episode.kitsuThumbnail]
  );
  const [posterIdx, setPosterIdx] = useState(0);

  useEffect(() => {
    setPosterIdx(0);
  }, [posterCandidates]);

  const [remoteBannerArtwork, setRemoteBannerArtwork] = useState<{
    id: number | null;
    bannerUrl: string | null;
    fallbackBannerUrl: string | null;
    kitsuBannerUrl: string | null;
    tvdbSeasonBannerUrl: string | null;
    aniListBannerUrl: string | null;
  }>({ id: null, bannerUrl: null, fallbackBannerUrl: null, kitsuBannerUrl: null, tvdbSeasonBannerUrl: null, aniListBannerUrl: null });
  const [settledBannerAnimeId, setSettledBannerAnimeId] = useState<number | null>(null);
  const [bannerFailed, setBannerFailed] = useState(false);
  const [bannerLoaded, setBannerLoaded] = useState(false);
  const [artworkHue, setArtworkHue] = useState<number | null>(null);

  const activeArtwork = remoteBannerArtwork.id === (anilistId ?? null) ? remoteBannerArtwork : null;
  const heroSourcesSettled =
    anilistId == null ||
    typeof window === 'undefined' ||
    settledBannerAnimeId === anilistId ||
    (!window.electronAPI?.getFastHeroBannerSources && !window.electronAPI?.getRemoteEpisodes);

  const bannerCandidates = useMemo(
    () =>
      buildHeroBannerCandidates(
        [
          activeArtwork?.kitsuBannerUrl,
          activeArtwork?.tvdbSeasonBannerUrl,
          activeArtwork?.aniListBannerUrl,
          bannerUrl,
        ],
        [activeArtwork?.bannerUrl, activeArtwork?.fallbackBannerUrl],
      ),
    [activeArtwork, bannerUrl],
  );
  const { bannerUrl: resolvedBannerUrl } = useResolvedHeroBanner({
    anilistId,
    settled: heroSourcesSettled,
    candidates: bannerCandidates,
  });
  const activeBannerUrl = !bannerFailed ? resolvedBannerUrl : null;

  const mergeBannerArtwork = (targetId: number, artwork?: Partial<HeroBannerSources> | null) => {
    if (!artwork) return;
    setRemoteBannerArtwork((prev) => {
      const sameId = prev.id === targetId;
      const kitsuBannerUrl = artwork.kitsuBannerUrl ?? (sameId ? prev.kitsuBannerUrl : null);
      const tvdbSeasonBannerUrl = artwork.tvdbSeasonBannerUrl ?? (sameId ? prev.tvdbSeasonBannerUrl : null);
      const aniListBannerUrl = artwork.aniListBannerUrl ?? (sameId ? prev.aniListBannerUrl : null);
      const nextBannerUrl = artwork.bannerUrl ?? (sameId ? prev.bannerUrl : null);
      const fallbackBannerUrl = artwork.fallbackBannerUrl ?? (sameId ? prev.fallbackBannerUrl : null);
      if (
        sameId &&
        kitsuBannerUrl === prev.kitsuBannerUrl &&
        tvdbSeasonBannerUrl === prev.tvdbSeasonBannerUrl &&
        aniListBannerUrl === prev.aniListBannerUrl &&
        nextBannerUrl === prev.bannerUrl &&
        fallbackBannerUrl === prev.fallbackBannerUrl
      ) {
        return prev;
      }
      return {
        id: targetId,
        bannerUrl: nextBannerUrl,
        fallbackBannerUrl,
        kitsuBannerUrl,
        tvdbSeasonBannerUrl,
        aniListBannerUrl,
      };
    });
  };

  useEffect(() => {
    setBannerFailed(false);
    setBannerLoaded(false);
  }, [resolvedBannerUrl]);

  const [logoState, setLogoState] = useState<{
    id: number | null;
    urls: string[];
    failedUrls: string[];
    rejectedUrls: string[];
    loadedUrl: string | null;
    retryTick: number;
  }>({ id: null, urls: [], failedUrls: [], rejectedUrls: [], loadedUrl: null, retryTick: 0 });
  const [logoSettledSources, setLogoSettledSources] = useState<{
    id: number | null;
    fast: boolean;
    remote: boolean;
    retryGen: number;
  }>({ id: null, fast: false, remote: false, retryGen: 0 });
  const logoImgRef = useRef<HTMLImageElement | null>(null);
  const currentAnilistIdRef = useRef<number | null>(anilistId ?? null);
  currentAnilistIdRef.current = anilistId ?? null;
  const logoImgRetryCountRef = useRef<{ id: number | null; count: number }>({ id: null, count: 0 });
  const logoMetaRetryCountRef = useRef<{ id: number | null; count: number }>({ id: null, count: 0 });
  const logoMetaInFlightRef = useRef(false);
  const retryLogoIfMissingRef = useRef<(() => void) | null>(null);
  const retryDetailsIfMissingRef = useRef<(() => void) | null>(null);

  const mergeLogoUrls = useCallback((targetId: number, incomingUrls: Array<string | null | undefined>) => {
    if (currentAnilistIdRef.current !== targetId) return;
    const cleaned = incomingUrls.filter((url): url is string => typeof url === 'string' && url.length > 0);
    if (cleaned.length === 0) return;
    setLogoState((prev) => {
      const base =
        prev.id === targetId
          ? prev
          : { id: targetId, urls: [], failedUrls: [], rejectedUrls: [], loadedUrl: null, retryTick: 0 };
      const existingSet = new Set(base.urls);
      const additions = cleaned.filter((url) => !existingSet.has(url));
      if (additions.length === 0 && prev.id === targetId) return prev;
      return {
        ...base,
        urls: [...base.urls, ...additions],
      };
    });
  }, []);

  useEffect(() => {
    const targetId = anilistId ?? null;
    setLogoState({
      id: targetId,
      urls: [],
      failedUrls: [],
      rejectedUrls: [],
      loadedUrl: null,
      retryTick: 0,
    });
    logoImgRetryCountRef.current = { id: targetId, count: 0 };
    logoMetaRetryCountRef.current = { id: targetId, count: 0 };
    logoMetaInFlightRef.current = false;
  }, [anilistId]);

  // Fast hero artwork resolution (<200 ms on cold titles, ~1 ms cached) — never
  // stalled behind remote episode list/pagination queues.
  useEffect(() => {
    const targetId = anilistId ?? null;
    const hasFastHeroApi = Boolean(targetId && window.electronAPI?.getFastHeroBannerSources);
    const hasRemoteApi = Boolean(targetId && window.electronAPI?.getRemoteEpisodes);
    setLogoSettledSources({
      id: targetId,
      fast: !hasFastHeroApi,
      remote: !hasRemoteApi,
      retryGen: 0,
    });
    if (!targetId) return;
    const fastFetch = window.electronAPI?.getFastHeroBannerSources;
    if (!fastFetch) return;
    let cancelled = false;
    fastFetch(targetId)
      .then((artwork) => {
        if (cancelled) return;
        mergeBannerArtwork(targetId, artwork);
        mergeLogoUrls(targetId, [artwork?.logoUrl, artwork?.fallbackLogoUrl]);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) {
          setSettledBannerAnimeId(targetId);
          setLogoSettledSources((prev) =>
            prev.id === targetId
              ? { ...prev, fast: true }
              : { id: targetId, fast: true, remote: !hasRemoteApi, retryGen: 0 }
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [anilistId, mergeLogoUrls]);

  // Give the home hero the title's own color palette. Hosts that disallow
  // canvas reads simply keep the deterministic per-title fallback.
  const fallbackHue = useMemo(() => {
    const seed = `${anilistId ?? ''}:${seasonName}`;
    let hash = 2166136261;
    for (let i = 0; i < seed.length; i++) hash = Math.imul(hash ^ seed.charCodeAt(i), 16777619);
    return (hash >>> 0) % 360;
  }, [anilistId, seasonName]);
  const [apiEpisodeTitle, setApiEpisodeTitle] = useState<string | null>(null);
  const [apiEpisodeSynopsis, setApiEpisodeSynopsis] = useState<string | null>(null);

  useEffect(() => {
    setApiEpisodeTitle(null);
    setApiEpisodeSynopsis(null);
    if (!anilistId || !window.electronAPI?.getRemoteEpisodes) {
      return;
    }
    let cancelled = false;
    const hasFastHeroApi = Boolean(window.electronAPI?.getFastHeroBannerSources);
    const parsedNumber =
      cleanEpisodeTitle(episode.fileName).episodeNumber ??
      (parseInt(String(progress.episodeNumber || episode.episodeNumber || '').replace(/\D/g, ''), 10) || null);

    const applyRemoteResult = (result?: RemoteEpisodesResult | null) => {
      if (cancelled || !result) return;
      const match = (result.episodes ?? []).find((item) => item.number === parsedNumber);
      if (match?.title) setApiEpisodeTitle(match.title);
      if (match?.synopsis) setApiEpisodeSynopsis(match.synopsis);
      mergeBannerArtwork(anilistId, result);
      mergeLogoUrls(anilistId, [result.logoUrl, result.fallbackLogoUrl]);
    };

    window.electronAPI.getRemoteEpisodes(anilistId)
      .then((result) => applyRemoteResult(result))
      .catch(() => {})
      .finally(() => {
        if (!cancelled) {
          if (!hasFastHeroApi) setSettledBannerAnimeId(anilistId);
          setLogoSettledSources((prev) =>
            prev.id === anilistId
              ? { ...prev, remote: true }
              : { id: anilistId, fast: !hasFastHeroApi, remote: true, retryGen: 0 }
          );
        }
      });
    const unsubscribe = window.electronAPI?.onRemoteEpisodesUpdated?.((updatedId, result) => {
      if (updatedId === anilistId) applyRemoteResult(result);
    });
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [anilistId, episode.fileName, progress.episodeNumber, episode.episodeNumber, mergeLogoUrls]);

  // Episode synopsis takes priority over the series overview when available,
  // falling back to the AniList anime description (cached 24 h on main), then
  // to the scanned local folder synopsis.
  // The Show more/less marker lives OUTSIDE the clamped paragraph — an inline
  // "…more" span sits past the clamp cut and would never be visible.
  const [animeDescription, setAnimeDescription] = useState<string | null>(null);
  const [apiFormat, setApiFormat] = useState<string | null>(null);
  const descriptionRef = useRef<HTMLParagraphElement | null>(null);
  const [descriptionClamped, setDescriptionClamped] = useState(false);
  const [descriptionReaderOpen, setDescriptionReaderOpen] = useState(false);

  const cleanedFolderSynopsis = useMemo(() => {
    if (!synopsis) return null;
    const cleaned = synopsis
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s*\(Source:[^)]+\)\s*$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    return cleaned || null;
  }, [synopsis]);

  const description = useMemo(() => {
    const epRaw = apiEpisodeSynopsis || episode.kitsuSynopsis || null;
    if (epRaw) {
      const cleaned = epRaw
        .replace(/<[^>]*>/g, ' ')
        .replace(/\s*\(Source:[^)]+\)\s*$/i, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (cleaned) return cleaned;
    }
    return animeDescription || cleanedFolderSynopsis;
  }, [apiEpisodeSynopsis, episode.kitsuSynopsis, animeDescription, cleanedFolderSynopsis]);

  // Full-description reader modal (mirrors the anime overview reader) — the
  // banner no longer reflows to fit the whole text.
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

  useEffect(() => {
    setAnimeDescription(null);
    setApiFormat(null);
    setDescriptionReaderOpen(false);
    retryDetailsIfMissingRef.current = null;
    if (!anilistId || !window.electronAPI?.getCatalogDetails) return;
    let cancelled = false;
    let retryTimer: number | null = null;
    let retryCount = 0;
    let inFlight = false;
    let hasDetails = false;

    const scheduleRetry = () => {
      if (cancelled || hasDetails || retryTimer != null || retryCount >= 2) return;
      const delayMs = retryCount === 0 ? 3500 : 9000;
      retryCount += 1;
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        if (!cancelled) fetchDetails();
      }, delayMs);
    };

    const fetchDetails = () => {
      if (cancelled || hasDetails || inFlight) return;
      inFlight = true;
      window.electronAPI.getCatalogDetails(anilistId)
        .then((details) => {
          inFlight = false;
          if (cancelled) return;
          if (!details) {
            scheduleRetry();
            return;
          }
          hasDetails = true;
          if (details.format) setApiFormat(details.format);
          if (!details.description) return;
          const text = details.description
            .replace(/<[^>]*>/g, ' ')
            .replace(/\s*\(Source:[^)]+\)\s*$/i, '')
            .replace(/\s+/g, ' ')
            .trim();
          if (text) setAnimeDescription(text);
        })
        .catch(() => {
          inFlight = false;
          if (!cancelled) scheduleRetry();
        });
    };

    retryDetailsIfMissingRef.current = () => {
      if (cancelled || hasDetails || inFlight) return;
      if (retryTimer != null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
      retryCount = 0;
      fetchDetails();
    };

    fetchDetails();
    const onOnline = () => retryDetailsIfMissingRef.current?.();
    window.addEventListener('online', onOnline);
    return () => {
      cancelled = true;
      retryDetailsIfMissingRef.current = null;
      if (retryTimer != null) window.clearTimeout(retryTimer);
      window.removeEventListener('online', onOnline);
    };
  }, [anilistId]);
  useEffect(() => {
    const el = descriptionRef.current;
    setDescriptionClamped(!!el && el.scrollHeight > el.clientHeight + 1);
  }, [description]);

  const displayTitle = useMemo(() => cleanSeriesTitle(seasonName) || seasonName, [seasonName]);

  const percent = progress.duration > 0
    ? Math.min(100, Math.round((progress.currentTime / progress.duration) * 100))
    : 0;
  const startAt = !progress.completed ? progress.currentTime || 0 : 0;
  const posterSrc = posterCandidates[posterIdx] || null;
  const themeHue = artworkHue ?? fallbackHue;
  // Read dominant theme hue safely on a separate CORS-enabled probe so
  // non-CORS image hosts never block rendering of the visible hero <img>.
  useEffect(() => {
    setArtworkHue(null);
    const source = activeBannerUrl || posterSrc;
    if (!source || typeof Image === 'undefined') return;
    if (hueByUrlCache.has(source)) {
      setArtworkHue(hueByUrlCache.get(source) ?? null);
      return;
    }
    let cancelled = false;
    const probe = new Image();
    probe.crossOrigin = 'anonymous';
    probe.onload = () => {
      if (!cancelled) updateArtworkHue(probe, source);
    };
    probe.onerror = () => {
      hueByUrlCache.set(source, null);
    };
    probe.src = source;
    return () => { cancelled = true; };
  }, [activeBannerUrl, posterSrc]);
  const updateArtworkHue = (image: HTMLImageElement, sourceUrl: string) => {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 24;
      canvas.height = 24;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) return;
      context.drawImage(image, 0, 0, 24, 24);
      const pixels = context.getImageData(0, 0, 24, 24).data;
      const bins = Array.from({ length: 18 }, () => 0);
      for (let i = 0; i < pixels.length; i += 4) {
        const r = pixels[i] / 255, g = pixels[i + 1] / 255, b = pixels[i + 2] / 255;
        const max = Math.max(r, g, b), min = Math.min(r, g, b), delta = max - min;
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
      if (hue != null) setArtworkHue(hue);
    } catch {
      hueByUrlCache.set(sourceUrl, null);
    }
  };
  const remaining = Math.max(0, progress.duration - progress.currentTime);
  const isMovie = apiFormat ? apiFormat.toUpperCase() === 'MOVIE' : Boolean(data.isMovie);
  const kindHints = [apiFormat, episode.fileName, episode.kitsuTitle, episode.episodeTitle, seasonName];
  const badgeLabel = resolveEpisodeBadgeLabel(progress.episodeNumber, isMovie, ...kindHints);
  const resumeTarget = resolveResumeUnitLabel(progress.episodeNumber, isMovie, ...kindHints);
  const parsedEpisodeTitle = cleanEpisodeTitle(episode.fileName).displayTitle;
  const isReleaseText = (value: string | null | undefined) =>
    !value || /[\[\]]/.test(value) || /\b(?:2160p|1080p|720p|web[- ]?rip|web[- ]?dl|bluray|h\.?265|x265|hevc|e[- ]?ac[- ]?3|multi[- ]audio|dual[- ]audio|repack)\b/i.test(value);
  const episodeTitle = [apiEpisodeTitle, episode.kitsuTitle, episode.episodeTitle, parsedEpisodeTitle]
    .find((candidate) => !isReleaseText(candidate) && !/^episode\s*\d*$/i.test(candidate || ''))
    || (isMovie && badgeLabel === 'Movie' ? 'Movie' : `Episode ${progress.episodeNumber || episode.episodeNumber || ''}`.trim());
  const activeLogoState = logoState.id === (anilistId ?? null) ? logoState : null;
  const activeLogoUrl = useMemo(() => {
    if (!activeLogoState || activeLogoState.urls.length === 0) return null;
    const rejected = new Set(activeLogoState.rejectedUrls);
    const failed = new Set(activeLogoState.failedUrls);
    if (
      activeLogoState.loadedUrl &&
      activeLogoState.urls.includes(activeLogoState.loadedUrl) &&
      !rejected.has(activeLogoState.loadedUrl) &&
      !failed.has(activeLogoState.loadedUrl)
    ) {
      return activeLogoState.loadedUrl;
    }
    return activeLogoState.urls.find((url) => !rejected.has(url) && !failed.has(url)) ?? null;
  }, [activeLogoState]);
  const showLogo = Boolean(activeLogoUrl && activeLogoState?.loadedUrl === activeLogoUrl);

  const handleLogoImageLoaded = useCallback((img: HTMLImageElement, targetId: number, url: string) => {
    if (img.naturalHeight > 0 && img.naturalWidth / img.naturalHeight < 1.25) {
      setLogoState((prev) => {
        if (prev.id !== targetId) return prev;
        if (prev.rejectedUrls.includes(url)) return prev;
        return {
          ...prev,
          rejectedUrls: [...prev.rejectedUrls, url],
          loadedUrl: prev.loadedUrl === url ? null : prev.loadedUrl,
        };
      });
      return;
    }
    if (logoImgRetryCountRef.current.id === targetId) {
      logoImgRetryCountRef.current.count = 0;
    }
    setLogoState((prev) => {
      if (prev.id !== targetId) return prev;
      if (prev.loadedUrl === url && !prev.failedUrls.includes(url)) return prev;
      return {
        ...prev,
        failedUrls: prev.failedUrls.filter((item) => item !== url),
        loadedUrl: url,
      };
    });
  }, []);

  useEffect(() => {
    const img = logoImgRef.current;
    if (!img || !activeLogoUrl || !anilistId) return;
    if (img.complete && img.naturalWidth > 0) {
      handleLogoImageLoaded(img, anilistId, activeLogoUrl);
    }
  }, [activeLogoUrl, anilistId, activeLogoState?.retryTick, handleLogoImageLoaded]);

  const retryLogoImageLoad = useCallback((targetId: number) => {
    setLogoState((prev) => {
      if (prev.id !== targetId || prev.loadedUrl || prev.failedUrls.length === 0) return prev;
      return { ...prev, failedUrls: [], retryTick: prev.retryTick + 1 };
    });
  }, []);

  const retryLogoMetadata = useCallback((targetId: number) => {
    if (logoMetaInFlightRef.current || currentAnilistIdRef.current !== targetId) return;
    logoMetaInFlightRef.current = true;
    const tasks: Promise<unknown>[] = [];
    if (window.electronAPI?.getFastHeroBannerSources) {
      tasks.push(
        window.electronAPI
          .getFastHeroBannerSources(targetId)
          .then((artwork) => {
            if (currentAnilistIdRef.current !== targetId || !artwork) return;
            mergeBannerArtwork(targetId, artwork);
            mergeLogoUrls(targetId, [artwork.logoUrl, artwork.fallbackLogoUrl]);
          })
          .catch(() => {})
      );
    }
    if (window.electronAPI?.getRemoteEpisodes) {
      tasks.push(
        window.electronAPI
          .getRemoteEpisodes(targetId)
          .then((result) => {
            if (currentAnilistIdRef.current !== targetId || !result) return;
            mergeBannerArtwork(targetId, result);
            mergeLogoUrls(targetId, [result.logoUrl, result.fallbackLogoUrl]);
          })
          .catch(() => {})
      );
    }
    Promise.all(tasks).finally(() => {
      logoMetaInFlightRef.current = false;
      if (currentAnilistIdRef.current === targetId) {
        setLogoSettledSources((prev) =>
          prev.id === targetId ? { ...prev, retryGen: prev.retryGen + 1 } : prev
        );
      }
    });
  }, [mergeLogoUrls]);

  const allNonRejectedLogoUrls = activeLogoState
    ? activeLogoState.urls.filter((url) => !activeLogoState.rejectedUrls.includes(url))
    : [];
  const hasLoadedLogo = Boolean(activeLogoState?.loadedUrl);
  const allLogosTransientlyFailed =
    !hasLoadedLogo &&
    allNonRejectedLogoUrls.length > 0 &&
    allNonRejectedLogoUrls.every((url) => activeLogoState?.failedUrls.includes(url));
  const logoSourcesSettledEmpty = Boolean(
    anilistId &&
      logoSettledSources.id === anilistId &&
      logoSettledSources.fast &&
      logoSettledSources.remote &&
      allNonRejectedLogoUrls.length === 0
  );

  // Bounded logo retry: recovers from both transient startup CDN errors (all
  // candidates failed) and cold metadata misses (Fribb/ani.zip still warming).
  useEffect(() => {
    if (!anilistId || hasLoadedLogo) {
      retryLogoIfMissingRef.current = null;
      return;
    }
    let cancelled = false;
    let timer: number | null = null;

    retryLogoIfMissingRef.current = () => {
      if (cancelled) return;
      if (timer != null) {
        window.clearTimeout(timer);
        timer = null;
      }
      if (allLogosTransientlyFailed) {
        logoImgRetryCountRef.current = { id: anilistId, count: 0 };
        retryLogoImageLoad(anilistId);
      } else if (logoSourcesSettledEmpty) {
        logoMetaRetryCountRef.current = { id: anilistId, count: 0 };
        retryLogoMetadata(anilistId);
      }
    };

    if (allLogosTransientlyFailed) {
      const count = logoImgRetryCountRef.current.id === anilistId ? logoImgRetryCountRef.current.count : 0;
      if (count < 2) {
        const delayMs = count === 0 ? 3500 : 9000;
        logoImgRetryCountRef.current = { id: anilistId, count: count + 1 };
        timer = window.setTimeout(() => {
          timer = null;
          if (!cancelled) retryLogoImageLoad(anilistId);
        }, delayMs);
      }
    } else if (logoSourcesSettledEmpty) {
      const count = logoMetaRetryCountRef.current.id === anilistId ? logoMetaRetryCountRef.current.count : 0;
      if (count < 2) {
        const delayMs = count === 0 ? 3500 : 9000;
        logoMetaRetryCountRef.current = { id: anilistId, count: count + 1 };
        timer = window.setTimeout(() => {
          timer = null;
          if (!cancelled) retryLogoMetadata(anilistId);
        }, delayMs);
      }
    }

    return () => {
      cancelled = true;
      if (timer != null) window.clearTimeout(timer);
    };
  }, [
    anilistId,
    allLogosTransientlyFailed,
    logoSourcesSettledEmpty,
    logoSettledSources.retryGen,
    hasLoadedLogo,
    retryLogoImageLoad,
    retryLogoMetadata,
  ]);

  useEffect(() => {
    const onOnline = () => retryLogoIfMissingRef.current?.();
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, []);

  const prevActiveRef = useRef(isActive);
  useEffect(() => {
    const becameActive = isActive && !prevActiveRef.current;
    prevActiveRef.current = isActive;
    if (!becameActive) return;
    retryDetailsIfMissingRef.current?.();
    retryLogoIfMissingRef.current?.();
  }, [isActive]);
  // Size the hero so it fills the top fold alongside Recently Watched while
  // keeping the Weekly Radar schedule comfortably below the initial scroll fold.
  // Compact laptops (max-height: 920px) override --home-hero-min-h via CSS.
  const heroMinHeight = 'var(--home-hero-min-h, clamp(540px, calc(100vh - 295px), 1200px))';

  return (
    <>
    <motion.div
      data-backdrop-hero
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, ease: 'easeOut' }}
      style={{
        '--anime-hue': themeHue,
        minHeight: heroMinHeight,
        background: `radial-gradient(ellipse at 78% 24%, hsla(${themeHue}, 80%, 48%, .2), transparent 56%), #07060A`,
      } as React.CSSProperties}
      className="home-hero-shell group relative w-full overflow-hidden"
    >
      {/* Full-bleed banner art dissolved smoothly into --bg-void at the bottom. */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden">
        {posterSrc && !(bannerLoaded && activeBannerUrl) && (
          <FadeImage
            src={posterSrc}
            alt=""
            aria-hidden
            loading="lazy"
            decoding="async"
            onError={() => setPosterIdx((i) => i + 1)}
            loadedClassName="opacity-25"
            fadeClassName="transition-opacity duration-500 ease-out motion-reduce:transition-none"
            className="home-hero-art pointer-events-none absolute inset-0 h-full w-full scale-115 object-cover object-[center_14%] blur-2xl saturate-[1.2] select-none transform-gpu"
          />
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
            fadeClassName="transition-[opacity,transform] duration-500 ease-out motion-reduce:transition-none"
            onImageReady={() => setBannerLoaded(true)}
            onError={() => {
              invalidateResolvedHeroBanner(anilistId, activeBannerUrl);
              setBannerFailed(true);
            }}
            className="home-hero-art pointer-events-none absolute inset-0 h-full w-full origin-[center_20%] object-cover object-[center_14%] saturate-[1.18] group-hover:scale-[1.02] select-none"
          />
        )}
      </div>
      <div className="home-hero-grad-x pointer-events-none absolute inset-0 bg-[linear-gradient(90deg,rgba(7,6,10,0.88)_0%,rgba(7,6,10,0.46)_34%,rgba(7,6,10,0.04)_68%)]" />
      <div className="home-hero-grad-y pointer-events-none absolute inset-0 bg-[linear-gradient(180deg,rgba(7,6,10,0.46)_0%,rgba(7,6,10,0.0)_22%,rgba(7,6,10,0.18)_54%,rgba(7,6,10,0.78)_80%,rgba(7,6,10,0.96)_92%,#07060A_100%)]" />
      <div className="pointer-events-none absolute inset-0" style={{ background: 'radial-gradient(ellipse 56% 78% at 10% 92%, rgba(7,6,10,0.82) 0%, rgba(7,6,10,0.38) 55%, transparent 100%)' }} />
      <div className="pointer-events-none absolute inset-0" style={{ background: `radial-gradient(ellipse at 80% 18%, hsla(${themeHue}, 90%, 58%, .2), transparent 58%)` }} />

      <div
        style={{ minHeight: heroMinHeight }}
        className="home-hero-inner relative z-10 flex w-full flex-col justify-end px-6 pb-7 pt-28 md:pb-9 md:pt-32 2xl:px-8 2xl:pb-10"
      >
        <div className="home-hero-content flex max-w-3xl flex-col">
        {activeLogoUrl && anilistId != null && (
          <img
            ref={logoImgRef}
            key={`${activeLogoUrl}#${activeLogoState?.retryTick ?? 0}`}
            src={activeLogoUrl}
            alt={displayTitle}
            title={displayTitle}
            decoding="async"
            onLoad={(event) => handleLogoImageLoaded(event.currentTarget, anilistId, activeLogoUrl)}
            onError={() => {
              const failedTarget = activeLogoUrl;
              setLogoState((prev) => {
                if (prev.id !== anilistId) return prev;
                return {
                  ...prev,
                  failedUrls: prev.failedUrls.includes(failedTarget)
                    ? prev.failedUrls
                    : [...prev.failedUrls, failedTarget],
                  loadedUrl: prev.loadedUrl === failedTarget ? null : prev.loadedUrl,
                };
              });
            }}
            className={
              showLogo
                ? 'home-hero-logo mb-1.5 max-h-24 w-auto max-w-[min(100%,420px)] self-start object-contain object-left drop-shadow-[0_10px_28px_rgba(0,0,0,0.85)] transition-opacity duration-300 select-none md:max-h-32 md:max-w-[520px] 2xl:max-h-36 2xl:max-w-[580px]'
                : 'pointer-events-none absolute h-0 w-0 overflow-hidden opacity-0'
            }
          />
        )}
        <h2
          className={
            showLogo
              ? 'sr-only'
              : "home-hero-title max-w-3xl font-['Space_Grotesk','Inter',sans-serif] text-4xl font-black leading-[1.03] tracking-tight text-white drop-shadow-lg md:text-6xl 2xl:text-7xl"
          }
          title={displayTitle}
        >
          {displayTitle}
        </h2>
        <p className="home-hero-ep-title mt-2 font-['Space_Grotesk','Inter',sans-serif] text-lg font-bold tracking-[-0.01em] text-zinc-100 [text-shadow:0_2px_12px_rgba(0,0,0,0.9)] md:text-xl 2xl:text-[22px]">
          {episodeTitle}
        </p>
        {description && (
          <>
            <p
              ref={descriptionRef}
              onClick={() => { if (descriptionClamped) setDescriptionReaderOpen(true) }}
              title={descriptionClamped ? 'Show full description' : undefined}
              className={`home-hero-desc kaiko-reveal mt-2 max-w-xl text-[13.5px] leading-relaxed text-zinc-300/90 [text-shadow:0_2px_10px_rgba(0,0,0,0.95)] transition-colors md:text-sm 2xl:max-w-2xl 2xl:text-[15px] line-clamp-2 ${
                descriptionClamped ? 'cursor-pointer hover:text-white' : ''
              }`}
            >
              {description}
            </p>
            {descriptionClamped && (
              <button
                type="button"
                onClick={() => setDescriptionReaderOpen(true)}
                className="home-hero-show-more mt-1 inline-flex items-center gap-1 self-start font-['Space_Grotesk','Inter',sans-serif] text-xs font-semibold text-rose-300/90 [text-shadow:0_1px_6px_rgba(0,0,0,0.95)] transition-colors hover:text-rose-200"
              >
                Read full synopsis <span aria-hidden="true">↗</span>
              </button>
            )}
          </>
        )}

        {progress.duration > 0 && (
          <div className={`home-hero-progress max-w-md 2xl:max-w-lg ${description ? 'mt-4' : 'mt-5'}`}>
            <div className="home-hero-progress-meta mb-1.5 flex items-center justify-between font-['Space_Grotesk','Inter',sans-serif] text-xs font-medium text-zinc-300/90 tabular-nums [text-shadow:0_1px_8px_rgba(0,0,0,0.95)]">
              <span className="inline-flex items-center gap-1.5">
                <Clock3 className="h-3.5 w-3.5 text-zinc-400" />
                {progress.currentTime > 0
                  ? `${formatTime(progress.currentTime)} / ${formatTime(progress.duration)}`
                  : formatTime(progress.duration)}
              </span>
              <span className="text-zinc-400">
                {progress.currentTime > 0
                  ? `${percent > 0 ? `${percent}% · ` : ''}${Math.max(1, Math.round(remaining / 60))} min left`
                  : 'Ready to start'}
              </span>
            </div>
            <div className="home-hero-progress-track h-1 overflow-hidden rounded-full bg-white/[0.14] backdrop-blur-sm">
              <div
                className="h-full rounded-full transition-all duration-300"
                style={{
                  width: `${progress.currentTime > 0 ? Math.max(2, percent) : 0}%`,
                  background: `linear-gradient(90deg, hsl(${themeHue} 78% 48%), #FF4D8D)`,
                  boxShadow: '0 0 12px rgba(255, 50, 120, 0.45)',
                }}
              />
            </div>
          </div>
        )}

        <div className="home-hero-actions mt-5 flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => onPlay(episode, startAt)}
            className="home-hero-btn-primary btn-hue inline-flex items-center gap-2.5 rounded-xl px-6 py-3.5 font-['Space_Grotesk','Inter',sans-serif] text-sm font-bold tracking-[0.01em] text-white transition hover:-translate-y-0.5 active:translate-y-0"
            title={`${startAt > 0 ? 'Resume' : 'Play'} ${resumeTarget}`}
          >
            <Play className="h-4 w-4 fill-current" />
            <span>{startAt > 0 ? `Resume ${resumeTarget}` : `Play ${resumeTarget}`}</span>
          </button>
          {onOpenDetails && (
            <button
              type="button"
              onClick={onOpenDetails}
              className="group/btn home-hero-btn-secondary inline-flex items-center gap-2 rounded-xl border border-white/[0.12] bg-[#0e0915]/70 px-5 py-3.5 font-['Space_Grotesk','Inter',sans-serif] text-sm font-semibold text-zinc-100 shadow-[0_4px_18px_rgba(0,0,0,0.3)] backdrop-blur-md transition hover:border-white/25 hover:bg-[#171024]/85 hover:text-white"
            >
              <span>Anime overview</span>
              <ArrowRight className="h-4 w-4 text-zinc-300 transition-transform duration-150 group-hover/btn:translate-x-0.5 group-hover/btn:text-white" />
            </button>
          )}
        </div>
        </div>
      </div>
    </motion.div>

    {/* Full-description reader — separate window like the anime overview,
        so the banner never reflows to fit long text. */}
    {descriptionReaderOpen && description && (
      <div
        className="fixed inset-0 z-[80] flex items-center justify-center modal-dimmer p-4 animate-in fade-in duration-150"
        onClick={() => setDescriptionReaderOpen(false)}
      >
        <section
          role="dialog"
          aria-modal="true"
          data-modal="true"
          aria-labelledby="upnext-description-title"
          className="modal-glass flex max-h-[min(78vh,760px)] w-full max-w-2xl flex-col overflow-hidden rounded-2xl animate-in zoom-in-95 duration-150"
          onClick={(event) => event.stopPropagation()}
        >
          <header className="flex items-start justify-between gap-4 border-b border-white/[0.07] px-5 py-4 sm:px-6">
            <div className="min-w-0">
              <p className="text-[10px] font-bold uppercase tracking-[0.2em] text-rose-300">Synopsis</p>
              <h2 id="upnext-description-title" className="mt-1 line-clamp-2 text-base font-bold text-white sm:text-lg">{displayTitle}</h2>
              <p className="mt-0.5 truncate text-[11px] text-zinc-500">{episodeTitle}</p>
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
            {description}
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

export const UpNextWidget = React.memo(UpNextWidgetImpl);
