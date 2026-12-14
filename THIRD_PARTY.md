# Dependency and provenance notes

This source release does not vendor package archives, binary assets, fonts, build caches, Node.js, Python, vendor scripts or an installed runtime. The [MIT license](LICENSE) for the project source does not replace any upstream license. A locally generated resource map is not an original upstream file; preserve all applicable notices for its underlying resources.

The [asset lock](tools/assets.lock.json) lists each upstream location, archive digest, selected package member and resulting SHA-256. The setup tool verifies archives before decoding, reads only selected members and does not run package scripts. These third-party components have their own terms:

| Package | Local use and notices |
| --- | --- |
| fflate 0.8.3 | ZIP support. MIT, retain fflate-LICENSE. |
| Marked 18.1.1 | Markdown parsing. MIT, retain the entire marked-LICENSE, including the separate Markdown notice, its disclaimer and non-endorsement terms. Uses the upstream UMD build rather than a separately transpiled copy. |
| DOMPurify 3.4.17 | Markdown sanitization. Apache-2.0 OR MPL-2.0. Preserve the embedded MIT regenerator notice and applicable supplemental terms. |
| KaTeX 0.19.0 | Formula preview. Distribution code under MIT. The 60 unmodified font files contain separate SIL OFL 1.1 notices and reserved names. |
| pdfjs-dist 6.4.299 | PDF processing. Apache-2.0 for the modules, separate CMap and standard-font notices. The installer generates an offline map from 168 CMaps and 14 font resources. See LICENSE, LICENSE_CMAPS, LICENSE_FOXIT and LICENSE_LIBERATION in the local PDF.js directory. The Adobe CMaps and PDFium/Foxit fonts have distinct BSD-style terms. Liberation fonts have separate GPLv2 terms and font exceptions; do not assume the document embedding exception covers software redistribution. |
| SheetJS CE 0.20.3 | Spreadsheet support. Apache-2.0, retain xlsx-0.20.3-LICENSE. |

Check package-specific notices in client/importer/vendor after preparation. The generated directory is local only. Do not distribute it as a bundle: a complete license and attribution review of any intended artifact, including additional font, embedded notice and corresponding-source obligations, is not part of this source release. Node.js, Python, system fonts and any optional office conversion software are user-provided, not bundled.
