# WouldBag · 本机源码预览

WouldBag 把项目、资料、笔记与研究版本放在同一个工作区，保留来源、历史记录和审核边界。这个版本可在本机试用核心流程。它不连接已有资料库，不包含 Windows 安装程序、NAS 容器或在线同步站点。

## 从空目录开始

需要 Node.js 24（本次使用 24.13.0）、Python 3.11 和现代桌面浏览器。请用新检出的目录，使用普通用户权限。测试的临时目录宜用系统默认的短路径。在仓库根目录执行：

```sh
python tools/prepare.py
npm test
npm start
```

第一步下载 6 个固定发行包，核对包摘要，在本地生成和复核 78 个文件。它不会运行依赖的安装脚本。应用本身不需要运行 npm install。启动后按终端显示的回环地址打开，默认是 http://127.0.0.1:49723 。如端口占用，设置 WOULDBAG_REVIEW_PORT 为 0，让系统选取空闲端口，以终端输出为准。

1. 在首次设置页面创建**仅用于本次预览**的新账户，不要使用日常账号或密码。本机首次设置可留空管理员设置码。
2. 使用侧栏的「新建项目」添加一个合成项目，然后「新建」一条笔记，保存并提交。
3. 刷新页面，重新打开笔记核对正文。可用不含私人信息的 Markdown 或带文字层的 PDF 测试本地解析。
4. 在终端按 Ctrl+C 停止服务。预览数据保存在本目录的 .runtime 下，不要提交、打包或用作真实备份。

离线准备：把与 [资源锁](tools/assets.lock.json) 一致的 6 个压缩包按包名保存为 fflate.tgz、dompurify.tgz、katex.tgz、marked.tgz、pdfjs-dist.tgz、xlsx.tgz。执行 `python tools/prepare.py --cache <目录>`。仅检查已有文件用 `python tools/prepare.py --check`。如已有文件被改动，工具会停止，不会覆盖；移开旧目录后再重新准备。

## 备份和独立恢复演练

先停止本机服务。以下命令只操作当前预览库。目标必须是不存在的新目录：

```sh
node nas/cli.mjs backup --destination .runtime/checkpoint-1
node nas/cli.mjs verify-backup --source .runtime/checkpoint-1
node nas/cli.mjs clone-backup --source .runtime/checkpoint-1 --destination .runtime/recovery-1
```

恢复结果位于独立目录，不替换当前库。用户会话失效，独立恢复会重新分配工作区标识。

## 导入范围

此版本只处理本机资料，支持 UTF-8 文本与 Markdown、结构化文本、可提取文字层的 PDF，以及静态 DOCX / XLSX / PPTX / CSV 的受限子集。普通文档限 10 MiB，PDF 至多 200 页。不支持 EPUB。加密文档、流式 ZIP、宏、复杂或不兼容的 Office 包可能会被拒绝。请先用合成文件测试。

## 代码范围

- **nas/**：Node 服务、项目和研究版本、资料管理、备份恢复、权限以及 Windows 本地库辅助进程源码。
- **nas/web/**：现有浏览器工作台。**client/**：阅读与导入适配器。
- **nas/tests/**：使用合成数据的定向回归测试，包括 Windows 本地库切换、导入错误处理、权限、备份、RO-Crate 导出。完整桌面端专属功能仍需原生环境，不应从网页预览结果推断全部可用。
- **tools/**：只为本机预览准备和校验依赖。第三方软件及其通知见 [THIRD_PARTY.md](THIRD_PARTY.md)。

本次不提供 Tauri 安装包构建、NAS 镜像、机器级文件访问、设备所有者报表、配对站点、GPU 模型、设备专属任务执行器或自动任务注册。研究卡片仅使用通用字段，请勿导入已有生产库。不包含工作区、企业附件、旧运行目录、密钥、模型权重或旧版本历史。请先阅读[安全边界](SECURITY.md)。

## 许可

WouldBag 的项目源码采用 [MIT 许可证](LICENSE)。第三方组件按各自许可使用，参见[依赖及署名](THIRD_PARTY.md)。本仓库不包含准备步骤生成的依赖文件。package.json 的 private 标志用于防止误发布到 npm，不改变源码许可。
