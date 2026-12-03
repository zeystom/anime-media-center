import { useSyncExternalStore } from 'react';

/**
 * Developer mode — a session-only capability flag & runtime QA override store.
 *
 * Granted by tapping the version label in the settings footer 5 times, revoked
 * on every app restart (or explicitly from the Developer tab): nothing is
 * persisted to disk or localStorage, so a regular user can never stumble into
 * developer-only UI or overrides.
 */
export interface DevOverrides {
  forceTrendingHero: boolean;
  simulateEmptyHome: boolean;
  showPerfOverlay: boolean;
  fastHeroIdle: boolean;
  previewDownloadAnimation: boolean;
}

const DEFAULT_OVERRIDES: DevOverrides = Object.freeze({
  forceTrendingHero: false,
  simulateEmptyHome: false,
  showPerfOverlay: false,
  fastHeroIdle: false,
  previewDownloadAnimation: false,
});

let developerMode = false;
let currentOverrides: DevOverrides = DEFAULT_OVERRIDES;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(onStoreChange: () => void): () => void {
  listeners.add(onStoreChange);
  return () => listeners.delete(onStoreChange);
}

export function isDeveloperMode(): boolean {
  return developerMode;
}

export function enableDeveloperMode(): boolean {
  if (developerMode) return false;
  developerMode = true;
  notify();
  return true;
}

export function disableDeveloperMode(): void {
  if (!developerMode && currentOverrides === DEFAULT_OVERRIDES) return;
  developerMode = false;
  currentOverrides = DEFAULT_OVERRIDES;
  notify();
}

export function getDeveloperOverrides(): DevOverrides {
  return currentOverrides;
}

export function setDeveloperOverride<K extends keyof DevOverrides>(key: K, value: DevOverrides[K]): void {
  if (currentOverrides[key] === value) return;
  currentOverrides = Object.freeze({
    ...currentOverrides,
    [key]: value,
  });
  notify();
}

export function resetDeveloperOverrides(): void {
  if (currentOverrides === DEFAULT_OVERRIDES) return;
  currentOverrides = DEFAULT_OVERRIDES;
  notify();
}

/** React hook: re-renders consumers when developer mode flips on or off. */
export function useDeveloperMode(): boolean {
  return useSyncExternalStore(subscribe, isDeveloperMode);
}

/** React hook: returns a referentially stable snapshot of session-only dev QA overrides. */
export function useDeveloperOverrides(): DevOverrides {
  return useSyncExternalStore(subscribe, getDeveloperOverrides);
}
