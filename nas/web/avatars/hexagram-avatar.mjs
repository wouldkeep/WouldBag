/**
 * WouldBag Default Hexagram 2D Line Avatar ("织棱六芒 · Woven Interlace", id: "hexagram")
 *
 * Pure 2D monoline SVG emblem built from two rounded-vertex triangles with
 * authentic alternating over/under weave gaps at all 6 intersections.
 * Zero 3D sphere, zero glass gradients, zero heavy glow.
 *
 * Expresses all 8 genuine Assistant Core states:
 *   - idle: serene woven hexagram (ink upward triad + accent downward triad) with gentle breath
 *   - hover: subtle counter-twist & axial opening; central focus dot softly follows pointer
 *   - active: inner hexagonal bridge closes smoothly into a unified attentive chamber
 *   - thinking: dual-triad stroke-dashoffset trace flows continuously along both woven triangles
 *   - streaming: 3 crisp local writing strokes pulse rhythmically inside the open center chamber
 *   - waiting: warm amber hollow-ring beacon crowns the upper apex clear of corner badge
 *   - completed: lower triad softens while a single emerald checkmark draws once across center
 *   - error: upward & downward triads separate & tilt apart with a crisp terracotta break slash
 */

import { registerAssistantAvatar } from '../assistant-avatar-host.mjs';

const SVG_NS = 'http://www.w3.org/2000/svg';

// Alternating over/under woven paths (48x48 viewBox):
// Upward triad passes OVER at P1(top-left), P3(mid-right), P5(bot-left) and gaps UNDER at P2, P4, P6
const UP_WEAVE_PATH = [
  'M 15.6 21.0 L 22.8 8.5 Q 24 6.4 25.2 8.5 L 27.6 12.6',
  'M 30.6 17.8 L 38.0 30.7 Q 39.2 32.8 36.8 32.8 L 32.0 32.8',
  'M 26.2 32.8 L 11.2 32.8 Q 8.8 32.8 10.0 30.7 L 12.4 26.5',
].join(' ');

// Downward triad passes OVER at P2(top-right), P4(bot-right), P6(mid-left) and gaps UNDER at P1, P3, P5
const DN_WEAVE_PATH = [
  'M 21.8 15.2 L 36.8 15.2 Q 39.2 15.2 38.0 17.3 L 35.6 21.5',
  'M 32.6 26.6 L 25.2 39.5 Q 24 41.6 22.8 39.5 L 20.4 35.4',
  'M 17.4 30.2 L 10.0 17.3 Q 8.8 15.2 11.2 15.2 L 16.0 15.2',
].join(' ');

const UP_TRACE_PATH = 'M 24 6.8 L 38.8 32.5 L 9.2 32.5 Z';
const DN_TRACE_PATH = 'M 24 41.2 L 9.2 15.5 L 38.8 15.5 Z';
const INNER_HEX_PATH = 'M 24 14.8 L 32.0 19.4 L 32.0 28.6 L 24 33.2 L 16.0 28.6 L 16.0 19.4 Z';

function makeSvg(doc, tag, attrs = {}, ...children) {
  const el = doc.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  for (const child of children) {
    if (child) el.appendChild(child);
  }
  return el;
}

