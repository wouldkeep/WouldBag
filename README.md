# WouldBag · 本地研究工作台

把研究项目、资料、带版本的笔记和任务留在同一个本机工作台。第一次打开可用合成示例和 **8 个可重看的教程模块**，不用登录外部平台，也不需要开模型或接 MCP。

**v0.2.9-review.4 双平台试用预发布** · [发布页](https://github.com/wouldkeep/WouldBag/releases/tag/v0.2.9-review.4) · [离线产品导览](https://github.com/wouldkeep/WouldBag/releases/download/v0.2.9-review.4/WouldBag-Product-Guide.zh-CN.html) · [Agent 配置提示词](AGENT-SETUP-PROMPT.md)

| 运行方式 | 下载与阅读 | 已实测范围 |
| --- | --- | --- |
| Windows x64 | [安装包 EXE](https://github.com/wouldkeep/WouldBag/releases/download/v0.2.9-review.4/WouldBag-Practice-Setup-x64.exe) · [离线中文手册](https://github.com/wouldkeep/WouldBag/releases/download/v0.2.9-review.4/WouldBag-Windows-Manual.zh-CN.html) | Windows 11 x64，隔离安装、WebView2 启动、编号文件练习和卸载保留数据；用安装包中实际随附的程序复核导入、PDF、备份和项目任务。 |
| Linux x86_64 | [试用包 tar.gz](https://github.com/wouldkeep/WouldBag/releases/download/v0.2.9-review.4/WouldBag-Linux-x86_64-0.2.9-review.4.tar.gz) · [离线中文手册](https://github.com/wouldkeep/WouldBag/releases/download/v0.2.9-review.4/WouldBag-Linux-Manual.zh-CN.html) | Debian 13 x86_64，实际 Chromium Headless Shell 渲染验证。未证实实体桌面、原生文件选择器及系统自动编号，也未验证 Ubuntu、WSL、ARM。 |

[下载两个平台的 SHA-256 清单](https://github.com/wouldkeep/WouldBag/releases/download/v0.2.9-review.4/SHA256SUMS.txt)。每个安装包用各自那一行校验，不要拿 R3 的清单核对 R4。哈希只能核对文件，不证明发布者。

**Windows 本预发布没有 Authenticode 签名。** 如果 Windows SmartScreen、Smart App Control 或单位安全策略警告或拦截，请停下，不要关闭或绕过防护。需要 .NET Framework 4.8 或更新的 4.x 和 [Microsoft Edge WebView2 Evergreen Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/#download)。

**Linux** 为系统 [Chromium](https://packages.debian.org/trixie/amd64/chromium) 打开独立应用窗口，不是原生 Linux 控件版。包内含 Node.js，不含 Chromium；还需要图形桌面、基本 GNU 工具与 util-linux 的 flock。把压缩包和校验清单放一起，用 `sha256sum -c --ignore-missing SHA256SUMS.txt` 核对，再解压进入文件夹运行 `./install.sh`，不使用 sudo。若无法启动，先在桌面终端运行 `chromium --version`，再从解压目录运行 `./run-wouldbag` 查看提示。不要关闭 Chromium 沙箱。

## 第一次用，从这里开始

1. **新建本机账号**，保持「最小权限（推荐）」。新试用库会启动教程，可跳过、暂缓或在「设置与系统」按模块重看。
2. 首页点「打开示例项目」看合成资料、带版本的笔记和任务。也可以做一次可选的「入门动手练习」：新建项目、导入合成文件、搜索、手动保存关联笔记。完整的浏览器编号副本如 `wouldbag-practice (1).txt` 不必改名；改过内容或未下载完成会被拒绝。
3. 正常工作时，在「项目脉络」新增阶段、工作包和任务；用「导入资料」复制本机 Markdown、PDF 等支持的文件，不会删除源文件。PDF 可阅读，不会调用外部问答。
4. 右下助手的「管理工作区」可读取选定项目，写入仍受权限和确认限制。「本机审核与草稿」可导入已有的本机计划文本或文件，先预览、提交再由你批准，不连接 ChatGPT。
5. 「设置与系统 → 备份与导出」显示真实的本机备份位置。完整备份与 JSON 导出不同；内建隔离恢复检查不等于在另一台设备恢复成功。卸载两种试用版都会保留独立试用数据，不迁移正式库或 R3。

也可以把 [Agent 配置提示词](AGENT-SETUP-PROMPT.md) 交给 Agent，配合对应系统的离线手册做本机最小配置。**不要**把正式资料、账号口令或令牌交给 Agent。

## 能力和隐私边界

试用版不提供外部 Agent 调度、云模型对话、正式 MCP 工作区连接、ChatGPT 云端草稿、.wblibrary 直接移交或 NAS 同步。不要开放本机端口或配置公网转发。旧版手册中对外部客户端入口的描述不代表 R4 试用包已经连接。公开图片均为 WouldBag 自有界面与合成资料；此处没有任何私人项目或第三方客户端截图。

## 源码与构建

- 两版使用同一个已公开的 R3 软件基线，加上各自纳入源码树的 R4 打包转换。[Windows 构建](packaging/windows/README.md) · [Linux 构建与输入验证](packaging/linux/README.md)。一般的 `npm start` 是**基础源码的开发入口**，不自动应用 R4 安装包的隔离和界面转换，也不等于安装版。
- [Windows GitHub Actions](https://github.com/wouldkeep/WouldBag/actions/workflows/windows-build.yml) 从审查过的固定公开标签产出未签名 EXE、SHA-256 和来源记录。CI 归档不是 Release，不能替代原发布包的校验清单。
- 只做源码开发时，使用 Node.js 24（最低 24.13.0），在独立干净开发副本中先运行 `python tools/prepare.py`，再 `npm test` 和 `npm start`。若下载上游依赖遇到 HTTP 403，可从可信来源取得与 [资源锁](tools/assets.lock.json) 一致的六份归档，再用 `python tools/prepare.py --cache CACHE_DIR` 和 `python tools/prepare.py --check`。不要换不可信镜像、改哈希或放宽校验。
- [MIT 许可证](LICENSE) · [第三方归属](THIRD_PARTY.md) · [安全反馈](SECURITY.md)。在 [Issues](https://github.com/wouldkeep/WouldBag/issues) 分享系统和版本、合成复现和预期现象，不要附真实库、私有路径、日志原件或密钥。

旧 [v0.2.9-review.3](https://github.com/wouldkeep/WouldBag/releases/tag/v0.2.9-review.3) 和 [v0.2.8-review.4](https://github.com/wouldkeep/WouldBag/releases/tag/v0.2.8-review.4) 仍可查看。
