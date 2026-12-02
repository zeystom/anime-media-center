import React from 'react'
import { ArrowDownToLine, Check, HardDrive } from 'lucide-react'
import type { LocalBadgeState } from '../../hooks/useLocalStatus'
import { resolveMediaBadge } from '../../utils/mediaBadges'

export interface StatusBadgesProps {
  state: LocalBadgeState
  size?: 'sm' | 'md'
  className?: string
}

const PILL_BASE = 'inline-flex items-center justify-center gap-1 rounded-full font-bold uppercase leading-none tracking-[0.02em] glass-pill [&_svg]:shrink-0'
const LEGACY_MEDIA_BADGES = new Set(['Sub', 'Dub Sub', 'Ext Sub', 'AI Sub', 'Dub'])

/**
 * Row of micro-pills summarizing local + user-list state for one title:
 * downloading progress, on-PC episode counts, watched marker, consolidated
 * audio/subtitle pill (`DUB`, `SUB`, `DUB + SUB`, `CC`, `DUB + CC`, `AI SUB`, `DUB + AI SUB`),
 * and Movie tag. Only meaningful pills render; an empty state renders nothing.
 */
export const StatusBadges: React.FC<StatusBadgesProps> = ({ state, size = 'md', className = '' }) => {
  if (!state) return null

  const isSm = size === 'sm'
  const pillSize = isSm
    ? 'h-[18px] text-[9px] px-1.5 has-[>svg:first-child]:pl-1'
    : 'h-5 text-[10px] px-2 has-[>svg:first-child]:pl-1.5'
  const iconCls = isSm ? 'w-2 h-2' : 'w-2.5 h-2.5'

  const pills: React.ReactNode[] = []

  if (state.isDownloading) {
    pills.push(
      <span
        key="downloading"
        title="Downloading to this PC"
        className={`${PILL_BASE} ${pillSize} animate-pulse text-rose-300`}
      >
        <ArrowDownToLine className={iconCls} />
        <span>{Math.round(state.downloadProgress ?? 0)}%</span>
      </span>
    )
  }

  if (state.isOnPc) {
    const isComplete =
      state.downloadedEpisodes > 0 && state.downloadedEpisodes >= state.totalEpisodes && state.totalEpisodes > 0
    pills.push(
      <span
        key="on-pc"
        title={isComplete ? 'Fully downloaded on this PC' : 'On this PC'}
        className={`${PILL_BASE} ${pillSize} ${isComplete ? 'text-emerald-300' : 'text-zinc-300'}`}
      >
        <HardDrive className={iconCls} />
        <span>
          {state.downloadedEpisodes}/{state.totalEpisodes}
        </span>
      </span>
    )
  }

  if (state.isWatched) {
    pills.push(
      <span key="watched" title="Watched" className={`${PILL_BASE} ${pillSize} text-emerald-300`}>
        <Check className={iconCls} />
        <span>Watched</span>
      </span>
    )
  }

  const mediaBadge = state.mediaBadge ?? (state.hasDubAudio ? resolveMediaBadge({ hasDubAudio: true }) : null)
  if (mediaBadge) {
    pills.push(
      <span
        key="media-tracks"
        title={mediaBadge.tooltip}
        className={`${PILL_BASE} ${pillSize} ${mediaBadge.pillClass}`}
      >
        <span>{mediaBadge.shortLabel}</span>
      </span>
    )
  }

  for (const badge of Array.from(new Set(state.releaseBadges || []))) {
    if (!badge || LEGACY_MEDIA_BADGES.has(badge)) continue
    pills.push(
      <span
        key={`release-${badge}`}
        title={badge}
        className={`${PILL_BASE} ${pillSize} text-rose-300`}
      >
        {badge}
      </span>
    )
  }

  if (pills.length === 0) return null

  return <div className={`flex flex-wrap items-center gap-1 ${className}`}>{pills}</div>
}
