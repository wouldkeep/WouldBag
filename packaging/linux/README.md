# Linux x86_64：R4 安装试用包的构建来源

R4 Linux 安装包使用公开的 [WouldBag R3 基线](https://github.com/wouldkeep/WouldBag/tree/deddcb479ee03d140c1ab8d16d254a3ba8bf36d6)，再应用本目录中的 `candidate-r4/isolated_trial.py`、Linux 启动、安装卸载、应用菜单、手册与图片。不是把 Windows EXE 改名，也不依赖内部工作区。构建器会检查 R3 提交及树摘要。Git 历史只保留源码；下载包在 R4 GitHub Releases。

另开一处**空的构建目录**，把本目录的 `candidate-r4` 整体复制过去，在该目录运行以下 Git 命令创建只读输入快照。构建过程不需要给公网开端口、不安装系统依赖、不用账号或正式库：

~~~sh
git clone --branch v0.2.9-review.3 --single-branch https://github.com/wouldkeep/WouldBag.git src
git -C src rev-parse HEAD
mkdir cache evidence
~~~

提交必须是 `deddcb479ee03d140c1ab8d16d254a3ba8bf36d6`。此做法保留 R3 精确输入，避免拿带其他平台改动的当前主分支直接冒充打包输入。

## 冻结输入

- Python 3.11+，本次使用 Pillow 与 fontTools。六份 JavaScript 归档按 [R3 发布资源锁](https://github.com/wouldkeep/WouldBag/blob/v0.2.9-review.3/tools/assets.lock.json) 放在 `cache/`（`fflate.tgz`、`marked.tgz`、`dompurify.tgz`、`katex.tgz`、`pdfjs-dist.tgz`、`xlsx.tgz`）。保持原摘要；不执行依赖安装脚本。
- 从 [Node.js 官方发行目录](https://nodejs.org/dist/v24.24.0/) 取得 `node-v24.24.0-linux-x64.tar.xz`、`SHASUMS256.txt` 与分离签名。压缩包放在 `cache/`；校验文件及签名在构建目录内分别保存为 `cache/node-shasums.txt` 与 `cache/node-shasums.txt.sig`。包 SHA-256：`e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17`。
- 获取 [Node.js 官方发布公钥](https://github.com/nodejs/release-keys) 中的 `keys/5BE8A3F6C8A5C01D106C0AD820B1A390B168D356.asc`，保存为 `cache/node-release-keys/keys/5BE8A3F6C8A5C01D106C0AD820B1A390B168D356.asc`。核对官方列出的完整指纹。使用独立临时 GnuPG 目录导入公钥并确认签名有效，保留验证命令的状态输出到 `evidence/node-verification.txt`，不要手写替代验证记录。
- 取 [SIL 官方 OFL](https://openfontlicense.org/documents/OFL.txt) 到 `cache/SIL-OFL.txt`，SHA-256：`1d361a8f8e8ce6e68457dcd93fb56e162e6baa3bbb7e7573a290d44399f6b57e`。

~~~sh
mkdir -m 700 verify-gnupg
gpg --homedir "$PWD/verify-gnupg" --batch --import cache/node-release-keys/keys/5BE8A3F6C8A5C01D106C0AD820B1A390B168D356.asc
gpg --homedir "$PWD/verify-gnupg" --batch --status-fd 1 --verify cache/node-shasums.txt.sig cache/node-shasums.txt > evidence/node-verification.txt
python src/tools/prepare.py --cache "$PWD/cache"
python src/tools/prepare.py --check
python -B candidate-r4/build_linux.py out
~~~

只有签名和冻结摘要均吻合才继续。`out` 必须尚不存在，并位于独立构建目录内。构建器生成压缩包、离线手册和校验清单，既不安装也不发布。我们用清单复核发布包，并在两个构建端对实际候选作过字节比对；不承诺任意 Python、zlib、归档工具或环境均产生相同压缩字节。

## 试用边界和许可

Linux 通过系统 Chromium 的隔离应用窗口显示本机界面，浏览器和系统库不随包分发。安装和卸载只作用当前普通账户；固定本机访问范围，退出不暴露服务器，卸载保留试用数据。外部 Agent/MCP、云模型和 NAS 禁用。Debian 13 x86_64 的 Chromium Headless Shell 已验收，实体桌面、原生文件选择器、原生下载碰撞处理、Ubuntu、WSL、ARM 未验证。

只重分发 Node.js 的 x64 可执行文件及其合并许可，不带 npm/corepack。网页依赖保留原许可，PDF 只带 Adobe CMaps，不带可选 Foxit 或 Liberation 字体；KaTeX 字体保留 SIL OFL 和声明。内置图片为 WouldBag 自有合成演示。项目源码采用 [MIT](../../LICENSE)，依赖不受项目 MIT 重新授权。

