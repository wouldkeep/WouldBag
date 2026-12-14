/**
 * WouldBag Pluggable Assistant Avatar Registry & Lifecycle Host
 *
 * Strictly decouples AI Assistant Core (state machine, chat, tasks, quick actions)
 * from visual Avatar Renderers / Adapters:
 *   - Default built-in: 'line' (Minimal 2D LineAvatar)
 *   - Future extensible: 'companion' (2D portrait, layered PNG, SVG, Sprite, Live2D, Rive, Blender/WebGL 3D)
 *
 * Adapter Contract:
 *   registerAssistantAvatar(id, {
 *     id,
 *     name,
 *     kind: 'svg-line' | 'image-2d' | 'sprite' | 'live2d' | 'rive' | 'webgl-3d' | 'custom',
 *     capabilities?: { pointerTracking?: boolean, frameless?: boolean, surfaces?: string[], reducedMotion?: boolean },
 *     create(context) {
 *       return {
 *         mount(container, payload) { ... },  // sync or Promise<void>
 *         update(payload) { ... },            // sync or Promise<void>
 *         destroy() { ... },                  // release DOM, RAF, WebGL/Live2D/Rive resources
 *       };
 *     }
 *   })
 */

export const DEFAULT_ASSISTANT_AVATAR = 'hexagram';
export const ASSISTANT_AVATAR_STORAGE_KEY = 'wouldbag-assistant-avatar-v2';
export const ASSISTANT_AVATAR_CHANGE_EVENT = 'wouldbag-assistant-avatar-changed';

export const ASSISTANT_AVATAR_STATES = Object.freeze([
  'idle',
  'hover',
  'active',
  'thinking',
  'streaming',
  'waiting',
  'completed',
  'error',
]);

function normalizeState(state) {
  return ASSISTANT_AVATAR_STATES.includes(state) ? state : 'idle';
}

function normalizeDescriptor(id, entry) {
  if (typeof id !== 'string' || !id.trim()) {
    throw new Error('Assistant avatar id must be a non-empty string.');
  }
  const cleanId = id.trim();
  if (typeof entry === 'function') {
    return {
      id: cleanId,
      name: cleanId,
      kind: 'custom',
      capabilities: {},
      create: entry,
    };
  }
  if (!entry || typeof entry.create !== 'function') {
    throw new Error(`Assistant avatar "${cleanId}" must provide a create(context) factory.`);
  }
  return {
    id: cleanId,
    name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : cleanId,
    kind: typeof entry.kind === 'string' && entry.kind.trim() ? entry.kind.trim() : 'custom',
    capabilities: { ...(entry.capabilities || {}) },
    create: entry.create,
  };
}

