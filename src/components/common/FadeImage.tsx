import React, { useLayoutEffect, useRef, useState } from 'react';

const MAX_LOADED_IMAGE_CACHE = 1500;
const loadedImageUrls = new Set<string>();

function rememberLoadedImageUrl(url: string): void {
  if (!url || loadedImageUrls.has(url)) return;
  if (loadedImageUrls.size >= MAX_LOADED_IMAGE_CACHE) {
    const oldest = loadedImageUrls.values().next().value;
    if (oldest !== undefined) loadedImageUrls.delete(oldest);
  }
  loadedImageUrls.add(url);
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
