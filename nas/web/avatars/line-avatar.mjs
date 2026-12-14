/**
 * WouldBag Default Minimal 2D Line Avatar ("极简线稿 · 智纹", id: "line")
 *
 * Pure 2D monoline SVG emblem — uniform stroke weight, rounded caps/joins,
 * zero 3D sphere, zero glass gradients, zero radial glow blobs.
 * Expresses all 8 genuine assistant states through stroke geometry:
 *   - idle: serene open arches + subtle breathing central inquiry ribbon + dual focus nodes
 *   - hover: arches gently open wider, accent glides onto ribbon, focus nodes follow pointer subtly
 *   - active: arches connect into a complete attentive frame, central line settles calmly
 *   - thinking: SVG stroke-dashoffset line-drawing trace connecting across the inquiry ribbon
 *   - streaming: 3 local rhythmic writing strokes pulsing in place
 *   - waiting: top-right opens to cradle a calm amber ring-and-dot indicator
 *   - completed: single-stroke emerald checkmark draws smoothly across the center
 *   - error: arches visibly split apart with a crisp diagonal fracture mark & broken center line
 */

import { registerAssistantAvatar } from '../assistant-avatar-host.mjs';

const SVG_NS = 'http://www.w3.org/2000/svg';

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

export function createLineAvatarRenderer({ doc = typeof document !== 'undefined' ? document : null } = {}) {
  let rootEl = null;
  let nodesGroup = null;

  function buildDom() {
    if (!doc || typeof doc.createElementNS !== 'function') {
      return null;
    }

    // 1. Open scholarly arches (top + bottom) — separate in idle/hover, join in active, split apart in error
    const archTop = makeSvg(doc, 'path', {
      class: 'la-stroke la-arch-top',
      d: 'M 10.5 18.5 C 12.5 9.8, 35.5 9.8, 37.5 18.5',
    });
    const archBottom = makeSvg(doc, 'path', {
      class: 'la-stroke la-arch-bottom',
      d: 'M 10.5 29.5 C 12.5 38.2, 35.5 38.2, 37.5 29.5',
    });

    // Side connectors (draw in smoothly on `active` to form a unified frame, and trace during `thinking`)
    const sideLeft = makeSvg(doc, 'path', {
      class: 'la-stroke la-connector la-connector-left',
      d: 'M 10.5 18.5 C 9.2 22, 9.2 26, 10.5 29.5',
    });
    const sideRight = makeSvg(doc, 'path', {
      class: 'la-stroke la-connector la-connector-right',
      d: 'M 37.5 18.5 C 38.8 22, 38.8 26, 37.5 29.5',
    });

    // 2. Central inquiry ribbon wave (graceful flowing S-curve representing dialogue & insight)
    const ribbon = makeSvg(doc, 'path', {
      class: 'la-stroke la-ribbon',
      d: 'M 15 24 C 18.2 18.4, 21.8 18.4, 24 24 C 26.2 29.6, 29.8 29.6, 33 24',
    });

    // Active / Thinking tracing overlay along the exact ribbon path
    const ribbonFlow = makeSvg(doc, 'path', {
      class: 'la-stroke la-ribbon-flow',
      d: 'M 15 24 C 18.2 18.4, 21.8 18.4, 24 24 C 26.2 29.6, 29.8 29.6, 33 24',
    });

    // 3. Subtle dual focus nodes (minimal sentient poise, tracks pointer softly when hovering)
    const nodeLeft = makeSvg(doc, 'circle', {
      class: 'la-node la-node-left',
      cx: 19.2,
      cy: 24,
      r: 1.55,
    });
    const nodeRight = makeSvg(doc, 'circle', {
      class: 'la-node la-node-right',
      cx: 28.8,
      cy: 24,
      r: 1.55,
    });
    nodesGroup = makeSvg(doc, 'g', { class: 'la-nodes' }, nodeLeft, nodeRight);

    // 4. Streaming local writing strokes (3 crisp vertical rhythm strokes)
    const streamGroup = makeSvg(doc, 'g', { class: 'la-stream' },
      makeSvg(doc, 'line', { class: 'la-stroke la-stream-bar la-stream-1', x1: 18, y1: 20.5, x2: 18, y2: 27.5 }),
      makeSvg(doc, 'line', { class: 'la-stroke la-stream-bar la-stream-2', x1: 24, y1: 17.8, x2: 24, y2: 30.2 }),
      makeSvg(doc, 'line', { class: 'la-stroke la-stream-bar la-stream-3', x1: 30, y1: 20.5, x2: 30, y2: 27.5 }));

    // 5. Waiting indicator (refined hollow ring + core dot crowning the top arch, clear of corner badge)
    const waitGroup = makeSvg(doc, 'g', { class: 'la-wait' },
      makeSvg(doc, 'circle', { class: 'la-wait-ring', cx: 24, cy: 11.2, r: 3.7 }),
      makeSvg(doc, 'circle', { class: 'la-wait-dot', cx: 24, cy: 11.2, r: 1.4 }));

    // 6. Completed single-stroke checkmark
    const checkPath = makeSvg(doc, 'path', {
      class: 'la-stroke la-check',
      d: 'M 17 24.4 L 22 29.2 L 31.6 19',
    });

    // 7. Error fracture geometry (broken center stroke + crisp slash interruption)
    const errorGroup = makeSvg(doc, 'g', { class: 'la-error' },
      makeSvg(doc, 'path', { class: 'la-stroke la-error-seg', d: 'M 14.5 24 L 20.4 24' }),
      makeSvg(doc, 'path', { class: 'la-stroke la-error-seg', d: 'M 27.6 24 L 33.5 24' }),
      makeSvg(doc, 'path', { class: 'la-stroke la-error-break', d: 'M 26.2 19.6 L 21.8 28.4' }));

    return makeSvg(doc, 'svg', {
      class: 'la-svg',
      viewBox: '0 0 48 48',
      fill: 'none',
      'aria-hidden': 'true',
      focusable: 'false',
    }, archTop, archBottom, sideLeft, sideRight, ribbon, ribbonFlow, nodesGroup, streamGroup, waitGroup, checkPath, errorGroup);
  }

  function applyPayload(payload) {
    if (!rootEl || !payload) return;
    rootEl.dataset.state = payload.state;
    rootEl.dataset.theme = payload.theme;
    rootEl.dataset.surface = payload.surface;
    rootEl.dataset.reducedMotion = payload.reducedMotion ? 'true' : 'false';

    if (rootEl.style) {
      rootEl.style.setProperty('--la-size', `${payload.size}px`);
      if (payload.accentColor) rootEl.style.setProperty('--la-accent', payload.accentColor);
      if (payload.inkColor) rootEl.style.setProperty('--la-ink', payload.inkColor);

      // Subtle pointer responsiveness (suppressed under reducedMotion or error/completed)
      const allowTrack = !payload.reducedMotion && payload.pointer?.inside && !['error', 'completed'].includes(payload.state);
      const dx = allowTrack ? (payload.pointer.x * 1.4).toFixed(2) : '0';
      const dy = allowTrack ? (payload.pointer.y * 1.1).toFixed(2) : '0';
      rootEl.style.setProperty('--la-look-x', `${dx}px`);
      rootEl.style.setProperty('--la-look-y', `${dy}px`);
    }
  }

  return {
    mount(container, initialPayload) {
      rootEl = buildDom();
      if (!rootEl) {
        // Minimal fallback for headless/non-SVG DOM mocks
        rootEl = doc.createElement('span');
        rootEl.className = 'la-svg';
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
      nodesGroup = null;
    },
  };
}

export const LINE_AVATAR_DESCRIPTOR = Object.freeze({
  id: 'line',
  name: '极简线稿',
  kind: 'svg-line',
  capabilities: Object.freeze({
    pointerTracking: true,
    frameless: false,
    surfaces: Object.freeze(['dock', 'header']),
    reducedMotion: true,
  }),
  create: createLineAvatarRenderer,
});

export function registerLineAvatar(registry) {
  if (registry && typeof registry.register === 'function') {
    return registry.register(LINE_AVATAR_DESCRIPTOR.id, LINE_AVATAR_DESCRIPTOR);
  }
  return registerAssistantAvatar(LINE_AVATAR_DESCRIPTOR.id, LINE_AVATAR_DESCRIPTOR);
}

// Auto-register default 'line' renderer on module import
registerLineAvatar();
