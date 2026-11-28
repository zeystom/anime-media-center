const HTML_ENTITIES: Record<string, string> = {
  '&quot;': '"',
  '&#039;': "'",
  '&#39;': "'",
  '&apos;': "'",
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&nbsp;': ' ',
};

const SEASON_LABELS: Record<string, string> = {
  WINTER: 'Winter',
  SPRING: 'Spring',
  SUMMER: 'Summer',
  FALL: 'Fall',
};

const FORMAT_LABELS: Record<string, string> = {
  TV: 'TV Series',
  TV_SHORT: 'TV Short',
  MOVIE: 'Movie',
  OVA: 'OVA',
  ONA: 'ONA',
  SPECIAL: 'Special',
  MUSIC: 'Music',
};

/**
 * Strips HTML markup (such as AniList `<br>` / `<i>` tags) and common HTML entities
 * into clean plain text suitable for multi-line preview clamping.
 */
export function stripHtmlDescription(raw?: string | null): string {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/p>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(?:quot|#0?39|apos|amp|lt|gt|nbsp);/gi, (match) => HTML_ENTITIES[match.toLowerCase()] ?? match)
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Formats an AniList season and year pair into a concise display label (e.g. "Fall 2026").
 */
export function formatSeasonLabel(season?: string | null, year?: number | null): string | null {
  const cleanSeason = season ? SEASON_LABELS[String(season).toUpperCase()] ?? null : null;
  const cleanYear = typeof year === 'number' && Number.isFinite(year) && year > 0 ? Math.trunc(year) : null;
  if (cleanSeason && cleanYear) return `${cleanSeason} ${cleanYear}`;
  if (cleanYear) return String(cleanYear);
  if (cleanSeason) return cleanSeason;
  return null;
}

/**
 * Formats an AniList media format enum into a user-facing label.
 */
export function formatMediaKind(format?: string | null): string | null {
  if (!format || typeof format !== 'string') return null;
  const upper = format.trim().toUpperCase();
  if (!upper) return null;
  return FORMAT_LABELS[upper] ?? format.trim();
}

export interface RectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ViewportSize {
  width: number;
  height: number;
}

export interface CardDimensions {
  width: number;
  height: number;
}

/**
 * Computes fixed viewport coordinates for an expanded hover preview card centered
 * slightly above the anchor card and clamped within viewport margins and top navbar inset.
 */
export function computeHoverCardPosition(
  anchor: RectLike,
  viewport: ViewportSize,
  cardSize: CardDimensions,
  topInset = 76,
): { left: number; top: number } {
  const margin = 12;
  const anchorCenterX = anchor.left + anchor.width / 2;
  const anchorCenterY = anchor.top + anchor.height / 2;

  const rawLeft = anchorCenterX - cardSize.width / 2;
  const rawTop = anchorCenterY - cardSize.height / 2 - 14;

  const maxLeft = Math.max(margin, viewport.width - cardSize.width - margin);
  const effectiveTopInset = Math.min(Math.max(margin, topInset), Math.max(margin, viewport.height - cardSize.height - margin));
  const maxTop = Math.max(effectiveTopInset, viewport.height - cardSize.height - margin);

  const left = Math.round(Math.min(maxLeft, Math.max(margin, rawLeft)));
  const top = Math.round(Math.min(maxTop, Math.max(effectiveTopInset, rawTop)));

  return { left, top };
}

export interface AbsoluteHoverPlacement {
  left: number;
  top: number;
  origin: string;
}

/**
 * Computes `position: absolute` coordinates inside a scrollable `[data-hover-portal-root]`
 * container so native vertical wheel scrolling works seamlessly while keeping the card
 * clamped within the visible viewport, scrollbar width, and container scroll bounds.
 */
export function computeAbsoluteHoverCardPosition(
  anchor: RectLike,
  rootRect: { left: number; top: number },
  rootScroll: { left: number; top: number },
  rootBounds: { clientWidth: number; clientHeight: number; scrollHeight: number },
  viewport: ViewportSize,
  cardSize: CardDimensions,
  topInset = 76,
): AbsoluteHoverPlacement {
  const margin = 12;
  const boundedViewport: ViewportSize = {
    width: Math.min(viewport.width, rootRect.left + rootBounds.clientWidth),
    height: Math.min(viewport.height, rootRect.top + rootBounds.clientHeight),
  };

  const vp = computeHoverCardPosition(anchor, boundedViewport, cardSize, topInset);
  const rawLeft = vp.left - rootRect.left + rootScroll.left;
  const rawTop = vp.top - rootRect.top + rootScroll.top;

  const maxLocalLeft = Math.max(margin, rootBounds.clientWidth - cardSize.width - margin);
  const left = Math.round(Math.min(maxLocalLeft, Math.max(margin, rawLeft)));

  const canClampBottom = rootBounds.scrollHeight > cardSize.height + 8;
  const maxLocalTop = canClampBottom
    ? Math.max(0, rootBounds.scrollHeight - cardSize.height - 8)
    : Math.max(0, rawTop);
  const top = Math.round(Math.min(maxLocalTop, Math.max(0, rawTop)));

  const cardViewportLeft = rootRect.left - rootScroll.left + left;
  const cardViewportTop = rootRect.top - rootScroll.top + top;
  const originX = Math.round(
    Math.max(16, Math.min(cardSize.width - 16, anchor.left + anchor.width / 2 - cardViewportLeft)),
  );
  const originY = Math.round(
    Math.max(16, Math.min(cardSize.height - 16, anchor.top + anchor.height / 2 - cardViewportTop)),
  );

  return {
    left,
    top,
    origin: `${originX}px ${originY}px`,
  };
}

/**
 * Converts a DOM WheelEvent delta across pixel (0), line (1), and page (2)
 * deltaMode units into CSS pixel offsets for manual scroll forwarding.
 */
export function normalizeWheelDelta(delta: number, deltaMode: number, pageSize: number): number {
  if (!Number.isFinite(delta) || delta === 0) return 0;
  if (deltaMode === 1) return delta * 32;
  if (deltaMode === 2) return delta * Math.max(120, Number.isFinite(pageSize) ? pageSize : 480);
  return delta;
}
