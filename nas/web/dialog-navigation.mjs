// Modal chrome is separate from the scrollable view. A return restores one safe
// parent; a backdrop click dismisses the stack without touching the workspace.
const controls = 'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]';

export function watchBackdrop(surface, dismiss, panel = surface) {
  let press = null, release = null;
  function reset() { press = release = null; }
  function outside(e) {
    if (e.target !== surface) return false;
    const r = panel.getBoundingClientRect();
    return e.clientX < r.left || e.clientY < r.top || e.clientX >= r.right || e.clientY >= r.bottom;
  }
  surface.addEventListener('pointerdown', e => {
    reset();
    if (e.isPrimary && e.button === 0 && outside(e)) {
      press = { id: e.pointerId, x: e.clientX, y: e.clientY };
    }
  }, true);
  function moved(e) {
    return !press || e.pointerId !== press.id || Math.hypot(e.clientX - press.x, e.clientY - press.y) > 8;
  }
  surface.addEventListener('pointermove', e => { if (press && moved(e)) reset(); }, true);
  surface.addEventListener('pointerup', e => {
    const accept = !moved(e) && outside(e) && e.button === 0;
    reset();
    if (accept) release = e.timeStamp;
  }, true);
  // A previous dialog's close event and a field's blur scroll can arrive
  // after the next tap. Neither invalidates an already completed gesture.
  surface.addEventListener('close', () => { if (!surface.open) reset(); });
  surface.addEventListener('scroll', () => { if (press) reset(); }, {capture:true, passive:true});
  for (const type of ['wheel', 'pointercancel', 'dragstart', 'contextmenu']) {
    surface.addEventListener(type, reset, { capture: true, passive: true });
  }
  // Do not tear down the top layer on pointerdown/up: the click would land on
  // whatever was underneath. Keyboard-generated clicks are not backdrop taps.
  surface.addEventListener('click', e => {
    const accept = release !== null && e.timeStamp - release < 800 && e.detail > 0 &&
      e.button === 0 && !e.defaultPrevented && outside(e);
    reset();
    if (!accept) return;
    e.preventDefault();
    e.stopPropagation();
    dismiss();
  });
  return reset;
}

export function installDialogNavigation({ modal, history, run }) {
  const body = modal.querySelector('#dialog-body');
  const back = modal.querySelector('#dialog-back');
  const close = modal.querySelector('#dialog-close');
  const heading = modal.querySelector('#dialog-title');
  let frame, opener, returning = false, historyBusy = false;
  function busy() { return returning || historyBusy || frame?.pending > 0 || !!frame?.guard.busy?.(); }
  function sync() {
    const locked = busy() || !!frame?.guard.required;
    back.disabled = close.disabled = locked;
    modal.setAttribute('aria-busy', String(busy()));
  }
  function guard(options) { if (frame) { frame.guard = { ...frame.guard, ...options }; sync(); } }
  function dirty() { return !!(frame?.edited || frame?.guard.dirty?.()); }
  function mark(e) {
    const el = e.target;
    if (frame && el.matches('input:not([type="search"]), select, textarea, [contenteditable="true"]') &&
        !el.matches('[readonly],[disabled],[data-transient]')) frame.edited = true;
  }
  body.addEventListener('input', mark);
  body.addEventListener('change', mark);
  function mayLeave() {
    if (busy()) return false;
    const message = frame?.guard.warning;
    if (message) return window.confirm(message);
    if (dirty() && frame?.guard.draftSaved?.()) {
      return window.confirm('尚未提交，草稿已保存在本机。现在返回吗？');
    }
    return !dirty() || window.confirm('有尚未保存的修改。放弃修改并返回吗？');
  }
  async function exit(reason) {
    if (!modal.open || frame?.guard.required || close.disabled || back.disabled) return;
    if (reason === 'outside' && frame?.guard.protected) return;
    if (!mayLeave()) return;
    if (reason !== 'back') { modal.close(); return; }
    returning = true; sync();
    try {
      if (!await history.back()) modal.close();
    } finally {
      returning = false; sync();
      if (modal.open && !modal.contains(document.activeElement)) back.focus({ preventScroll: true });
    }
  }
  // Keep controls locked until a body action settles. Navigating to a new
  // screen gives it a fresh frame; an old completion cannot unlock that screen.
  function action(node, fn) {
    if (!modal.open || !body.contains(node)) return fn();
    const owner = frame;
    if (returning || historyBusy) return;
    // The operation's own explicit cancel remains available while dismissals are locked.
    if ((owner.pending || owner.guard.busy?.()) && !node.hasAttribute('data-dialog-interrupt')) return;
    const result = fn();
    if (result && typeof result.then === 'function' && owner === frame && modal.open) {
      owner.pending++;
      sync();
      return Promise.resolve(result).finally(() => {
        owner.pending--;
        if (frame === owner) sync();
      });
    }
    return result;
  }
  const resetGesture = watchBackdrop(modal, () => run(() => exit('outside')));
  modal.addEventListener('cancel', e => {
    if (e.defaultPrevented) return;
    e.preventDefault();
    run(() => exit('back'));
  });
  modal.addEventListener('keydown', e => {
    if (e.key === 'Escape' && (e.isComposing || e.repeat)) e.preventDefault();
  });
  modal.addEventListener('close', () => {
    if (modal.open) return;
    history.reset(); frame = null; sync();
    if (opener?.isConnected && !opener.closest('[hidden],[inert]') &&
        (document.activeElement === document.body || modal.contains(document.activeElement))) {
      opener.focus({ preventScroll: true });
    }
    opener = null;
    body.replaceChildren(); heading.textContent = heading.title = '';
  });
  function show(key, title, reopen, children, options = {}) {
    resetGesture();
    const nested = modal.open;
    if (!nested) {
      history.reset();
      const nav = document.querySelector('#nav-menu');
      if (nav?.getAttribute('aria-expanded') === 'true') {
        nav.click();
        nav.focus({ preventScroll: true });
      }
      opener = document.activeElement;
    } else if (frame) {
      frame.position.top = body.scrollTop;
      frame.position.index = [...body.querySelectorAll(controls)].indexOf(document.activeElement);
    }
    // Reopen callbacks retain only navigation coordinates, never field values or DOM nodes.
    const position = { top: 0, index: -1 };
    frame = { pending: 0, edited: false, guard: options, position };
    history.visit(key, title, reopen && (async () => {
      await reopen();
      if (!modal.open || history.currentKey !== key) return;
      body.scrollTop = position.top;
      const target = body.querySelectorAll(controls)[position.index];
      if (target) target.focus({ preventScroll: true });
    }));
    modal.dispatchEvent(new Event('wouldbag-dialog-change'));
    heading.textContent = heading.title = title;
    body.replaceChildren(...children.filter(x => x != null));
    sync();
    if (!nested) modal.showModal();
    else heading.focus({ preventScroll: true });
    modal.scrollTop = body.scrollTop = body.scrollLeft = 0;
  }
  close.onclick = () => run(() => exit('close'));
  return {
    show, exit, guard, dirty, mayLeave, action,
    saved() { if (frame) frame.edited = false; },
    historyBusy(value) { historyBusy = value; sync(); }
  };
}
