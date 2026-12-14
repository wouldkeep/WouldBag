// CSS input helpers for the browser workspace and local service.
export function isHexColor(input) {
  return typeof input === 'string' && input.length === 7 && /^#[a-f0-9]{6}$/i.test(input);
}

export function cleanRange(input, min, max, fallback) {
  if (typeof input !== 'number' && (typeof input !== 'string' || input.trim() === '')) return fallback;
  const value = Number(input);
  if (!Number.isFinite(value)) return fallback;
  return Math.round(Math.max(min, Math.min(max, value)));
}

export function themeValues(input, defaults) {
  const theme = { shade: cleanRange(input.shade, 0, 72, defaults.shade) };
  for (const field of ['backgroundColor', 'textColor', 'panelColor']) {
    theme[field] = isHexColor(input[field]) ? input[field] : defaults[field];
  }
  return theme;
}

export function hexToRgba(hex, alpha) {
  if (!isHexColor(hex) || !Number.isFinite(alpha)) throw new TypeError('Invalid theme color');
  const n = Number.parseInt(hex.substring(1), 16);
  const channels = [n >>> 16, (n >>> 8) & 255, n & 255, Math.max(0, Math.min(1, alpha))];
  return 'rgba(' + channels.join(', ') + ')';
}
