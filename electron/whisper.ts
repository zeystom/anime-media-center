import { spawn, ChildProcess } from 'child_process';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import os from 'os';
import { app, BrowserWindow } from 'electron';
import { WhisperLogMessage, WhisperQueueItem, WhisperStatus, WhisperOptions, WhisperLiveCue, OpEdSkipRange, SingingSuppressionMode, VideoChapter } from './types';
import { storage } from './storage';
import { probeMkv, invalidateProbeCache } from './ffmpeg';
import { hasWhisperSubtitle } from './subtitles';
import { fetchAniSkipTimes } from './kitsu';
import { extractEpisodeNumber } from './episodes';

/**
 * Detects whether a subtitle text contains Japanese characters (Hiragana, Katakana, or Kanji).
 * Used to filter out Japanese opening/ending song lyrics when transcribing English dubs.
 */
export function containsJapaneseLyrics(text: string): boolean {
  if (!text) return false;
  // Count Japanese kana characters (Hiragana and Katakana)
  const kanaMatches = text.match(/[\u3040-\u309f\u30a0-\u30ff]/gu);
  const kanaCount = kanaMatches ? kanaMatches.length : 0;

  // Count CJK Kanji
  const cjkMatches = text.match(/[\u4e00-\u9faf]/gu);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;

  const totalJapaneseChars = kanaCount + cjkCount;
  if (totalJapaneseChars === 0) return false;

  const latinMatches = text.match(/[a-zA-Z]/g);
  const latinCount = latinMatches ? latinMatches.length : 0;

  // If there are Japanese kana or kanji, and either:
  // 1. There are barely any Latin letters (< 5) while Japanese chars exist -> Japanese song/lyrics
  // 2. Japanese characters exceed Latin letters -> Japanese song
  // 3. Significant kana present (>= 3 kana characters) -> song lyrics
  if (latinCount < 5 && totalJapaneseChars >= 1) return true;
  if (totalJapaneseChars > latinCount) return true;
  if (kanaCount >= 3) return true;

  return false;
}

/**
 * Removes stray Japanese kana/kanji from English text lines.
 */
export function cleanJapaneseArtifacts(text: string): string {
  if (!text) return text;
  return text.replace(/[\u3040-\u309f\u30a0-\u30ff\u4e00-\u9faf]/gu, '').replace(/\s{2,}/g, ' ').trim();
}

import {
  buildBalancedAudioFilterChain,
  correctCharacterSpellings,
  detectOpEdFromChapters,
  filterCuesBySkipRanges,
  filterHallucinations,
  isCueInSkipRanges,
  mergeIsolatedSingleWords,
  normalizeSingingSuppression,
  parseSrtTimestampToMs,
  rebalanceSubtitleCues,
  CueBlock,
} from './whisperPostProcess';

export const DEFAULT_EN_PUNCTUATION_PROMPT = "Hello! Wait, really? Yeah, let's go.";

export interface BuildWhisperCliArgsParams {
  inputPath: string;
  tmpDir: string;
  model: string;
  audioTrackNum: number;
  opts: WhisperOptions;
  isTrackSurround: boolean;
  alreadyExtracted: boolean;
  suppressMode: SingingSuppressionMode;
  balancedFallbackFftdn: boolean;
}

