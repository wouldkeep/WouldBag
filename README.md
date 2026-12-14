# WouldBag · 本地研究工作台

WouldBag 用来把**项目、研究资料、笔记和任务**放在同一处。读完一篇论文，可以把原件归入项目、写下结论与出处，再把下一步实验拆成任务。普通操作走本机；你可以让助手协助筛选和整理，而不把资料交给云端模型。

**第一次用？**先看下面的三分钟流程。也可以把 [WouldBag 配置提示词](AGENT-SETUP-PROMPT.md) 交给你的 Agent，让它按最小权限带你配置、用合成数据验收。它不需要你的密码、令牌或正式资料。

- [产品导览](docs/product.html)：下载源码后双击查看，带界面图，不需要服务。
- [中文使用手册](nas/web/manual.html)：安装、工作区操作、四类 MCP 客户端、卸载与数据保留。
- [安全边界及问题报告](SECURITY.md) · [MIT 许可证](LICENSE) · [第三方依赖与许可](THIRD_PARTY.md)

![WouldBag 本机试用版：合成空工作台，左侧是项目、资料库、手册与设置；中间是项目概览。](nas/web/manual-images/win-guide-entry.png)

## 主要页面

| 在哪里 | 可以做什么 |
|---|---|
| 左侧 **「工作台」**、**「项目」** | 看研究项目和收件箱，从「新建项目」开始；项目里按总目标、阶段、工作包、任务安排研究。 |
| 顶部 **「导入资料」**，左侧 **「资料库」** | 导入合成 Markdown 或带文本层的 PDF；在资料库按项目、资料或笔记筛选，查看原件和信息。支持范围见手册。 |
| 右上 **「新建」→「笔记」**，项目工作包 **「新增任务」** | 笔记保留版本和引用；项目任务可标记和可逆归档。未保存的编辑在离开时会提示。 |
| 右下 **AI 助手 →「管理工作区」** | 选择一个项目，使用无模型费的本机助手预览或读取；新建、修改、归档等写入要在预览后由本机管理员确认。 |
| 左下 **「助手信任模式」**、**「权限与密钥」** | 最小权限是默认值；可按模型授权，降级会立即使旧操作预览失效。高信任不跨项目，不放开系统、云端、费用、密钥和外发。 |
| 左下 **「设置与系统」→「存储、备份与同步」** | 查看「备份与恢复状态」；完整备份与结构化 JSON 导出不是一回事。仅在独立空目录演练恢复，保留原库。 |
| 左下 **「使用手册 · MCP 接入」** | 离线阅读完整中文说明。首次设置还未完成时，可点「打开使用手册」。 |

## 三分钟试用

1. 用本机试用版打开空库，在「首次设置」保留「最小权限（推荐）」，建立独立的本机账户。
2. 在工作台点「新建项目」，命名为「样品演练」。点「导入资料」，选择一份不含私人信息的合成 Markdown，导入后点「查看资料库」。
3. 右上点「新建」→「笔记」，写一条「合成样品观察」，关联上一步项目，点「保存并提交」。打开项目或资料库的「笔记」重新读取它。想试助手时，只选这个项目和「本机操作助手（无模型费）」，先用「预览 / 读取」，不要启用真实外部账号。

## Windows 安装与源码运行

