const sources = new WeakMap();
const listeningDocuments = new WeakSet();

export async function copyMarkdownText(source) {
  try {
    await navigator.clipboard.writeText(source);
    return;
  } catch { /* Older WebViews can use a temporary selection instead. */ }
  const focus = document.activeElement;
  const selection = document.getSelection();
  const ranges = selection ? Array.from({length:selection.rangeCount}, (_, i) => selection.getRangeAt(i).cloneRange()) : [];
  const field = document.createElement('textarea');
  field.className = 'markdown-clipboard-buffer';
  field.tabIndex = -1;
  field.value = source;
  field.readOnly = true;
  document.body.append(field);
  try {
    field.focus({preventScroll:true});
    field.select();
    if (!document.execCommand('copy')) throw Error('剪贴板暂时不可用，请重试');
  } finally {
    field.remove();
    focus?.focus?.({preventScroll:true});
    selection?.removeAllRanges();
    for (const range of ranges) selection?.addRange(range);
  }
}

const block = value => value ? '\n\n' + value + '\n\n' : '';
const children = node => Array.from(node.childNodes, asMarkdown).join('');
function backtickCount(text) {
  let longest = 0;
  for (const match of text.matchAll(/\x60+/g)) longest = Math.max(longest, match[0].length);
  return longest;
}
const linkTarget = value => /[\s()<>]/.test(value) ? '<' + value.replace(/[<>]/g, char => encodeURIComponent(char)) + '>' : value;

function markdownTable(table) {
  const rows = Array.from(table.querySelectorAll('tr'), row =>
    Array.from(row.cells, cell => children(cell).trim().replace(/\n/g, ' ')));
  const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
  if (!width) return '';
  const line = row => '| ' + Array.from({length:width}, (_, index) => row[index] ?? '').join(' | ') + ' |';
  const header = table.querySelector('th') ? rows.shift() : [];
  return block([line(header), line(Array(width).fill('---')), ...rows.map(line)].join('\n'));
}

function markdownList(list) {
  const ordered = list.localName === 'ol';
  const start = Number(list.getAttribute('start') || '1');
  const validStart = Number.isSafeInteger(start) ? start : 1;
  const items = Array.from(list.children).filter(child => child.localName === 'li');
  return block(items.map((item, index) => {
    const marker = ordered ? validStart + index + '. ' : '- ';
    const [first = '', ...rest] = children(item).trim().split('\n');
    return marker + first + (rest.length ? '\n' + rest.map(line => line ? ' '.repeat(marker.length) + line : '').join('\n') : '');
  }).join('\n'));
}

function asMarkdown(node) {
  if (node.nodeType === 3) return node.data.replace(/[\\\x60*_~[\]<>|]/g, '\\$&');
  if (node.nodeType !== 1) return children(node);
  if (node.dataset?.markdownMath) return node.dataset.markdownMath;
  const tag = node.localName;
  if (tag === 'pre') {
    const value = node.textContent;
    const band = '\x60'.repeat(Math.max(3, backtickCount(value) + 1));
    const language = node.querySelector('code')?.className.match(/\blanguage-([\w+-]+)/)?.[1] || '';
    return block(band + language + '\n' + value.replace(/\n$/, '') + '\n' + band);
  }
  if (tag === 'code') {
    const value = node.textContent.replace(/\r?\n/g, ' ');
    const delimiter = '\x60'.repeat(backtickCount(value) + 1);
    const pad = /^[\s\x60]|[\s\x60]$/.test(value) ? ' ' : '';
    return delimiter + pad + value + pad + delimiter;
  }
  if (tag === 'table') return markdownTable(node);
  if (tag === 'ul' || tag === 'ol') return markdownList(node);
  if (tag === 'br') return '  \n';
  if (tag === 'hr') return block('---');
  const content = children(node);
  if (/^h[1-6]$/.test(tag)) return block('#'.repeat(Number(tag[1])) + ' ' + content.trim());
  if (tag === 'p') return block(content.trim());
  if (tag === 'strong' || tag === 'b') return '**' + content + '**';
  if (tag === 'em' || tag === 'i') return '*' + content + '*';
  if (tag === 'del' || tag === 's') return '~~' + content + '~~';
  if (tag === 'blockquote') return block(content.trim().split('\n').map(line => '> ' + line).join('\n'));
  if (tag === 'a' && node.dataset.markdownHref) return '[' + content + '](' + linkTarget(node.dataset.markdownHref) + ')';
  return content;
}

export function selectedMarkdown(target, range) {
  if (!target.contains(range.startContainer) || !target.contains(range.endContainer)) return null;
  let selected = range.cloneContents();
  let ancestor = range.commonAncestorContainer;
  if (ancestor.nodeType !== 1) ancestor = ancestor.parentElement;
  while (ancestor && ancestor !== target) {
    const wrapper = ancestor.cloneNode(false);
    wrapper.append(selected);
    selected = wrapper;
    ancestor = ancestor.parentElement;
  }
  return asMarkdown(selected).trim();
}

export function bindMarkdownCopy(target, source) {
  sources.set(target, source);
  const owner = target.ownerDocument;
  if (listeningDocuments.has(owner)) return;
  listeningDocuments.add(owner);
  owner.addEventListener('copy', event => {
    if (owner.activeElement?.closest('input,textarea,[contenteditable]')) return;
    const selection = owner.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed || !event.clipboardData) return;
    const range = selection.getRangeAt(0);
    let preview = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
    while (preview && !sources.has(preview)) preview = preview.parentElement;
    if (!preview || !preview.contains(range.endContainer)) return;
    const full = owner.createRange();
    full.selectNodeContents(preview);
    const entireDocument = range.compareBoundaryPoints(Range.START_TO_START, full) === 0 &&
      range.compareBoundaryPoints(Range.END_TO_END, full) === 0;
    const markdown = entireDocument ? sources.get(preview) : selectedMarkdown(preview, range);
    if (markdown == null) return;
    event.clipboardData.setData('text/plain', markdown);
    event.preventDefault();
  });
}