export function buildWhisperCliArgs(
  params: BuildWhisperCliArgsParams
): { args: string[]; usedFrontCenter: boolean; skippedFrontCenter: boolean } {
  const {
    inputPath,
    tmpDir,
    model,
    audioTrackNum,
    opts,
    isTrackSurround,
    alreadyExtracted,
    suppressMode,
    balancedFallbackFftdn,
  } = params;

  const preset = opts.preset || 'anime';
  const defaultVadMethod = 'pyannote_v3' as const;
  let defaultVadThreshold = 0.28;
  let defaultVadMinDuration = 100;
  const defaultVadMinSilence = 800;
  const defaultVadPad = 350;
  const defaultVadMaxSpeech = 15;
  let defaultNoSpeech = 0.7;
  const defaultCompressionRatio = 2.4;
  const defaultHallucinationSilence = 0;
  let defaultSpeechNorm = false;

  if (preset === 'bgm') {
    defaultSpeechNorm = true;
  } else if (preset === 'fast') {
    defaultVadThreshold = 0.45;
    defaultVadMinDuration = 250;
    defaultNoSpeech = 0.6;
  }

  const task = opts.task || 'transcribe';
  const language = opts.language || 'en';
  const condition = opts.conditionOnPreviousText ?? false;
  const vadMethod = opts.vadMethod || defaultVadMethod;
  const vadThreshold = opts.vadThreshold ?? defaultVadThreshold;
  const vadMinDuration = opts.vadMinSpeechDurationMs ?? defaultVadMinDuration;
  const vadMinSilence = opts.vadMinSilenceDurationMs ?? defaultVadMinSilence;
  const vadPad = opts.vadSpeechPadMs ?? defaultVadPad;
  const vadMaxSpeech = opts.vadMaxSpeechDurationS ?? defaultVadMaxSpeech;
  const compressionRatio = opts.compressionRatioThreshold ?? defaultCompressionRatio;
  const noSpeech = opts.noSpeechThreshold ?? defaultNoSpeech;
  const hallucinationSilence = opts.hallucinationSilenceThreshold ?? defaultHallucinationSilence;
  const v3OffsetsOff = opts.v3OffsetsOff ?? true;
  const rawCustom = opts.initialPrompt ? opts.initialPrompt.trim() : '';
  let effectivePrompt: string;
  if (rawCustom === 'None') {
    effectivePrompt = 'None';
  } else if (rawCustom.length > 0) {
    effectivePrompt = /[.!?…]["'”’]?$/.test(rawCustom) ? rawCustom : `${rawCustom}.`;
  } else if (language === 'en') {
    effectivePrompt = DEFAULT_EN_PUNCTUATION_PROMPT;
  } else {
    effectivePrompt = 'None';
  }
  const reprompt = opts.reprompt ?? (effectivePrompt !== 'None');
  const maxLineWidth = opts.maxLineWidth ?? 46;
  const maxLineCount = opts.maxLineCount ?? 2;
  const maxCommaCent = opts.maxCommaCent ?? 70;
  const minDistToEnd = opts.minDistToEnd ?? 8;
  const speechNorm = opts.speechNorm ?? defaultSpeechNorm;

  const args = [
    inputPath,
    '--model', model,
    '--task', task,
    '--language', language,
    '--vad_filter', 'True',
    '--vad_method', vadMethod,
    '--vad_min_speech_duration_ms', vadMinDuration.toString(),
    '--vad_min_silence_duration_ms', vadMinSilence.toString(),
    '--vad_speech_pad_ms', vadPad.toString(),
  ];

  if (vadMaxSpeech > 0) {
    args.push('--vad_max_speech_duration_s', vadMaxSpeech.toString());
  }

  args.push(
    '--condition_on_previous_text', condition ? 'True' : 'False',
    '--compression_ratio_threshold', compressionRatio.toString(),
    '--no_speech_threshold', noSpeech.toString(),
  );

  if (v3OffsetsOff) {
    args.push('--v3_offsets_off');
  }

  if (hallucinationSilence > 0) {
    args.push('--hallucination_silence_threshold', hallucinationSilence.toString());
  }

  if (vadMethod.startsWith('silero')) {
    args.push('--vad_threshold', vadThreshold.toString());
  }

  args.push('--reprompt', reprompt ? 'True' : 'False');
  if (condition) {
    args.push('--prompt_reset_on_no_end', '1');
  }

  args.push('--initial_prompt', effectivePrompt);

  args.push(
    '--sentence',
    '--max_gap', '1.0',
    '--max_line_width', maxLineWidth.toString(),
    '--max_line_count', maxLineCount.toString(),
    '--max_comma_cent', maxCommaCent.toString(),
    '--min_dist_to_end', minDistToEnd.toString(),
    '--output_format', 'srt',
    '--output_dir', tmpDir,
    '--beep_off'
  );

  if (suppressMode === 'strict') {
    args.push('--ff_rnndn_sh');
  } else if (balancedFallbackFftdn) {
    args.push('--ff_fftdn', '12');
  }

  if (speechNorm) {
    args.push('--ff_speechnorm');
  }

  let usedFrontCenter = false;
  let skippedFrontCenter = false;
  if (opts.channelMode === 'fc' && !alreadyExtracted) {
    if (isTrackSurround) {
      args.push('--ff_fc');
      usedFrontCenter = true;
    } else {
      skippedFrontCenter = true;
    }
  }

  if (!alreadyExtracted) {
    args.push('--ff_track', audioTrackNum.toString(), '--ff_sync');
  }

  return { args, usedFrontCenter, skippedFrontCenter };
}

export interface CleanSubtitleOptions {
  characterNames?: string[];
  hallucinationList?: string[];
  maxLineWidth?: number;
  maxLineCount?: number;
  mergeSingleWords?: boolean;
  skipRanges?: OpEdSkipRange[];
  onCorrection?: (orig: string, repl: string, similarity: number, segmentId?: number | string) => void;
  onOpEdFiltered?: (count: number) => void;
}

/**
 * Normalizes and cleans generated SRT subtitles:
 * 1. Filters out Japanese lyrics / kanji / kana when transcribing English subtitles.
 * 2. Filters out silence/music hallucinations ("Thank you for watching", "Subtitles by...").
 * 3. Merges isolated single-word fragments without ever creating a 3rd line or wonky capitalization.
 * 4. Corrects near-miss character name spellings using RapidFuzz-style fuzzy matching.
 * 5. Formats sequential 1-based subtitle indices and standardized timecodes.
 */
export function cleanSubtitleSrt(
  srtContent: string,
  isEnglish: boolean = true,
  options?: CleanSubtitleOptions
): string {
  if (!srtContent || typeof srtContent !== 'string') return srtContent;

  try {
    const rawBlocks = srtContent.replace(/\r\n/g, '\n').split(/\n\s*\n/);

    let cues: CueBlock[] = [];

    for (const raw of rawBlocks) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const lines = trimmed.split('\n');
      if (lines.length < 2) continue;

      let timeLineIdx = -1;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].includes('-->')) {
          timeLineIdx = i;
          break;
        }
      }
      if (timeLineIdx === -1) continue;

      const [startStr, endStr] = lines[timeLineIdx].split('-->').map((s) => s.trim());
      const textLines = lines.slice(timeLineIdx + 1).map((l) => l.trim()).filter(Boolean);
      let text = textLines.join('\n');

      // Strip lonely music notes or brackets
      text = text.replace(/^[♪♫#\s*]+$/g, '').trim();
      if (!text) continue;

      // Filter out Japanese song lyrics/kanji and leaked prompt artifacts in English subtitles
      if (isEnglish) {
        if (containsJapaneseLyrics(text)) {
          continue;
        }
        text = cleanJapaneseArtifacts(text)
          .replace(/^(?:Dialogue|Characters)\s+from\s+an\s+anime\s+episode[.!,:\s-]*/i, '')
          .replace(/^This\s+is\s+the\s+(?:first|second|third)\s+(?:sentence|one)[.!,:\s-]*/i, '')
          .replace(/^Hello!\s+Wait,\s+really\?\s+Yeah,\s+let'?s\s+go[.!,:\s-]*/i, '')
          .trim();
        if (!text) continue;
      }

      cues.push({
        start: startStr,
        end: endStr,
        startMs: parseSrtTimestampToMs(startStr),
        endMs: parseSrtTimestampToMs(endStr),
        text,
      });
    }

    if (cues.length === 0) return srtContent;

    // 1. Filter known silence/music/script hallucinations
    cues = filterHallucinations(cues, options?.hallucinationList, { isEnglish });

    // 1b. Filter cues falling inside detected OP/ED intervals before merging
    if (options?.skipRanges && options.skipRanges.length > 0) {
      const beforeSkip = cues.length;
      cues = filterCuesBySkipRanges(cues, options.skipRanges);
      const removedCount = beforeSkip - cues.length;
      if (removedCount > 0 && options.onOpEdFiltered) {
        options.onOpEdFiltered(removedCount);
      }
    }

    // 2. Fuzzy spelling correction for anime character names (runs before merge to establish proper names)
    if (options?.characterNames && options.characterNames.length > 0) {
      cues = cues.map((cue, idx) => {
        const correctedText = correctCharacterSpellings(
          cue.text,
          options.characterNames!,
          idx + 1,
          options.onCorrection
        );
        return {
          ...cue,
          text: correctedText,
        };
      });
    }

    // 3. Rebalance subtitle cues: restore missed sentence breaks, merge broken fragments,
    //    re-segment illogical multi-cue spills cleanly, and balance lines per cue
    if (options?.mergeSingleWords !== false) {
      const maxLineWidth = options?.maxLineWidth ?? 46;
      const maxLineCount = options?.maxLineCount ?? 2;
      cues = rebalanceSubtitleCues(cues, maxLineWidth, maxLineCount, options?.characterNames, {
        maxOrphanLineWidth: Math.min(50, maxLineWidth + 4),
        isEnglish,
      });
    }

    // 4. Format sequential 1-based subtitle indices and clean output
    let out = '';
    for (let i = 0; i < cues.length; i++) {
      const c = cues[i];
      out += `${i + 1}\n${c.start} --> ${c.end}\n${c.text}\n\n`;
    }

    return out.trim() ? out : '';
  } catch {
    return srtContent;
  }
}

