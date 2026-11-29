import { useEffect, useMemo, useState } from 'react'
import { AGE_RATING_CODES } from '../utils/ageRating'

type Index = Record<string, number>

let sharedBundledIndex: Index | null = null
let sharedUpdatedIndex: Index | null = null
let bundledLoad: Promise<void> | null = null
let sharedLoad: Promise<void> | null = null
let unsubscribeFromUpdates: (() => void) | null = null
const indexSubscribers = new Set<(index: Index) => void>()

function activeIndex(): Index | null {
  return sharedUpdatedIndex || sharedBundledIndex
}

function notify(): void {
  const index = activeIndex()
  if (!index) return
  for (const subscriber of indexSubscribers) subscriber(index)
}

function publishUpdatedIndex(index: Index): void {
  if (!index || Object.keys(index).length === 0) return
  sharedUpdatedIndex = index
  notify()
}

function ensureAgeRatingIndexLoaded(): void {
  // The bundled snapshot (~230 kB JSON) lives in its own chunk and is parsed
  // off the initial critical path.
  if (!sharedBundledIndex && !bundledLoad) {
    bundledLoad = import('../data/age-ratings.json')
      .then((mod: any) => {
        sharedBundledIndex = (mod?.default ?? mod) as Index
        notify()
      })
      .catch(() => {})
      .finally(() => { bundledLoad = null })
  }

  const api = window.electronAPI
  if (!api?.getUpdatedAgeRatings || !api?.onAgeRatingsUpdated) return
  if (!unsubscribeFromUpdates) {
    unsubscribeFromUpdates = api.onAgeRatingsUpdated(publishUpdatedIndex)
  }
  if (sharedUpdatedIndex || sharedLoad) return
  sharedLoad = api.getUpdatedAgeRatings()
    .then(publishUpdatedIndex)
    .catch(() => {})
    .finally(() => { sharedLoad = null })
}

/** Lazily loads the bundled offline index, then adopts the refreshed local copy if available. */
export function useAgeRatings(items: ReadonlyArray<{ idMal?: number | null }>) {
  const [index, setIndex] = useState<Index | null>(() => activeIndex())

  useEffect(() => {
    const subscriber = (next: Index) => setIndex(next)
    indexSubscribers.add(subscriber)
    const current = activeIndex()
    if (current) setIndex(current)
    ensureAgeRatingIndexLoaded()
    return () => { indexSubscribers.delete(subscriber) }
  }, [])

  const ratings = useMemo(() => {
    const result: Record<number, string | null> = {}
    if (!index) return result
    for (const item of items) {
      const id = item.idMal
      if (id == null || id <= 0 || Object.prototype.hasOwnProperty.call(result, id)) continue
      const code = index[String(id)]
      result[id] = code == null ? null : AGE_RATING_CODES[code] ?? null
    }
    return result
  }, [items, index])

  return { ratings, loadingIds: [] as number[] }
}