export function createHexagramAvatarRenderer({ doc = typeof document !== 'undefined' ? document : null } = {}) {
  let rootEl = null;

  function buildDom() {
    if (!doc || typeof doc.createElementNS !== 'function') {
      return null;
    }

    const body = makeSvg(doc, 'g', { class: 'hx-origin hx-idle-breathe' },
      makeSvg(doc, 'path', { class: 'hx-s hx-origin hx-tri-b hx-accent', d: DN_WEAVE_PATH }),
      makeSvg(doc, 'path', { class: 'hx-s hx-origin hx-tri-a', d: UP_WEAVE_PATH }),
      makeSvg(doc, 'path', { class: 'hx-s hx-lock-ring', d: INNER_HEX_PATH }),
      makeSvg(doc, 'path', { class: 'hx-s hx-flow-path hx-flow-a', d: UP_TRACE_PATH }),
      makeSvg(doc, 'path', { class: 'hx-s hx-flow-path hx-flow-b', d: DN_TRACE_PATH }),
      makeSvg(doc, 'g', { class: 'hx-look hx-core-hide' },
        makeSvg(doc, 'circle', { class: 'hx-fill-accent hx-core-dot hx-origin', cx: 24, cy: 24, r: 2.2 })));

    const stream = makeSvg(doc, 'g', { class: 'hx-stream-g' },
      makeSvg(doc, 'line', { class: 'hx-stream-bar hx-sb-1', x1: 20, y1: 21.2, x2: 20, y2: 26.8 }),
      makeSvg(doc, 'line', { class: 'hx-stream-bar hx-sb-2', x1: 24, y1: 19.2, x2: 24, y2: 28.8 }),
      makeSvg(doc, 'line', { class: 'hx-stream-bar hx-sb-3', x1: 28, y1: 21.2, x2: 28, y2: 26.8 }));

    const wait = makeSvg(doc, 'g', { class: 'hx-wait-g' },
      makeSvg(doc, 'circle', { class: 'hx-wait-ring', cx: 24, cy: 7.4, r: 3.4 }),
      makeSvg(doc, 'circle', { class: 'hx-wait-dot', cx: 24, cy: 7.4, r: 1.3 }));

    const check = makeSvg(doc, 'path', {
      class: 'hx-check',
      d: 'M 18.2 24.4 L 22.2 28.4 L 30.2 19.8',
    });

    const slash = makeSvg(doc, 'path', {
      class: 'hx-err-slash',
      d: 'M 20 28 L 28 20',
    });

    return makeSvg(doc, 'svg', {
      class: 'hx-svg',
      viewBox: '0 0 48 48',
      fill: 'none',
      'aria-hidden': 'true',
      focusable: 'false',
    }, body, stream, wait, check, slash);
  }

  function applyPayload(payload) {
    if (!rootEl || !payload) return;
    rootEl.dataset.state = payload.state;
    rootEl.dataset.theme = payload.theme;
    rootEl.dataset.surface = payload.surface;
    rootEl.dataset.reducedMotion = payload.reducedMotion ? 'true' : 'false';

    if (rootEl.style) {
      rootEl.style.setProperty('--hx-size', `${payload.size}px`);
      const allowTrack = !payload.reducedMotion && payload.pointer?.inside && !['error', 'completed'].includes(payload.state);
      const dx = allowTrack ? (payload.pointer.x * 1.6).toFixed(2) : '0';
      const dy = allowTrack ? (payload.pointer.y * 1.3).toFixed(2) : '0';
      rootEl.style.setProperty('--hx-look-x', `${dx}px`);
      rootEl.style.setProperty('--hx-look-y', `${dy}px`);
    }
  }

  return {
    mount(container, initialPayload) {
      rootEl = buildDom();
      if (!rootEl) {
        rootEl = doc.createElement('span');
        rootEl.className = 'hx-svg';
      }
      applyPayload(initialPayload);
      container.appendChild(rootEl);
    },
    update(payload) {
      applyPayload(payload);
    },
    destroy() {
      if (rootEl?.parentNode) rootEl.parentNode.removeChild(rootEl);
      rootEl = null;
    },
  };
}

export const HEXAGRAM_AVATAR_DESCRIPTOR = Object.freeze({
  id: 'hexagram',
  name: '织棱六芒',
  kind: 'svg-line',
  capabilities: Object.freeze({
    pointerTracking: true,
    frameless: false,
    surfaces: Object.freeze(['dock', 'header']),
    reducedMotion: true,
  }),
  create: createHexagramAvatarRenderer,
});

export function registerHexagramAvatar(registry) {
  if (registry && typeof registry.register === 'function') {
    return registry.register(HEXAGRAM_AVATAR_DESCRIPTOR.id, HEXAGRAM_AVATAR_DESCRIPTOR);
  }
  return registerAssistantAvatar(HEXAGRAM_AVATAR_DESCRIPTOR.id, HEXAGRAM_AVATAR_DESCRIPTOR);
}

// Auto-register default 'hexagram' renderer on module import
registerHexagramAvatar();