export function createAvatarRegistry({ storage, win } = {}) {
  const adapters = new Map();
  const activeHosts = new Set();
  let runtimeAvatarId = '';

  function getStorage() {
    if (storage !== undefined) return storage;
    try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch { return null; }
  }

  function getWindow() {
    if (win !== undefined) return win;
    return typeof window !== 'undefined' ? window : null;
  }

  function register(id, descriptorOrFactory) {
    const descriptor = normalizeDescriptor(id, descriptorOrFactory);
    adapters.set(descriptor.id, descriptor);
    return descriptor;
  }

  function unregister(id, { force = false } = {}) {
    if (id === DEFAULT_ASSISTANT_AVATAR && !force) return false;
    const existed = adapters.delete(id);
    if (existed) {
      for (const host of activeHosts) {
        if (host.getActiveAvatarId() === id || host.getRequestedAvatarId() === id) {
          host.switchAvatar(DEFAULT_ASSISTANT_AVATAR).catch(() => {});
        }
      }
    }
    return existed;
  }

  function get(id) {
    return adapters.get(id) || null;
  }

  function has(id) {
    return adapters.has(id);
  }

  function list() {
    return [...adapters.values()].map(({ id, name, kind, capabilities }) => ({
      id, name, kind, capabilities: { ...capabilities },
    }));
  }

  function getPreference() {
    if (runtimeAvatarId) return runtimeAvatarId;
    const store = getStorage();
    try {
      const saved = store?.getItem?.(ASSISTANT_AVATAR_STORAGE_KEY);
      if (typeof saved === 'string' && saved.trim()) return saved.trim();
    } catch {}
    return DEFAULT_ASSISTANT_AVATAR;
  }

  function setPreference(id) {
    const next = typeof id === 'string' && id.trim() ? id.trim() : DEFAULT_ASSISTANT_AVATAR;
    runtimeAvatarId = next;
    const store = getStorage();
    try { store?.setItem?.(ASSISTANT_AVATAR_STORAGE_KEY, next); } catch {}
    return next;
  }

  async function use(id, { persist = true } = {}) {
    const next = persist ? setPreference(id) : (typeof id === 'string' && id.trim() ? id.trim() : DEFAULT_ASSISTANT_AVATAR);
    runtimeAvatarId = next;
    const targetWin = getWindow();
    if (targetWin && typeof targetWin.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      targetWin.dispatchEvent(new CustomEvent(ASSISTANT_AVATAR_CHANGE_EVENT, { detail: { avatarId: next } }));
    }
    await Promise.all([...activeHosts].map(host => host.switchAvatar(next).catch(() => {})));
    return next;
  }

  function trackHost(host) {
    activeHosts.add(host);
    return () => activeHosts.delete(host);
  }

  return {
    register,
    unregister,
    get,
    has,
    list,
    getPreference,
    setPreference,
    use,
    trackHost,
    getActiveHostCount: () => activeHosts.size,
  };
}

export const defaultAvatarRegistry = createAvatarRegistry();

export const registerAssistantAvatar = (id, descriptorOrFactory) =>
  defaultAvatarRegistry.register(id, descriptorOrFactory);
export const unregisterAssistantAvatar = (id, options) =>
  defaultAvatarRegistry.unregister(id, options);
export const listAssistantAvatars = () => defaultAvatarRegistry.list();
export const hasAssistantAvatar = id => defaultAvatarRegistry.has(id);
export const getAssistantAvatarPreference = () => defaultAvatarRegistry.getPreference();
export const setAssistantAvatarPreference = id => defaultAvatarRegistry.setPreference(id);
export const useAssistantAvatar = (id, options) => defaultAvatarRegistry.use(id, options);

