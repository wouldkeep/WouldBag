const CACHE='wouldbag-source-7';
const SHELL=['/dialog-navigation.mjs','/navigation-history.mjs','/design-system.css','/motion.css','/assistant-avatar-host.mjs','/avatars/hexagram-avatar.mjs','/avatars/line-avatar.mjs','/command-palette-ui.mjs','/knowledge-matrix-ui.mjs','/projects-hub-ui.mjs','/ai-hub-ui.mjs','/settings-hub-ui.mjs','/cloud-drive-ui.mjs','/ai-settings-ui.mjs','/assistant-request.mjs','/assistant-ui.mjs','/assistant.css','/chat-import-ui.mjs','/daily-source-presets.mjs','/tag-limit.mjs','/idea-ui.mjs','/idea-model.mjs','/idea.css','/runtime-status-ui.mjs','/build-info.mjs','/local-handoff-ui.mjs','/deliveries-ui.mjs','/workspace-identity.mjs','/research-ui.mjs','/','/index.html','/app.css','/app.mjs','/office-preview.mjs','/markdown-preview.mjs','/importer/vendor/dompurify-3.4.17/purify.min.js','/importer/vendor/katex-0.19.0/katex.min.js','/importer/vendor/katex-0.19.0/katex.min.css','/workspace-layout.mjs','/importer/office-document.mjs','/importer/office-worker.js','/importer/archive-check.js','/importer/vendor/xlsx-0.20.3.min.js','/relations-ui.mjs','/workspace-ui.mjs','/color-input.mjs','/management.mjs','/management-ui.mjs','/storage.mjs','/client-data.mjs','/saved-login.mjs','/legacy/library.js','/importer/local-reader.mjs','/icon.svg'];
SHELL.push('/welcome-guide.mjs','/welcome-model.mjs','/welcome-guide.css','/practice-ui.mjs','/practice-model.mjs');
SHELL.push('/managed-import-outcome.mjs','/backup-status-ui.mjs','/classification-ui.mjs','/classification.css','/appearance.css','/appearance-tokens.mjs','/studio.css','/studio-ui.mjs','/icons.mjs','/appearance-ui.mjs','/appearance-model.mjs','/annotation-editor.mjs','/annotation-links-ui.mjs','/entries-pages.mjs','/import-policy.mjs');
SHELL.push('/hypothesis-states.mjs','/backlog-ui.mjs','/backlog-editor.mjs','/backlog-acceptance-ui.mjs','/backlog-model.mjs','/backlog.css');
SHELL.push('/import-data-formats.mjs');
SHELL.push('/entry-filters.mjs','/entry-filters-ui.mjs');
SHELL.push('/chatgpt-plan-ui.mjs','/paper-question.mjs');
SHELL.push('/project-key-vault-ui.mjs','/model-call-receipt.mjs','/credential-forms.mjs','/credential-templates.mjs');
SHELL.push('/backlog-structure.mjs','/backlog-report.mjs','/backlog-tools-ui.mjs','/backlog-search-ui.mjs');
SHELL.push('/project-package-ui.mjs','/ro-crate-ui.mjs');
SHELL.push('/mcp-import-ui.mjs');
SHELL.push('/chat-plan-packet.mjs');
SHELL.push('/library-transfer-format.mjs','/library-transfer-ui.mjs');
SHELL.push('/nas-bridge-format.mjs');
SHELL.push('/document-file-names.mjs');
SHELL.push('/office-editor-ui.mjs');
SHELL.push('/markdown-copy.mjs','/importer/vendor/marked-18.1.1.umd.js');
SHELL.push('/paper-reader.mjs','/importer/vendor/pdfjs-6.4.299/pdf.min.mjs','/importer/vendor/pdfjs-6.4.299/pdf.worker.min.mjs','/importer/vendor/pdfjs-6.4.299/pdf-resources.js');
self.addEventListener('install',event=>event.waitUntil(caches.open(CACHE).then(c=>c.addAll(SHELL)).then(()=>self.skipWaiting())));
self.addEventListener('activate',event=>event.waitUntil(self.clients.claim()));
self.addEventListener('fetch',event=>{
  const url=new URL(event.request.url);
  if(event.request.method!=='GET'||url.origin!==self.location.origin||!SHELL.includes(url.pathname))return;
  event.respondWith(fetch(event.request).then(response=>{
    if(response.ok){const copy=response.clone();event.waitUntil(caches.open(CACHE).then(c=>c.put(event.request,copy)));}
    return response;
  }).catch(()=>caches.open(CACHE).then(c=>c.match(event.request))));
});
