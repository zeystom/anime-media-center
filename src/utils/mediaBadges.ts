import type { AnimeFolder, Episode } from '../types';

export interface MediaTrackFlags {
  hasDubAudio?: boolean;
  hasWhisperSrt?: boolean;
  hasEmbeddedDubtitles?: boolean;
  hasExternalSrt?: boolean;
  hasEmbeddedSubtitles?: boolean;
}

export type MediaBadgeTone = 'dub' | 'ai' | 'cc' | 'sub';

export interface MediaBadgeInfo {
  label: string;
  shortLabel: string;
  tooltip: string;
  tone: MediaBadgeTone;
  dotClass: string;
  pillClass: string;
  hasDub: boolean;
  hasSub: boolean;
  hasAiSub: boolean;
  hasCcSub: boolean;
}

/**
 * Extracts normalized local audio and subtitle track flags from a scanned folder.
 */
export function extractFolderTrackFlags(folder?: Partial<AnimeFolder> | null): MediaTrackFlags {
  if (!folder) return {};
  const hasDubAudio = Boolean(folder.hasDubAudio);
  const hasWhisperSrt = (folder.hasWhisperCount ?? 0) > 0;
  const hasEmbeddedDubtitles = Boolean(folder.hasEmbeddedDubtitles || (folder.hasDubtitlesCount ?? 0) > 0);
  const hasExternalSrt = (folder.hasExtSubCount ?? 0) > 0;
  const hasEmbeddedSubtitles = Boolean(
    folder.hasEmbeddedSubtitles ||
      (!hasWhisperSrt && !hasEmbeddedDubtitles && !hasExternalSrt && (folder.hasSubtitlesCount ?? 0) > 0)
  );
  return {
    hasDubAudio,
    hasWhisperSrt,
    hasEmbeddedDubtitles,
    hasExternalSrt,
    hasEmbeddedSubtitles,
  };
}

/**
 * Consolidates overlapping audio/subtitle flags into one user-facing badge
 * (`Dub + AI Sub`, `Dub + CC`, `Dub + Sub`, `Dub`, `AI Sub`, `CC`, `Sub`)
 * while keeping exact source details in the tooltip.
 */
export function resolveMediaBadge(flags: MediaTrackFlags): MediaBadgeInfo | null {
  const hasDub = Boolean(flags.hasDubAudio);
  const hasAiSub = Boolean(flags.hasWhisperSrt);
  const hasCcSub = Boolean(flags.hasEmbeddedDubtitles);
  const hasSub = Boolean(
    flags.hasWhisperSrt ||
      flags.hasEmbeddedDubtitles ||
      flags.hasExternalSrt ||
      flags.hasEmbeddedSubtitles
  );
  if (!hasDub && !hasSub) return null;

  const subDetails: string[] = [];
  if (flags.hasWhisperSrt) subDetails.push('Whisper AI (.whisper.srt)');
  if (flags.hasEmbeddedDubtitles) subDetails.push('dub-synced CC/SDH');
  if (flags.hasExternalSrt) subDetails.push('external .srt');
  if (flags.hasEmbeddedSubtitles) subDetails.push('embedded');
  const detailsSuffix = subDetails.length > 0 ? ` (${subDetails.join(', ')})` : '';

  if (hasDub && hasAiSub) {
    return {
      label: 'Dub + AI Sub',
      shortLabel: 'DUB + AI SUB',
      tooltip: `Dubbed audio + subtitles${detailsSuffix}`,
      tone: 'ai',
      dotClass: 'text-indigo-300',
      pillClass: 'text-indigo-200',
      hasDub: true,
      hasSub: true,
      hasAiSub: true,
      hasCcSub,
    };
  }
  if (hasDub && hasCcSub) {
    return {
      label: 'Dub + CC',
      shortLabel: 'DUB + CC',
      tooltip: `Dubbed audio + dub-synced subtitles${detailsSuffix}`,
      tone: 'cc',
      dotClass: 'text-fuchsia-300',
      pillClass: 'text-fuchsia-300',
      hasDub: true,
      hasSub: true,
      hasAiSub: false,
      hasCcSub: true,
    };
  }
  if (hasDub && hasSub) {
    return {
      label: 'Dub + Sub',
      shortLabel: 'DUB + SUB',
      tooltip: `Dubbed audio + subtitles${detailsSuffix}`,
      tone: 'dub',
      dotClass: 'text-emerald-300',
      pillClass: 'text-emerald-300',
      hasDub: true,
      hasSub: true,
      hasAiSub: false,
      hasCcSub: false,
    };
  }
  if (hasDub) {
    return {
      label: 'Dub',
      shortLabel: 'DUB',
      tooltip: 'Dubbed audio track available locally',
      tone: 'dub',
      dotClass: 'text-emerald-300',
      pillClass: 'text-emerald-300',
      hasDub: true,
      hasSub: false,
      hasAiSub: false,
      hasCcSub: false,
    };
  }
  if (hasAiSub) {
    return {
      label: 'AI Sub',
      shortLabel: 'AI SUB',
      tooltip: `Subtitles ready${detailsSuffix}`,
      tone: 'ai',
      dotClass: 'text-indigo-300',
      pillClass: 'text-indigo-200',
      hasDub: false,
      hasSub: true,
      hasAiSub: true,
      hasCcSub,
    };
  }
  if (hasCcSub) {
    return {
      label: 'CC',
      shortLabel: 'CC',
      tooltip: `Dub-synced subtitles ready${detailsSuffix}`,
      tone: 'cc',
      dotClass: 'text-fuchsia-300',
      pillClass: 'text-fuchsia-300',
      hasDub: false,
      hasSub: true,
      hasAiSub: false,
      hasCcSub: true,
    };
  }
  return {
    label: 'Sub',
    shortLabel: 'SUB',
    tooltip: `Subtitles ready${detailsSuffix}`,
    tone: 'sub',
    dotClass: 'text-emerald-300',
    pillClass: 'text-rose-300',
    hasDub: false,
    hasSub: true,
    hasAiSub: false,
    hasCcSub: false,
  };
}

/** Resolves the consolidated media badge for a local anime folder. */
export function resolveFolderMediaBadge(folder?: Partial<AnimeFolder> | null): MediaBadgeInfo | null {
  if (!folder) return null;
  return resolveMediaBadge(extractFolderTrackFlags(folder));
}

/** Resolves the consolidated subtitle-only badge for a single episode or movie card. */
export function resolveEpisodeSubtitleBadge(
  episode?: Partial<Episode> | null,
  folder?: Partial<AnimeFolder> | null
): MediaBadgeInfo | null {
  if (!episode && !folder) return null;
  return resolveMediaBadge({
    hasDubAudio: false,
    hasWhisperSrt: Boolean(episode?.hasWhisperSrt),
    hasEmbeddedDubtitles: Boolean(episode?.hasEmbeddedDubtitles || folder?.hasEmbeddedDubtitles),
    hasExternalSrt: Boolean(episode?.hasExternalSrt),
    hasEmbeddedSubtitles: Boolean(episode?.hasEmbeddedSubtitles || folder?.hasEmbeddedSubtitles),
  });
}