**Windows 试用预发布（0.2.8-review.4）**：[查看 Release](https://github.com/wouldkeep/WouldBag/releases/tag/v0.2.8-review.4) · [下载 Windows x64 EXE](https://github.com/wouldkeep/WouldBag/releases/download/v0.2.8-review.4/WouldBag-Setup-x64.exe) · [离线产品导览](https://github.com/wouldkeep/WouldBag/releases/download/v0.2.8-review.4/WouldBag-Product-Guide.html) · [离线中文手册](https://github.com/wouldkeep/WouldBag/releases/download/v0.2.8-review.4/WouldBag-Manual.zh-CN.html)。

> **未签名。**本次 Windows x64 预发布没有 Authenticode 签名；Windows SmartScreen、Smart App Control 或单位的安全策略可能警告或阻止。不要关闭或绕过安全控制。受管电脑或正式资料请等待可信签名版。 SHA-256 用于核对下载字节，不能证明发布者身份。[下载校验清单](https://github.com/wouldkeep/WouldBag/releases/download/v0.2.8-review.4/SHA256SUMS.txt)。
>
> EXE SHA-256：dbf58de2161c0166864963b15a2338934ae09f3f35adf7a37c62e7cc7ea7d923

需要 Windows x64、.NET Framework 4.8 或更新的 4.x、Microsoft Edge WebView2 Evergreen Runtime；Windows 11 x64 已实测。安装不需要管理员权限，不覆盖现有库；从「开始」打开「WouldBag 本机试用版」。卸载移除程序与入口，保留独立试用库。请只用不含敏感信息的合成数据试用。

**源码版**：需 Node.js 24（最低 24.13.0）、Python 3.11+ 和现代浏览器。在空白的开发副本中用普通权限：

~~~sh
python tools/prepare.py
npm test
npm start
~~~

第一步下载 6 个固定发行包，校验摘要，在本地生成审定的静态依赖，不运行依赖安装脚本。应用不需运行 npm install。打开终端显示的回环地址；不要绑定公网。结束时 Ctrl+C 停止服务，测试库留在本副本的 .runtime；不应提交、分发或替代备份。离线准备见 [资源锁](tools/assets.lock.json) 和 [Windows 构建说明](packaging/windows/README.md)。

## MCP 验证到哪里

- **Claude Code 2.1.346、Gemini CLI 0.73.0**：在隔离合成目录中配置本机 stdio，客户端显示 Connected。**DSH 0.2.2-rc.5**：独立本机配置实际发出 initialize 和 tools/list。演练仅使用合成只读 MCP，没有接入真实库或付费模型。
- **ChatGPT、Claude、Gemini 网页**：在 2026-12-14 核对了各自的远程 MCP 空白表单。没有新增连接器、做真实 OAuth 或验调用。**Claude Desktop**：核对了扩展管理以及 Local MCP servers → Edit config，未安装扩展、提交真实配置或实际调用。
- Windows 试用安装包**不提供连接真实库的 MCP 服务，也不是在线同步或远程代理产品**。公开手册只分发 WouldBag 自有界面图片，第三方产品留已核对的文字步骤及官方来源。不要把内部接口、真实资料或备份接上公开隧道。

## 隐私、恢复与反馈

试用库与已有安装分离；默认不启用外部模型，不提升费用上限，不复制或迁移原资料。不自动替你修改权限、发布内容、安装外部插件或删除数据。Windows 试用外壳只访问自己的本机回环，不提供生产 NAS 或生产库配对。源码版可在已停服务的独立试用目录执行：

~~~sh
node nas/cli.mjs backup --destination .runtime/checkpoint-1
node nas/cli.mjs verify-backup --source .runtime/checkpoint-1
node nas/cli.mjs clone-backup --source .runtime/checkpoint-1 --destination .runtime/recovery-1
~~~

目标应为不存在的新目录，恢复不覆盖正式库，也不会接续旧会话或待确认操作。导入覆盖 UTF-8 文本、Markdown、可提取文本的 PDF 以及 DOCX／XLSX／PPTX／CSV 的受限子集，未承诺所有文件或扫描 PDF 均可识别。普通文档上限 10 MiB，PDF 200 页，不支持 EPUB。

一般反馈可使用仓库的 [Issues](https://github.com/wouldkeep/WouldBag/issues)。请附系统与版本、合成复现步骤和预期现象，不要公开上传真实项目、日志原件、账户或凭据。报告敏感问题请先看 [安全说明](SECURITY.md)。

WouldBag 源码采用 [MIT](LICENSE)；第三方依赖使用各自许可并保留署名，见 [THIRD_PARTY.md](THIRD_PARTY.md)。本仓库不带编译产物、运行态数据、真实项目、外部服务凭据、NAS 镜像或旧历史。package.json 的 private 仅防误发到 npm，不影响 MIT 源码许可。