export interface WhisperManagerHooks {
  onStateChange?: (state: {
    isRunning: boolean;
    currentProgress: number;
    queue: Array<{ status: string }>;
  }) => void;
  onBatchDone?: (info: {
    completedCount: number;
    failedCount: number;
    folderPath: string;
    folderName: string;
  }) => void;
}

export class WhisperManager {
  private activeProcess: ChildProcess | null = null;
  private queue: WhisperQueueItem[] = [];
  private isRunning: boolean = false;
  private cancelled: boolean = false;
  private currentItem: WhisperQueueItem | null = null;
  private currentFolder: string = '';
  private currentAudioTrackNum: number = 1;
  private logsBuffer: WhisperLogMessage[] = [];
  private liveCues: WhisperLiveCue[] = [];
  private currentRunId: string | null = null;
  private runPromise: Promise<void> | null = null;
  private activeOptions: WhisperOptions = {};
  private activeSkipRanges: OpEdSkipRange[] = [];
  private hooks: WhisperManagerHooks = {};

  setHooks(hooks: WhisperManagerHooks): void {
    this.hooks = hooks || {};
  }

  private emitStateHook(): void {
    try {
      this.hooks.onStateChange?.({
        isRunning: this.isRunning,
        currentProgress: this.currentItem ? this.currentItem.progress : 0,
        queue: this.queue.map((item) => ({ status: item.status })),
      });
    } catch {}
  }

