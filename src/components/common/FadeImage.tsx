import React, { useLayoutEffect, useRef, useState } from 'react';

const MAX_LOADED_IMAGE_CACHE = 1500;
const MAX_RETAINED_PRELOADS = 32;
const loadedImageUrls = new Set<string>();
const retainedPreloadImages = new Map<string, HTMLImageElement>();
const preloadInFlight = new Map<string, Promise<HTMLImageElement | null>>();

function rememberLoadedImageUrl(url: string): void {
  if (!url || loadedImageUrls.has(url)) return;
  if (loadedImageUrls.size >= MAX_LOADED_IMAGE_CACHE) {
    const oldest = loadedImageUrls.values().next().value;
    if (oldest !== undefined) loadedImageUrls.delete(oldest);
  }
  loadedImageUrls.add(url);
}

function retainDecodedImage(url: string, img: HTMLImageElement): void {
  if (!url) return;
  if (retainedPreloadImages.has(url)) {
    retainedPreloadImages.delete(url);
  } else if (retainedPreloadImages.size >= MAX_RETAINED_PRELOADS) {
    const oldestKey = retainedPreloadImages.keys().next().value;
    if (oldestKey !== undefined) retainedPreloadImages.delete(oldestKey);
  }
  retainedPreloadImages.set(url, img);
}

/** Returns true if `url` has already been fetched and decoded in this session. */
export function isFadeImageLoaded(url?: string | null): boolean {
  return Boolean(url && loadedImageUrls.has(url));
}

/**
 * Eagerly downloads, decodes, and retains an image so subsequent `<FadeImage>`
 * mounts render it synchronously on frame 1 with zero network or decode delay.
 */
export function preloadFadeImage(rawUrl?: string | null): Promise<HTMLImageElement | null> {
  const url = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!url || typeof Image === 'undefined') return Promise.resolve(null);
  const retained = retainedPreloadImages.get(url);
  if (retained && retained.complete && retained.naturalWidth > 0) {
    rememberLoadedImageUrl(url);
    return Promise.resolve(retained);
  }
  const existing = preloadInFlight.get(url);
  if (existing) return existing;

  const promise = new Promise<HTMLImageElement | null>((resolve) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        rememberLoadedImageUrl(url);
        retainDecodedImage(url, img);
        if (typeof img.decode === 'function') {
          img.decode().catch(() => {}).finally(() => resolve(img));
        } else {
          resolve(img);
        }
      } else {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  }).finally(() => {
    preloadInFlight.delete(url);
  });

  preloadInFlight.set(url, promise);
  return promise;
}

export interface FadeImageProps extends React.ImgHTMLAttributes<HTMLImageElement> {
  loadedClassName?: string;
  loadingClassName?: string;
  fadeClassName?: string;
  onImageReady?: () => void;
}

/**
 * Drop-in `<img>` wrapper that fades in smoothly when loaded over the network,
 * while rendering already-decoded session images immediately with zero flicker.
 */
export const FadeImage = React.forwardRef<HTMLImageElement, FadeImageProps>(
  (
    {
      src,
      className = '',
      loadedClassName = 'opacity-100',
      loadingClassName = 'opacity-0',
      fadeClassName = 'transition-[opacity,transform] duration-300 ease-out motion-reduce:transition-none',
      decoding = 'async',
      onLoad,
      onError,
      onImageReady,
      ...rest
    },
    forwardedRef,
  ) => {
    const internalRef = useRef<HTMLImageElement | null>(null);
    const onImageReadyRef = useRef(onImageReady);
    onImageReadyRef.current = onImageReady;

    const [loadedSrc, setLoadedSrc] = useState<string | null>(() =>
      src && loadedImageUrls.has(src) ? src : null,
    );

    const setMergedRef = (node: HTMLImageElement | null) => {
      internalRef.current = node;
      if (typeof forwardedRef === 'function') {
        forwardedRef(node);
      } else if (forwardedRef) {
        forwardedRef.current = node;
      }
    };

    useLayoutEffect(() => {
      if (!src) {
        setLoadedSrc(null);
        return;
      }
      if (loadedImageUrls.has(src)) {
        setLoadedSrc((prev) => (prev === src ? prev : src));
        onImageReadyRef.current?.();
        return;
      }
      const img = internalRef.current;
      if (img && img.complete && img.naturalWidth > 0) {
        rememberLoadedImageUrl(src);
        setLoadedSrc(src);
        onImageReadyRef.current?.();
        return;
      }
      setLoadedSrc((prev) => (prev === src ? src : null));
    }, [src]);

    const isLoaded = Boolean(src && (loadedSrc === src || loadedImageUrls.has(src)));
    const combinedClassName = [
      className,
      fadeClassName,
      isLoaded ? loadedClassName : loadingClassName,
    ]
      .filter(Boolean)
      .join(' ');

    return (
      <img
        {...rest}
        ref={setMergedRef}
        src={src}
        decoding={decoding}
        onLoad={(event) => {
          if (src) {
            rememberLoadedImageUrl(src);
            setLoadedSrc(src);
          }
          onImageReadyRef.current?.();
          onLoad?.(event);
        }}
        onError={(event) => {
          if (src) loadedImageUrls.delete(src);
          onError?.(event);
        }}
        className={combinedClassName}
      />
    );
  },
);

FadeImage.displayName = 'FadeImage';
