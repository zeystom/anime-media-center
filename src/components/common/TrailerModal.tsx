import React, { useEffect, useState } from 'react'
import { ExternalLink, Film, LoaderCircle, Search, X } from 'lucide-react'
import type { CatalogTrailer } from '../../types'

export interface TrailerModalTarget {
  title: string
  anilistId?: number | null
  idMal?: number | null
  trailer?: CatalogTrailer | null
}

interface TrailerModalProps {
  target: TrailerModalTarget
  onClose: () => void
}

function externalTrailerUrl(trailer: CatalogTrailer): string {
  if (trailer.site === 'dailymotion') {
    return `https://www.dailymotion.com/video/${encodeURIComponent(trailer.id)}`
  }
  return `https://www.youtube.com/watch?v=${encodeURIComponent(trailer.id)}`
}

export const TrailerModal: React.FC<TrailerModalProps> = ({ target, onClose }) => {
  const [loading, setLoading] = useState<boolean>(!target.trailer)
  const [resolved, setResolved] = useState<CatalogTrailer | null>(target.trailer ?? null)
  const [embedUrl, setEmbedUrl] = useState<string>('')
  const [embedError, setEmbedError] = useState<boolean>(false)

  // Modal Escape contract: capture phase + stopPropagation + stopImmediatePropagation
  // so underlying AnimeDetailView or Settings never also close on one Escape press.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        e.stopImmediatePropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  useEffect(() => {
    let cancelled = false
    setEmbedUrl('')
    setEmbedError(false)

    const resolve = async () => {
      const api = window.electronAPI
      let activeTrailer: CatalogTrailer | null = target.trailer ?? null
      if (!activeTrailer && api?.getAnimeTrailer) {
        setLoading(true)
        try {
          activeTrailer = await api.getAnimeTrailer({
            anilistId: target.anilistId ?? null,
            idMal: target.idMal ?? null,
            title: target.title,
          })
        } catch {
          activeTrailer = null
        }
      }
      if (cancelled) return
      setResolved(activeTrailer)
      setLoading(false)

      if (activeTrailer && api?.getTrailerEmbedUrl) {
        try {
          const url = await api.getTrailerEmbedUrl({ id: activeTrailer.id, site: activeTrailer.site })
          if (!cancelled && url) {
            setEmbedUrl(url)
            return
          }
        } catch {}
      }
      if (!cancelled && activeTrailer) {
        setEmbedError(true)
      }
    }

    void resolve()
    return () => {
      cancelled = true
    }
  }, [target])

  const youtubeSearchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(`${target.title} Official Anime Trailer PV`)}`

  const openExternal = (url: string) => {
    if (window.electronAPI?.openExternalUrl) {
      void window.electronAPI.openExternalUrl(url)
    } else {
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  }

  return (
    <div
      className="fixed inset-0 z-[90] flex items-center justify-center modal-dimmer p-4 animate-in fade-in duration-150"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        data-modal="true"
        aria-labelledby="trailer-modal-title"
        className="modal-glass flex w-full max-w-4xl flex-col overflow-hidden rounded-2xl text-zinc-100 shadow-2xl animate-in zoom-in-95 duration-150"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 border-b border-white/[0.08] px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-rose-500/30 bg-rose-500/15 text-rose-300">
              <Film className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h2 id="trailer-modal-title" className="truncate text-sm font-bold text-white" title={target.title}>
                {target.title}
              </h2>
              <p className="text-[11px] text-zinc-400">
                Official Trailer {resolved ? `· ${resolved.site === 'dailymotion' ? 'Dailymotion' : 'YouTube'}` : ''}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {resolved && (
              <button
                type="button"
                onClick={() => openExternal(externalTrailerUrl(resolved))}
                className="btn-glass flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold text-zinc-200 transition hover:text-white"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                <span>Open on {resolved.site === 'dailymotion' ? 'Dailymotion' : 'YouTube'}</span>
              </button>
            )}
            <button
              type="button"
              autoFocus
              onClick={onClose}
              aria-label="Close trailer"
              title="Close (Esc)"
              className="flex h-8 w-8 items-center justify-center rounded-full border border-white/10 bg-white/5 text-zinc-300 transition-colors hover:bg-white/10 hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="relative aspect-video w-full bg-black">
          {loading ? (
            <div className="flex h-full w-full flex-col items-center justify-center gap-2.5 text-zinc-400">
              <LoaderCircle className="h-7 w-7 animate-spin text-rose-400" />
              <p className="text-xs font-medium">Finding official trailer…</p>
            </div>
          ) : resolved && embedUrl && !embedError ? (
            <iframe
              src={embedUrl}
              title={`${target.title} Trailer`}
              className="h-full w-full border-0"
              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
              allowFullScreen
            />
          ) : (
            <div className="flex h-full w-full flex-col items-center justify-center gap-3 px-6 text-center">
              <Film className="h-10 w-10 text-zinc-700" />
              <div>
                <p className="text-sm font-semibold text-zinc-200">
                  {resolved ? 'Could not load embedded player' : 'No official trailer linked for this title yet'}
                </p>
                <p className="mt-1 text-xs text-zinc-500">
                  {resolved
                    ? 'You can watch the trailer directly in your browser.'
                    : 'Try searching YouTube directly for the official promotional video.'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => openExternal(resolved ? externalTrailerUrl(resolved) : youtubeSearchUrl)}
                className="btn-primary inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-xs font-bold text-white"
              >
                {resolved ? <ExternalLink className="h-3.5 w-3.5" /> : <Search className="h-3.5 w-3.5" />}
                <span>{resolved ? 'Watch on YouTube' : 'Search Trailer on YouTube'}</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