  private formatTimeCompact(sec: number): string {
    const s = Math.max(0, Math.round(sec));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    if (hrs > 0) {
      return `${hrs}:${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
    }
    return `${mins}:${String(rem).padStart(2, '0')}`;
  }

  private async resolveSkipRangesForEpisode(params: {
    fileName: string;
    folderPath: string;
    animeTitle?: string;
    chapters?: VideoChapter[];
    duration?: number;
  }): Promise<OpEdSkipRange[]> {
    const { namedOp, namedEd, unnamedOp, unnamedEd } = detectOpEdFromChapters(
      params.chapters,
      params.duration
    );

    let opRange = namedOp;
    let edRange = namedEd;

    if (!opRange || !edRange) {
      const folderBase = path.basename(params.folderPath);
      const isGenericSubfolder = /^(?:season\s*\d+|s\d+|part\s*\d+|cour\s*\d+|movie|movies|specials?|ova|oad)$/i.test(
        folderBase
      );
      const fallbackSeries = isGenericSubfolder
        ? `${path.basename(path.dirname(params.folderPath))} ${folderBase}`
        : folderBase;
      const seriesName = (params.animeTitle || fallbackSeries || '').trim();
      const epNum = extractEpisodeNumber(params.fileName).episodeNum;

      if (seriesName && epNum !== null && epNum > 0) {
        try {
          const aniSkip = await Promise.race([
            fetchAniSkipTimes(seriesName, epNum, params.duration || 0),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 3500)),
          ]);
          if (aniSkip) {
            if (!opRange && aniSkip.op && aniSkip.op.end > aniSkip.op.start) {
              opRange = { start: aniSkip.op.start, end: aniSkip.op.end, label: 'OP', source: 'aniskip' };
            }
            if (!edRange && aniSkip.ed && aniSkip.ed.end > aniSkip.ed.start) {
              edRange = { start: aniSkip.ed.start, end: aniSkip.ed.end, label: 'ED', source: 'aniskip' };
            }
          }
        } catch {}
      }
    }

    if (!opRange && unnamedOp) opRange = unnamedOp;
    if (!edRange && unnamedEd) edRange = unnamedEd;

    const ranges: OpEdSkipRange[] = [];
    if (opRange) ranges.push(opRange);
    if (edRange) ranges.push(edRange);
    return ranges;
  }

  getStatus(): WhisperStatus {
    return {
      isRunning: this.isRunning,
      folderPath: this.currentFolder,
      currentFile: this.currentItem ? this.currentItem.fileName : '',
      progress: this.currentItem ? this.currentItem.progress : 0,
      speed: this.currentItem?.speed,
      queue: this.queue,
      logs: this.logsBuffer.slice(-250),
      liveCues: this.liveCues,
    };
  }

  async startQueue(
    folderPath: string,
    audioTrackNum: number,
    skipExistingSrt: boolean,
    mainWindow: BrowserWindow,
    options?: Partial<WhisperOptions>
  ): Promise<{ success: boolean; error?: string }> {
    if (this.isRunning || this.runPromise) {
      return { success: false, error: 'Whisper task is already in progress' };
    }

    const settings = storage.getSettings();
    const whisperExe = settings.whisperPath;

    if (!whisperExe || !fs.existsSync(whisperExe)) {
      return { success: false, error: `Whisper binary not found at: ${whisperExe || '(not configured)'}` };
    }

    if (!fs.existsSync(folderPath)) {
      return { success: false, error: `Folder not found: ${folderPath}` };
    }

    // Scan folder for .mkv files
    const entries = fs.readdirSync(folderPath);
    const mkvFiles = entries
      .filter((file) => file.toLowerCase().endsWith('.mkv'))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

    if (mkvFiles.length === 0) {
      return { success: false, error: 'No .mkv video files found in selected folder' };
    }

    const runId = Date.now().toString();
    this.currentRunId = runId;
    this.currentFolder = folderPath;
    this.currentAudioTrackNum = audioTrackNum;
    this.activeOptions = options || {};
    this.queue = [];
    this.liveCues = [];
    this.cancelled = false;
    this.isRunning = true;

    const selectedSet = options?.selectedFilePaths && options.selectedFilePaths.length > 0
      ? new Set(options.selectedFilePaths.map((p) => path.resolve(p).toLowerCase()))
      : null;

    for (const file of mkvFiles) {
      const fullPath = path.join(folderPath, file);
      const isSelected = !selectedSet || selectedSet.has(path.resolve(fullPath).toLowerCase());
      if (!isSelected) continue;

      const hasWhisper = hasWhisperSubtitle(fullPath);

      if (skipExistingSrt && hasWhisper) {
        this.queue.push({
          id: file,
          filePath: fullPath,
          fileName: file,
          status: 'skipped',
          progress: 100,
        });
      } else {
        this.queue.push({
          id: file,
          filePath: fullPath,
          fileName: file,
          status: 'pending',
          progress: 0,
        });
      }
    }

    this.broadcastProgress(mainWindow);
    const skipOpEdEnabled = this.activeOptions.skipOpEd ?? true;
    const suppressSingingEnabled = Boolean(this.activeOptions.suppressSinging);
    this.sendLog(
      mainWindow,
      'info',
      `Initialized Whisper queue with ${this.queue.length} files (${
        this.queue.filter((q) => q.status === 'skipped').length
      } skipped) · OP/ED filter: ${skipOpEdEnabled ? 'ON' : 'OFF'} · Singing suppression: ${suppressSingingEnabled ? 'ON' : 'OFF'}`
    );

    const pendingItems = this.queue.filter((q) => q.status === 'pending');
    if (pendingItems.length === 0) {
      this.isRunning = false;
      this.currentRunId = null;
      this.broadcastProgress(mainWindow);
      this.sendLog(mainWindow, 'info', 'Nothing to do: all episodes already have .whisper.srt');
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('whisper-done', { completedCount: 0, failedCount: 0 });
      }
      return { success: true };
    }

    // Run sequentially in background with promise guard
    const run = (async () => {
      await Promise.resolve();
      let completedCount = 0;
      let failedCount = 0;

      try {
        for (let i = 0; i < this.queue.length; i++) {
          if (this.cancelled || this.currentRunId !== runId) {
            this.sendLog(mainWindow, 'info', 'Whisper queue cancelled.');
            break;
          }

          const item = this.queue[i];
          if (item.status === 'skipped') continue;

          item.status = 'processing';
          this.currentItem = item;
          this.broadcastProgress(mainWindow);

          // 1.5 Dynamic English audio track determination per file
          let effectiveTrack = audioTrackNum;
          let isTrackSurround = false;
          let fileChapters: VideoChapter[] | undefined;
          let fileDuration: number | undefined;
          try {
            const meta = await probeMkv(item.filePath, settings.ffmpegPath);
            if (meta.duration > 0) {
              item.duration = meta.duration;
              fileDuration = meta.duration;
            }
            fileChapters = meta.chapters;
            const engTrack = meta.audioTracks.find(
              (t) => t.language === 'eng' || t.language === 'en' || (t.title && /english/i.test(t.title))
            );
            const targetTrack = engTrack || (audioTrackNum >= 1 && audioTrackNum <= meta.audioTracks.length ? meta.audioTracks[audioTrackNum - 1] : undefined);
            if (targetTrack) {
              effectiveTrack = targetTrack.audioIndex + 1; // 1-based index (1..6)
              isTrackSurround = Boolean(targetTrack.isSurround || (targetTrack.channels && targetTrack.channels > 2));
            }
          } catch (e) {
            // Duration and audio track fallback to defaults
          }

          // Check if file is empty or an incomplete pre-allocated sparse torrent file
          let isDownloadingOrIncomplete = false;
          try {
            const st = fs.statSync(item.filePath);
            if (st.size === 0) {
              isDownloadingOrIncomplete = true;
            } else if (st.size > 5 * 1024 * 1024) {
              const tailSize = Math.min(16384, st.size);
              const buf = Buffer.alloc(tailSize);
              // Safe read-only ('r') open that doesn't conflict with seeding or Read-Only flags
              const fd = fs.openSync(item.filePath, 'r');
              try {
                fs.readSync(fd, buf, 0, tailSize, st.size - tailSize);
              } finally {
                fs.closeSync(fd);
              }
              let allZeros = true;
              for (let b = 0; b < tailSize; b++) {
                if (buf[b] !== 0) {
                  allZeros = false;
                  break;
                }
              }
              if (allZeros) isDownloadingOrIncomplete = true;
            }
          } catch (e: any) {
            // Unable to read file
          }

          if (isDownloadingOrIncomplete) {
            item.status = 'failed';
            item.error = 'File is still downloading or incomplete (sparse zero fill)';
            failedCount++;
            this.sendLog(mainWindow, 'error', `[${i + 1}/${this.queue.length}] ${item.fileName}: ${item.error}`);
            this.broadcastProgress(mainWindow);
            continue;
          }

          if (effectiveTrack < 1) {
            effectiveTrack = 1;
          }

          if (effectiveTrack > 6) {
            this.sendLog(
              mainWindow,
              'info',
              `[${i + 1}/${this.queue.length}] Audio track (${effectiveTrack}) exceeds Faster-Whisper limit (6). Will extract via FFmpeg before transcribing.`
            );
          }

          let skipRanges: OpEdSkipRange[] = [];
          if (skipOpEdEnabled) {
            skipRanges = await this.resolveSkipRangesForEpisode({
              fileName: item.fileName,
              folderPath,
              animeTitle: this.activeOptions.animeTitle,
              chapters: fileChapters,
              duration: fileDuration,
            });
            if (skipRanges.length > 0) {
              const rangeDesc = skipRanges
                .map((r) => `${r.label} ${this.formatTimeCompact(r.start)}-${this.formatTimeCompact(r.end)} (${r.source})`)
                .join(', ');
              this.sendLog(
                mainWindow,
                'info',
                `[${i + 1}/${this.queue.length}] OP/ED filter active: ${rangeDesc}`
              );
            } else {
              this.sendLog(
                mainWindow,
                'info',
                `[${i + 1}/${this.queue.length}] OP/ED filter: no OP/ED timestamps found for this episode`
              );
            }
          }

          this.sendLog(
            mainWindow,
            'info',
            `[${i + 1}/${this.queue.length}] Starting: ${item.fileName} (Audio Track: ${effectiveTrack})`
          );

          try {
            await this.processSingleFile(item, whisperExe, folderPath, effectiveTrack, runId, mainWindow, isTrackSurround, skipRanges);

            if (this.cancelled || this.currentRunId !== runId) {
              item.status = 'cancelled';
              item.error = 'Cancelled by user';
              break;
            }

            item.status = 'completed';
            item.progress = 100;
            completedCount++;
            this.sendLog(mainWindow, 'success', `[${i + 1}/${this.queue.length}] Completed: ${item.fileName}`);
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('whisper-episode-done', {
                fileName: item.fileName,
                filePath: item.filePath,
                index: i,
                total: this.queue.length,
              });
            }
          } catch (err: any) {
            if (this.cancelled || this.currentRunId !== runId) {
              item.status = 'cancelled';
              item.error = 'Cancelled by user';
              break;
            }

            item.status = 'failed';
            item.error = err.message || 'Unknown error';
            failedCount++;
            this.sendLog(mainWindow, 'error', `[${i + 1}/${this.queue.length}] Failed ${item.fileName}: ${err.message}`);
            if (err.message && /invalid model|unknown model|not a valid model|is not one of/i.test(err.message)) {
              this.sendLog(mainWindow, 'error', 'Update Faster-Whisper-XXL to r193.1 or newer.');
            }
          }

          this.broadcastProgress(mainWindow);
        }
      } finally {
        if (this.currentRunId === runId) {
          this.isRunning = false;
          this.currentItem = null;
          this.activeProcess = null;
        }
        this.emitStateHook();

        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('whisper-done', { completedCount, failedCount });
        }
        if (completedCount > 0) {
          try {
            this.hooks.onBatchDone?.({
              completedCount,
              failedCount,
              folderPath,
              folderName: this.activeOptions.animeTitle || path.basename(folderPath) || 'Anime',
            });
          } catch {}
        }
        this.sendLog(
          mainWindow,
          'info',
          `Batch processing finished. ${completedCount} generated, ${failedCount} errors.`
        );
      }
    })();

    this.runPromise = run;
    run.finally(() => {
      if (this.runPromise === run) {
        this.runPromise = null;
      }
    });

    return { success: true };
  }

  cancel(): void {
    this.cancelled = true;
    this.isRunning = false;
    const proc = this.activeProcess;
    if (proc && proc.pid) {
      if (process.platform === 'win32') {
        try {
          spawn('taskkill', ['/PID', proc.pid.toString(), '/T', '/F'], { windowsHide: true });
        } catch {}
      }
      try {
        proc.kill('SIGKILL');
      } catch {}
      this.activeProcess = null;
    }
    if (this.currentItem) {
      this.currentItem.status = 'cancelled';
      this.currentItem.error = 'Cancelled by user';
    }
    this.emitStateHook();
  }

  private async extractAudioTrack(
    filePath: string,
    audioIndex: number,
    outputPath: string,
    ffmpegPath: string,
    options?: {
      rnndnDir?: string;
      rnndnModelName?: string;
      rnndnMix?: number;
      extractFrontCenter?: boolean;
    }
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const args = [
        '-hide_banner',
        '-y',
        '-i', filePath,
        '-map', `0:a:${audioIndex}`,
        '-vn',
      ];

      const filterParts = buildBalancedAudioFilterChain({
        rnndnModelName: options?.rnndnDir ? options?.rnndnModelName : undefined,
        rnndnMix: options?.rnndnMix,
        extractFrontCenter: options?.extractFrontCenter,
      });
      if (filterParts.length > 0) {
        args.push('-af', filterParts.join(','));
      }

      args.push(
        '-acodec', 'pcm_s16le',
        '-ar', '16000',
        '-ac', '1',
        outputPath,
      );
      const child = spawn(ffmpegPath, args, {
        cwd: options?.rnndnDir || undefined,
        windowsHide: true,
      });
      this.activeProcess = child;
      let stderr = '';
      child.stderr.on('data', (d) => {
        stderr += d.toString();
      });
      child.on('close', (code) => {
        this.activeProcess = null;
        if (code === 0 && fs.existsSync(outputPath)) {
          resolve();
        } else {
          reject(new Error(`FFmpeg audio extraction failed (code ${code}): ${stderr.slice(-200)}`));
        }
      });
      child.on('error', (err) => {
        this.activeProcess = null;
        reject(err);
      });
    });
  }

  private async processSingleFile(
    item: WhisperQueueItem,
    whisperExe: string,
    folderPath: string,
    audioTrackNum: number,
    runId: string,
    mainWindow: BrowserWindow,
    isTrackSurround = false,
    skipRanges: OpEdSkipRange[] = []
  ): Promise<void> {
    // Use short hash-based temp directory to prevent Windows MAX_PATH (260 char) errors
    // with long anime filenames and release group tags.
    const fileHash = crypto.createHash('md5').update(item.filePath).digest('hex').slice(0, 8);
    const shortRunId = (runId || '').slice(-6) || 'def';
    const baseTemp = app ? app.getPath('temp') : os.tmpdir();
    const tmpDir = path.join(baseTemp, 'kaiko_w', `${shortRunId}_${fileHash}`);

    fs.mkdirSync(tmpDir, { recursive: true });
    this.activeSkipRanges = skipRanges;

    const stderrLines: string[] = [];

    try {
      const opts = this.activeOptions;
      const settings = storage.getSettings();
      const suppressMode = normalizeSingingSuppression(opts.suppressSinging);
      const extractFrontCenter = opts.channelMode === 'fc' && isTrackSurround;
      const baseName = path.parse(item.filePath).name;
      let inputPath = item.filePath;
      const needRawExtract = audioTrackNum > 6;
      let preFilteredWithBalanced = false;
      let balancedFallbackFftdn = false;

      if (suppressMode === 'balanced') {
        const shModelSrc = path.join(path.dirname(whisperExe), '_xxl_data', 'faster_whisper', 'assets', 'sh.rnnn');
        const hasFfmpeg = Boolean(settings.ffmpegPath && fs.existsSync(settings.ffmpegPath));
        if (fs.existsSync(shModelSrc) && hasFfmpeg) {
          const localModelName = 'sh.rnnn';
          fs.copyFileSync(shModelSrc, path.join(tmpDir, localModelName));
          const extractedWav = path.join(tmpDir, `${baseName}.wav`);
          this.sendLog(
            mainWindow,
            'info',
            'Applying Balanced music filter (60% RNNoise + 40% dry voice to protect quiet & high voices)...'
          );
          try {
            await this.extractAudioTrack(item.filePath, Math.max(0, audioTrackNum - 1), extractedWav, settings.ffmpegPath, {
              rnndnDir: tmpDir,
              rnndnModelName: localModelName,
              rnndnMix: 0.6,
              extractFrontCenter,
            });
            inputPath = extractedWav;
            preFilteredWithBalanced = true;
          } catch (filterErr: any) {
            if (this.cancelled || this.currentRunId !== runId) throw filterErr;
            this.sendLog(
              mainWindow,
              'info',
              `Balanced RNNoise blend unavailable (${filterErr?.message || 'error'}); falling back to gentle denoise.`
            );
            balancedFallbackFftdn = true;
          }
        } else {
          this.sendLog(mainWindow, 'info', 'Using gentle spectral denoise fallback for Balanced music filter.');
          balancedFallbackFftdn = true;
        }
      }

      if (needRawExtract && !preFilteredWithBalanced) {
        const extractedWav = path.join(tmpDir, `${baseName}.wav`);
        this.sendLog(mainWindow, 'info', `Extracting audio stream index ${audioTrackNum - 1} via FFmpeg...`);
        await this.extractAudioTrack(item.filePath, Math.max(0, audioTrackNum - 1), extractedWav, settings.ffmpegPath, {
          extractFrontCenter,
        });
        inputPath = extractedWav;
      }

      const alreadyExtracted = preFilteredWithBalanced || needRawExtract;

      await new Promise<void>((resolve, reject) => {
        this.liveCues = [];
        const preset = opts.preset || 'anime';
        let model = opts.model || settings.whisperModel || 'large-v3-turbo';
        if (settings.customModelPath && fs.existsSync(settings.customModelPath)) {
          const customName = path.basename(settings.customModelPath).replace(/^faster-whisper-/, '');
          if (model === customName || model === settings.customModelPath || model === 'custom') {
            model = settings.customModelPath;
          }
        }

        const { args, usedFrontCenter, skippedFrontCenter } = buildWhisperCliArgs({
          inputPath,
          tmpDir,
          model,
          audioTrackNum,
          opts: { ...opts, preset },
          isTrackSurround,
          alreadyExtracted,
          suppressMode,
          balancedFallbackFftdn,
        });

        if (usedFrontCenter) {
          this.sendLog(mainWindow, 'info', 'Surround audio (5.1/7.1) detected: extracting Front Center (FC) dialogue channel');
        } else if (skippedFrontCenter) {
          this.sendLog(mainWindow, 'info', 'Stereo/mono audio detected: skipped --ff_fc to prevent muting dialogue');
        } else if (extractFrontCenter && preFilteredWithBalanced) {
          this.sendLog(mainWindow, 'info', 'Surround audio (5.1/7.1) detected: extracted Front Center (FC) dialogue channel');
        }

        this.sendLog(mainWindow, 'info', `Executing: "${path.basename(whisperExe)}" ${args.slice(1).join(' ')}`);

        const child = spawn(whisperExe, args, { windowsHide: true });
        this.activeProcess = child;

        child.stdout.on('data', (data) => {
          const text = data.toString();
          this.parseProgress(item, text);
          this.sendLog(mainWindow, 'stdout', text);
          this.broadcastProgress(mainWindow);
        });

        child.stderr.on('data', (data) => {
          const text = data.toString();
          for (const line of text.split('\n')) {
            const trimmed = line.trim();
            if (trimmed) {
              stderrLines.push(trimmed);
              if (stderrLines.length > 20) stderrLines.shift();
            }
          }
          this.parseProgress(item, text);
          this.sendLog(mainWindow, 'stderr', text);
          this.broadcastProgress(mainWindow);
        });

        child.on('close', (code) => {
          this.activeProcess = null;
          if (this.cancelled || this.currentRunId !== runId) {
            reject(new Error('Process cancelled'));
          } else if (code === 0) {
            resolve();
          } else {
            const recentStderr = stderrLines.slice(-10).join('\n');
            const detailMsg = recentStderr
              ? `Whisper exited with code ${code}:\n${recentStderr}`
              : `Whisper exited with code ${code}`;
            reject(new Error(detailMsg));
          }
        });

        child.on('error', (err) => {
          this.activeProcess = null;
          reject(err);
        });
      });

      // Verification: ensure output .srt exists and has size > 0
      let producedSrt = path.join(tmpDir, `${baseName}.srt`);

      if (!fs.existsSync(producedSrt)) {
        try {
          const files = fs.readdirSync(tmpDir);
          const srtFile = files.find((f) => f.toLowerCase().endsWith('.srt'));
          if (srtFile) {
            producedSrt = path.join(tmpDir, srtFile);
          }
        } catch {}
      }

      if (!fs.existsSync(producedSrt) || fs.statSync(producedSrt).size === 0) {
        throw new Error('No subtitle file produced (no speech detected?)');
      }

      // Clean up isolated single words, filter hallucinations, and apply fuzzy character correction
      try {
        const rawSrt = fs.readFileSync(producedSrt, 'utf-8');
        const isEnglish = (this.activeOptions.language || 'en') === 'en';
        const cleaned = cleanSubtitleSrt(rawSrt, isEnglish, {
          characterNames: this.activeOptions.characterNamesForCorrection,
          hallucinationList: this.activeOptions.hallucinationList,
          maxLineWidth: this.activeOptions.maxLineWidth ?? 46,
          maxLineCount: this.activeOptions.maxLineCount ?? 2,
          mergeSingleWords: this.activeOptions.mergeSingleWords ?? true,
          skipRanges,
          onOpEdFiltered: (count) => {
            this.sendLog(
              mainWindow,
              'info',
              `[Skip OP/ED] Filtered ${count} subtitle cue${count === 1 ? '' : 's'} inside opening/ending intervals`
            );
          },
          onCorrection: (orig, repl, sim, seg) => {
            this.sendLog(
              mainWindow,
              'info',
              `[FuzzyCorrection] Segment #${seg}: "${orig}" -> "${repl}" (${sim}% similarity match)`
            );
          },
        });
        fs.writeFileSync(producedSrt, cleaned, 'utf-8');
      } catch {}

      // Move atomically to <folder>/<base>.whisper.srt
      const destSrt = path.join(folderPath, `${baseName}.whisper.srt`);
      try {
        fs.renameSync(producedSrt, destSrt);
      } catch {
        fs.copyFileSync(producedSrt, destSrt);
        try {
          fs.unlinkSync(producedSrt);
        } catch {}
      }

      // Invalidate probe cache and library cache so media player & UI discover the new subtitle immediately
      invalidateProbeCache(item.filePath);
      storage.clearLibraryCache();
    } finally {
      this.activeSkipRanges = [];
      // Clean up temporary output directory
      try {
        if (fs.existsSync(tmpDir)) {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      } catch {}
    }
  }

  private parseProgress(item: WhisperQueueItem, output: string): void {
    // 1. Check if model is currently downloading line-by-line
    const lines = output.split(/[\r\n]+/);
    const downloadRegex =
      /huggingface|hf_hub|\bdownloading\b|model\.bin|\.safetensors|\d+(?:\.\d+)?\s*[KMG]i?B?\s*\/\s*\d+(?:\.\d+)?\s*[KMG]/i;

    let isDownloading = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed && downloadRegex.test(trimmed)) {
        isDownloading = true;
        break;
      }
    }

    if (isDownloading) {
      item.speed = 'Downloading model...';
      return;
    }

    // Reset download speed status when download completes and transcription starts
    if (item.speed === 'Downloading model...') {
      item.speed = undefined;
    }

    // 2. Direct percentage pattern (e.g. "45%" or " 45%|")
    const pctMatch = output.match(/(\d{1,3})%/);
    if (pctMatch) {
      const pct = Math.min(100, Math.max(0, parseInt(pctMatch[1], 10)));
      item.progress = Math.max(item.progress, pct);
    }

    // 3. Parse faster-whisper-xxl timestamp intervals: [15:23.320 --> 15:24.640]
    const matches = Array.from(
      output.matchAll(
        /\[(?:(?:\d+:)?\d+:\d+(?:\.\d+)?)\s*-->\s*(?:(?:(\d+):)?(\d+):(\d+(?:\.\d+)?))\]/g
      )
    );
    if (matches.length > 0) {
      const lastMatch = matches[matches.length - 1];
      const hrs = lastMatch[1] ? parseInt(lastMatch[1], 10) : 0;
      const mins = parseInt(lastMatch[2], 10) || 0;
      const secs = parseFloat(lastMatch[3]) || 0;
      const currentSeconds = hrs * 3600 + mins * 60 + secs;

      if (item.duration && item.duration > 0) {
        const pct = Math.min(99, Math.round((currentSeconds / item.duration) * 100));
        item.progress = Math.max(item.progress, pct);
      }
    }

    // 4. Iteration speed
    const speedMatch = output.match(/([\d.]+\s*(?:it\/s|s\/it|frames\/s))/i);
    if (speedMatch) {
      item.speed = speedMatch[1];
    }

    // 5. Parse live recognized subtitle cues for native UI streaming
    const cueMatches = Array.from(
      output.matchAll(
        /\[((?:\d+:)?\d+:\d+(?:\.\d+)?)\s*-->\s*((?:\d+:)?\d+:\d+(?:\.\d+)?)]\s*(.*)/g
      )
    );
    for (const cm of cueMatches) {
      const start = cm[1].trim();
      const end = cm[2].trim();
      const text = cm[3].trim();
      if (text) {
        const isEnglish = (this.activeOptions.language || 'en') === 'en';
        if (isEnglish && containsJapaneseLyrics(text)) {
          continue;
        }
        if (this.activeSkipRanges.length > 0) {
          const startMs = parseSrtTimestampToMs(start);
          const endMs = parseSrtTimestampToMs(end);
          if (isCueInSkipRanges(startMs, endMs, this.activeSkipRanges)) {
            continue;
          }
        }
        const cleanedText = isEnglish
          ? cleanJapaneseArtifacts(text)
              .replace(/^This\s+is\s+the\s+(?:first|second|third)\s+(?:sentence|one)[.!,:\s-]*/i, '')
              .replace(/^Hello!\s+Wait,\s+really\?\s+Yeah,\s+let'?s\s+go[.!,:\s-]*/i, '')
              .trim()
          : text;
        if (!cleanedText) continue;

        const cue: WhisperLiveCue = {
          id: `${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
          start,
          end,
          text: cleanedText,
          timestamp: Date.now(),
        };
        this.liveCues.push(cue);
        if (this.liveCues.length > 30) {
          this.liveCues.shift();
        }
        if (!item.liveCues) item.liveCues = [];
        item.liveCues.push(cue);
        if (item.liveCues.length > 30) {
          item.liveCues.shift();
        }
      }
    }
  }

  private sendLog(mainWindow: BrowserWindow, type: WhisperLogMessage['type'], text: string) {
    const logMsg: WhisperLogMessage = {
      type,
      text,
      timestamp: Date.now(),
    };
    this.logsBuffer.push(logMsg);
    if (this.logsBuffer.length > 300) {
      this.logsBuffer.shift();
    }

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('whisper-log', logMsg);
    }
  }

  private broadcastProgress(mainWindow: BrowserWindow) {
    this.emitStateHook();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('whisper-progress', {
        currentFile: this.currentItem ? this.currentItem.fileName : '',
        progress: this.currentItem ? this.currentItem.progress : 0,
        speed: this.currentItem?.speed,
        queue: this.queue,
        liveCues: this.liveCues,
      });
    }
  }
}

export const whisperManager = new WhisperManager();
