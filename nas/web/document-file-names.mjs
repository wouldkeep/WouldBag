const escape = name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const extensions = 'pdf|md|markdown|txt|csv|tsv|jsonl?|ndjson|log|toml|ini|xlsx?|docx?|pptx?|epub|png|jpe?g|webp|gif|tiff?|bmp|svg|mp4|mp3|wav|blend|glb|gltf|fbx|stl|obj|zip|7z|rar|mph|mat|npz|npy|tex|ipynb|ya?ml';

export function documentFileMatcher(names) {
  // Prefer the full registered name, including Unicode, spaces and compound extensions.
  const known = [...new Set(names)].sort((a, b) => b.length - a.length).map(escape);
  const unregistered = `[a-z0-9_][a-z0-9_.~+-]{0,153}\\.(?:${extensions})`;
  const quoted = `(?<=[《「“\"])[^》」”\"\\r\\n/\\\\]{1,180}\\.(?:${extensions})(?=[》」”\"])`;
  return new RegExp(`(?<![\\p{Script=Latin}\\p{N}_.~%+-])(?:${[...known, quoted, unregistered].join('|')})(?![\\p{Script=Latin}\\p{N}_~-]|\\.[a-z0-9])`, 'giu');
}

export function linkDocumentFileNames(root, matcher, open, bindFile) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const pending = [];
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.parentElement?.closest('a,button,pre,.math-block,.math-inline,textarea,[contenteditable="true"]')) pending.push(node);
  }
  for (const node of pending) {
    const text = node.textContent;
    const matches = [...text.matchAll(matcher)];
    if (!matches.length) continue;
    const fragment = document.createDocumentFragment();
    let offset = 0;
    for (const match of matches) {
      const name = match[0];
      fragment.append(document.createTextNode(text.slice(offset, match.index)));
      const link = document.createElement('a');
      link.href = '#';
      link.className = 'document-file-link';
      link.title = '按文件名打开资料库原件';
      link.textContent = name;
      link.addEventListener('click', event => { event.preventDefault(); open(name); });
      bindFile?.(link, name);
      fragment.append(link);
      offset = match.index + name.length;
    }
    fragment.append(document.createTextNode(text.slice(offset)));
    node.replaceWith(fragment);
  }
}