function readEnvironment(doc, win) {
  const root = doc?.documentElement;
  const theme = root?.dataset?.theme === 'dark' ? 'dark' : 'light';
  let reducedMotion = false;
  try {
    reducedMotion = Boolean(win?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
  } catch {}
  let accentColor = theme === 'dark' ? '#5eb8c9' : '#1d5d6b';
  let inkColor = theme === 'dark' ? '#e8eceb' : '#1f2428';
  try {
    if (root && typeof win?.getComputedStyle === 'function') {
      const style = win.getComputedStyle(root);
      const cssAccent = style.getPropertyValue('--wb-accent')?.trim();
      const cssInk = style.getPropertyValue('--wb-ink')?.trim();
      if (cssAccent) accentColor = cssAccent;
      if (cssInk) inkColor = cssInk;
    }
  } catch {}
  return { theme, reducedMotion, accentColor, inkColor };
}

function clearContainer(el) {
  if (!el) return;
  if (typeof el.replaceChildren === 'function') {
    el.replaceChildren();
    return;
  }
  while (el.firstChild) el.removeChild(el.firstChild);
}

/**
 * Mounts and manages a pluggable Avatar Renderer inside `container`.
 * Handles theme/motion observation, pointer relay, async mounting,
 * runtime switching, lifecycle cleanup, and automatic fallback to `fallbackId`.
 */
export function createAssistantAvatarHost({
  container,
  surface = 'dock',
  size = 40,
  avatarId,
  fallbackId = DEFAULT_ASSISTANT_AVATAR,
  registry = defaultAvatarRegistry,
  initialState = 'idle',
  onFallback,
  onAvatarChange,
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null,
} = {}) {
  if (!container) throw new Error('createAssistantAvatarHost requires a container element.');

  let destroyed = false;
  let mountSeq = 0;
  let requestedAvatarId = avatarId || registry.getPreference() || fallbackId;
  let activeAvatarId = '';
  let activeDescriptor = null;
  let activeRenderer = null;
  let activeStage = null;
  let fallbackActive = false;

  const env = readEnvironment(doc, win);
  let state = normalizeState(initialState);
  let currentSize = Number(size) || 40;
  let interaction = { hovered: false, pressed: false, focused: false, panelOpen: false };
  let pointer = { x: 0, y: 0, inside: false };
  let meta = { pendingCount: 0, contextTitle: '', contextKind: '', hasError: false };

  function buildPayload() {
    return {
      state,
      theme: env.theme,
      size: currentSize,
      surface,
      reducedMotion: env.reducedMotion,
      accentColor: env.accentColor,
      inkColor: env.inkColor,
      interaction: { ...interaction },
      pointer: { ...pointer },
      meta: { ...meta },
    };
  }

  function syncContainerAttributes() {
    if (!container?.dataset) return;
    container.dataset.avatarSurface = surface;
    container.dataset.avatarState = state;
    container.dataset.avatarTheme = env.theme;
    container.dataset.avatarId = activeAvatarId || requestedAvatarId;
    container.dataset.avatarKind = activeDescriptor?.kind || 'custom';
    container.dataset.avatarFallback = fallbackActive ? 'true' : 'false';
    if (activeDescriptor?.capabilities?.frameless) {
      container.dataset.avatarFrameless = 'true';
    } else {
      delete container.dataset.avatarFrameless;
    }
  }

  function safeDestroyRenderer(renderer) {
    if (!renderer) return;
    try {
      const res = renderer.destroy?.();
      if (res && typeof res.catch === 'function') res.catch(() => {});
    } catch {}
  }

  function detachNode(node) {
    if (!node) return;
    if (typeof node.remove === 'function') node.remove();
    else if (node.parentNode && typeof node.parentNode.removeChild === 'function') {
      node.parentNode.removeChild(node);
    }
  }

  async function mountDescriptor(descriptor, seq, isFallbackAttempt) {
    const context = {
      id: descriptor.id,
      surface,
      doc,
      win,
      getPayload: buildPayload,
    };
    const instance = await Promise.resolve(descriptor.create(context));
    if (!instance || typeof instance.mount !== 'function') {
      throw new Error(`Avatar adapter "${descriptor.id}" did not return a valid renderer with mount().`);
    }
    if (destroyed || seq !== mountSeq) {
      safeDestroyRenderer(instance);
      return false;
    }

    const stage = doc?.createElement ? doc.createElement('span') : null;
    if (stage) {
      stage.className = 'assistant-avatar-stage';
      container.appendChild(stage);
    }
    const targetMount = stage || container;

    try {
      await Promise.resolve(instance.mount(targetMount, buildPayload()));
    } catch (err) {
      safeDestroyRenderer(instance);
      detachNode(stage);
      throw err;
    }

    if (destroyed || seq !== mountSeq) {
      safeDestroyRenderer(instance);
      detachNode(stage);
      return false;
    }

    activeRenderer = instance;
    activeStage = stage;
    activeDescriptor = descriptor;
    activeAvatarId = descriptor.id;
    fallbackActive = isFallbackAttempt;
    syncContainerAttributes();
    onAvatarChange?.({
      requestedId: requestedAvatarId,
      activeId: activeAvatarId,
      descriptor: {
        id: descriptor.id,
        name: descriptor.name,
        kind: descriptor.kind,
        capabilities: { ...descriptor.capabilities },
      },
      fallback: fallbackActive,
    });
    return true;
  }

  async function switchAvatar(nextId) {
    if (destroyed) return false;
    const seq = ++mountSeq;
    requestedAvatarId = typeof nextId === 'string' && nextId.trim() ? nextId.trim() : fallbackId;

    // Teardown previous renderer & stage cleanly before mounting next
    const prev = activeRenderer;
    const prevStage = activeStage;
    activeRenderer = null;
    activeStage = null;
    activeDescriptor = null;
    safeDestroyRenderer(prev);
    detachNode(prevStage);
    if (!prevStage) clearContainer(container);

    const primary = registry.get(requestedAvatarId);
    if (primary) {
      try {
        return await mountDescriptor(primary, seq, false);
      } catch (error) {
        if (destroyed || seq !== mountSeq) return false;
        onFallback?.({ requestedId: requestedAvatarId, fallbackId, reason: 'mount-error', error });
        if (requestedAvatarId === fallbackId) return false;
      }
    } else {
      onFallback?.({ requestedId: requestedAvatarId, fallbackId, reason: 'not-registered', error: null });
    }

    const fallbackDescriptor = registry.get(fallbackId);
    if (!fallbackDescriptor) return false;
    try {
      return await mountDescriptor(fallbackDescriptor, seq, requestedAvatarId !== fallbackId);
    } catch (error) {
      onFallback?.({ requestedId: fallbackId, fallbackId, reason: 'fallback-failed', error });
      return false;
    }
  }

  function pushUpdate() {
    if (destroyed) return;
    syncContainerAttributes();
    if (!activeRenderer || typeof activeRenderer.update !== 'function') return;
    try {
      const result = activeRenderer.update(buildPayload());
      if (result && typeof result.catch === 'function') {
        result.catch(error => handleUpdateFailure(error));
      }
    } catch (error) {
      handleUpdateFailure(error);
    }
  }

  function handleUpdateFailure(error) {
    if (destroyed) return;
    const failedId = activeAvatarId;
    if (failedId && failedId !== fallbackId) {
      onFallback?.({ requestedId: failedId, fallbackId, reason: 'update-error', error });
      const seq = ++mountSeq;
      const prev = activeRenderer;
      const prevStage = activeStage;
      activeRenderer = null;
      activeStage = null;
      activeDescriptor = null;
      safeDestroyRenderer(prev);
      detachNode(prevStage);
      if (!prevStage) clearContainer(container);
      const fb = registry.get(fallbackId);
      if (fb) mountDescriptor(fb, seq, true).catch(() => {});
    }
  }

  function refreshEnvironment() {
    const next = readEnvironment(doc, win);
    if (
      next.theme === env.theme &&
      next.reducedMotion === env.reducedMotion &&
      next.accentColor === env.accentColor &&
      next.inkColor === env.inkColor
    ) {
      return;
    }
    Object.assign(env, next);
    pushUpdate();
  }

  // Observe theme changes on <html>
  let themeObserver = null;
  if (doc?.documentElement && typeof win?.MutationObserver === 'function') {
    themeObserver = new win.MutationObserver(() => refreshEnvironment());
    themeObserver.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style'] });
  }

  // Observe prefers-reduced-motion changes
  let motionQuery = null;
  const onMotionChange = () => refreshEnvironment();
  try {
    motionQuery = win?.matchMedia?.('(prefers-reduced-motion: reduce)') || null;
    motionQuery?.addEventListener?.('change', onMotionChange);
  } catch {}

  // Observe pointer movement for expressive avatars (e.g. gaze/tilt for LineAvatar or future Companion)
  const onPointerMove = event => {
    if (destroyed || typeof container.getBoundingClientRect !== 'function') return;
    const rect = container.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const nx = Math.max(-1, Math.min(1, ((event.clientX - rect.left) / rect.width) * 2 - 1));
    const ny = Math.max(-1, Math.min(1, ((event.clientY - rect.top) / rect.height) * 2 - 1));
    pointer = { x: Number(nx.toFixed(3)), y: Number(ny.toFixed(3)), inside: true };
    pushUpdate();
  };
  const onPointerLeave = () => {
    if (!pointer.inside && pointer.x === 0 && pointer.y === 0) return;
    pointer = { x: 0, y: 0, inside: false };
    pushUpdate();
  };
  const onPointerDown = () => {
    if (interaction.pressed) return;
    interaction = { ...interaction, pressed: true };
    pushUpdate();
  };
  const onPointerUp = () => {
    if (!interaction.pressed) return;
    interaction = { ...interaction, pressed: false };
    pushUpdate();
  };

  if (typeof container.addEventListener === 'function') {
    container.addEventListener('pointermove', onPointerMove);
    container.addEventListener('pointerleave', onPointerLeave);
    container.addEventListener('pointerdown', onPointerDown);
    container.addEventListener('pointerup', onPointerUp);
    container.addEventListener('pointercancel', onPointerUp);
  }

  const host = {
    updateState(nextState, nextMeta) {
      state = normalizeState(nextState);
      if (nextMeta && typeof nextMeta === 'object') {
        meta = { ...meta, ...nextMeta };
      }
      pushUpdate();
    },
    setInteraction(patch) {
      if (!patch || typeof patch !== 'object') return;
      interaction = { ...interaction, ...patch };
      pushUpdate();
    },
    setPointer(nextPointer) {
      if (!nextPointer || typeof nextPointer !== 'object') return;
      pointer = { ...pointer, ...nextPointer };
      pushUpdate();
    },
    setSize(nextSize) {
      const parsed = Number(nextSize);
      if (!Number.isFinite(parsed) || parsed <= 0 || parsed === currentSize) return;
      currentSize = parsed;
      pushUpdate();
    },
    switchAvatar,
    refreshEnvironment,
    getActiveAvatarId: () => activeAvatarId,
    getRequestedAvatarId: () => requestedAvatarId,
    getActiveDescriptor: () => activeDescriptor ? {
      id: activeDescriptor.id,
      name: activeDescriptor.name,
      kind: activeDescriptor.kind,
      capabilities: { ...activeDescriptor.capabilities },
    } : null,
    isFallbackActive: () => fallbackActive,
    getPayload: buildPayload,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      ++mountSeq;
      untrack();
      themeObserver?.disconnect?.();
      motionQuery?.removeEventListener?.('change', onMotionChange);
      if (typeof container.removeEventListener === 'function') {
        container.removeEventListener('pointermove', onPointerMove);
        container.removeEventListener('pointerleave', onPointerLeave);
        container.removeEventListener('pointerdown', onPointerDown);
        container.removeEventListener('pointerup', onPointerUp);
        container.removeEventListener('pointercancel', onPointerUp);
      }
      safeDestroyRenderer(activeRenderer);
      activeRenderer = null;
      activeDescriptor = null;
      clearContainer(container);
    },
  };

  const untrack = registry.trackHost(host);
  const ready = switchAvatar(requestedAvatarId);
  host.ready = ready;
  return host;
}

/**
 * Exposes a clean, stable browser extension/developer bridge so external plugins
 * or future Companion character modules can register and switch avatars at runtime
 * without touching Assistant Core.
 */
if (typeof window !== 'undefined' && !window.WouldbagAssistantAvatars) {
  window.WouldbagAssistantAvatars = Object.freeze({
    defaultId: DEFAULT_ASSISTANT_AVATAR,
    states: ASSISTANT_AVATAR_STATES,
    register: registerAssistantAvatar,
    unregister: unregisterAssistantAvatar,
    list: listAssistantAvatars,
    has: hasAssistantAvatar,
    current: getAssistantAvatarPreference,
    use: useAssistantAvatar,
    createHost: createAssistantAvatarHost,
  });
}
