import React, { useEffect, useRef } from 'react';

interface StartupRevealProps {
  ready: boolean;
}

const MIN_SPLASH_MS = 2100;

/**
 * Renderless controller that triggers the continuous #kaiko-preboot splash exit
 * once React and the live Home UI are hydrated underneath.
 */
export const StartupReveal: React.FC<StartupRevealProps> = ({ ready }) => {
  const bootAtRef = useRef<number>(
    typeof window !== 'undefined' && typeof window.__kaikoSplashBootAt === 'number'
      ? window.__kaikoSplashBootAt
      : Date.now()
  );
  const readyRef = useRef(ready);
  readyRef.current = ready;
  const minTimeMetRef = useRef(false);
  const triggeredRef = useRef(false);
  const exitScheduledRef = useRef(false);
  const cancelPendingExitRef = useRef<() => void>(() => {});

  const scheduleExit = () => {
    if (triggeredRef.current || exitScheduledRef.current) return;
    exitScheduledRef.current = true;
    let raf1 = 0;
    let raf2 = 0;
    let settleTimer = 0;
    raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => {
        settleTimer = window.setTimeout(() => {
          if (triggeredRef.current) return;
          triggeredRef.current = true;
          window.__kaikoExitSplash?.();
        }, 120);
      });
    });
    cancelPendingExitRef.current = () => {
      window.cancelAnimationFrame(raf1);
      window.cancelAnimationFrame(raf2);
      window.clearTimeout(settleTimer);
      if (!triggeredRef.current) {
        exitScheduledRef.current = false;
      }
    };
  };

  useEffect(() => {
    const remainingMinMs = Math.max(0, MIN_SPLASH_MS - (Date.now() - bootAtRef.current));
    const minTimer = window.setTimeout(() => {
      minTimeMetRef.current = true;
      if (readyRef.current) {
        scheduleExit();
      }
    }, remainingMinMs);

    const maxTimer = window.setTimeout(() => {
      scheduleExit();
    }, remainingMinMs + 1200);

    return () => {
      window.clearTimeout(minTimer);
      window.clearTimeout(maxTimer);
      cancelPendingExitRef.current();
    };
  }, []);

  useEffect(() => {
    if (ready && minTimeMetRef.current) {
      scheduleExit();
    }
  }, [ready]);

  return null;
};
