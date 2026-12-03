/**
 * Converts a #RGB or #RRGGBB hex color (e.g., AniList coverImage.color) into
 * an HSL hue in [0, 359]. Returns null if invalid or nearly achromatic.
 */
export function hexToHue(hex?: string | null): number | null {
  if (typeof hex !== 'string') return null;
  const cleaned = hex.trim();
  const match = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(cleaned);
  if (!match) return null;
  let raw = match[1];
  if (raw.length === 3) {
    raw = raw[0] + raw[0] + raw[1] + raw[1] + raw[2] + raw[2];
  }
  const r = parseInt(raw.slice(0, 2), 16) / 255;
  const g = parseInt(raw.slice(2, 4), 16) / 255;
  const b = parseInt(raw.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  const light = (max + min) / 2;
  if (delta < 0.08 || light < 0.1 || light > 0.92) return null;

  let hue = 0;
  if (max === r) hue = ((g - b) / delta) % 6;
  else if (max === g) hue = (b - r) / delta + 2;
  else hue = (r - g) / delta + 4;
  hue = (hue * 60 + 360) % 360;
  return Math.round(hue) % 360;
}
