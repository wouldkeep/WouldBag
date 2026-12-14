// Each visit retains a way to reopen a view. DOM nodes, form data and credentials
// never enter history. Non-replayable views can still return to their parent.
export function createNavigationHistory(onChange = () => {}, { collapseAncestors = false } = {}) {
  const entries = [];
  let current = null, pending = false, generation = 0;
  function update() { onChange(entries.at(-1)?.label || '', pending); }
  function visit(key, label, reopen) {
    const same = current?.key === key;
    if (!same) {
      const ancestor = collapseAncestors ? entries.findLastIndex(item => item.key === key) : -1;
      if (ancestor >= 0) entries.splice(ancestor);
      else if (current?.reopen) {
        entries.push(current);
        if (entries.length > 80) entries.shift();
      }
    }
    current = { key, label, reopen };
    update();
  }
  async function back() {
    if (!entries.length || pending) return false;
    const old = current, target = entries.pop(), ticket = generation;
    current = target;
    pending = true;
    update();
    try { await target.reopen(); return true; }
    catch (error) {
      if (ticket === generation && current?.key === target.key) {
        entries.push(target);
        current = old;
      }
      throw error;
    } finally {
      if (ticket === generation) { pending = false; update(); }
    }
  }
  function reset() { generation++; entries.length = 0; current = null; pending = false; update(); }
  return { visit, back, reset, get currentKey() { return current?.key; } };
}

export function dialogPage(dialog, key, title, reopen, ...children) {
  if (dialog.page) return dialog.page(key, title, reopen, ...children);
  return dialog(title, ...children);
}
