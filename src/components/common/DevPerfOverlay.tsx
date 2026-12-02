import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { setDeveloperOverride } from '../../utils/devMode';

interface PerfSnapshot {
  fps: number;
  frameMs: number;
  width: number;
  height: number;
  dpr: number;
  heapMb: number | null;
}

function readHeapMb(): number | null {
  const perf = performance as Performance & {
    memory?: { usedJSHeapSize?: number };
  };
  const used = perf.memory?.usedJSHeapSize;
  return typeof used === 'number' && used > 0 ? Math.round(used / (1024 * 1024)) : null;
}

/**
 * Floating real-time FPS, frame budget, viewport & compact-breakpoint HUD
 * toggled from Settings -> Developer.
 */
export const DevPerfOverlay: React.FC = () => {
  const [stats, setStats] = useState<PerfSnapshot>(() => ({
    fps: 60,
    frameMs: 16.7,
    width: typeof window !== 'undefined' ? window.innerWidth : 0,
    height: typeof window !== 'undefined' ? window.innerHeight : 0,
    dpr: typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
    heapMb: typeof performance !== 'undefined' ? readHeapMb() : null,
  }));

  useEffect(() => {
    let frames = 0;
    let windowStart = performance.now();
    let rafId = 0;

    const tick = (now: number) => {
      frames += 1;
      const elapsed = now - windowStart;
      if (elapsed >= 500) {
        const fps = Math.round((frames * 1000) / elapsed);
        const frameMs = Number((elapsed / frames).toFixed(1));
        setStats({
          fps,
          frameMs,
          width: window.innerWidth,
          height: window.innerHeight,
          dpr: Number((window.devicePixelRatio || 1).toFixed(2)),
          heapMb: readHeapMb(),
        });
        frames = 0;
        windowStart = now;
      }
      rafId = window.requestAnimationFrame(tick);
    };

    const onResize = () => {
      setStats((prev) => ({
        ...prev,
        width: window.innerWidth,
        height: window.innerHeight,
        dpr: Number((window.devicePixelRatio || 1).toFixed(2)),
      }));
    };

    rafId = window.requestAnimationFrame(tick);
    window.addEventListener('resize', onResize);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', onResize);
    };
  }, []);

  if (typeof document === 'undefined') return null;

  const fpsColor =
    stats.fps >= 55 ? 'text-emerald-400' : stats.fps >= 35 ? 'text-amber-400' : 'text-rose-400';
  const isCompactHero = stats.height <= 920;

  return createPortal(
    <div
      className="pointer-events-none fixed bottom-3 right-3 z-[9500] flex items-center gap-2.5 rounded-xl border border-white/15 bg-[#09070e]/90 px-3 py-1.5 font-mono text-[11px] text-zinc-200 shadow-2xl shadow-black/80 backdrop-blur-xl select-none"
      aria-label="Developer performance overlay"
    >
      <span className="flex items-center gap-1.5">
        <span className={`font-bold tabular-nums ${fpsColor}`}>{stats.fps} FPS</span>
        <span className="text-zinc-500">({stats.frameMs}ms)</span>
      </span>
      <span className="h-3 w-px bg-white/15" />
      <span className="tabular-nums text-zinc-300">
        {stats.width}×{stats.height} @{stats.dpr}x
      </span>
      <span
        className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
          isCompactHero
            ? 'bg-amber-500/15 text-amber-300'
            : 'bg-sky-500/15 text-sky-300'
        }`}
      >
        {isCompactHero ? '≤920h compact' : 'desktop'}
      </span>
      {stats.heapMb != null && (
        <>
          <span className="h-3 w-px bg-white/15" />
          <span className="tabular-nums text-zinc-400">{stats.heapMb} MB</span>
        </>
      )}
      <button
        type="button"
        onClick={() => setDeveloperOverride('showPerfOverlay', false)}
        title="Hide FPS & Viewport HUD"
        aria-label="Hide FPS & Viewport HUD"
        className="pointer-events-auto -mr-1 rounded p-0.5 text-zinc-500 transition hover:bg-white/10 hover:text-white"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>,
    document.body,
  );
};
