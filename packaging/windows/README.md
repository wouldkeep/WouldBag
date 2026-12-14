# Windows x64 本机试用安装器：开发者构建

这套包装源码使用 Windows x64 的 .NET Framework 4.x C# 编译器、WinForms 和 WebView2 SDK。它生成隔离试用版，不是生产迁移或 NAS 客户端。普通账户可运行；安装与预览不要求管理员权限。已安装的 .NET Framework 4.8+ 与 Microsoft Edge WebView2 Evergreen Runtime 是运行前置条件，不随本包重新分发。Git 源码历史不包含可执行文件、签名证书或生产数据。发布页中另有明确标注的 Windows x64 未签名试用预发布。

## 输入与可重复验证

在干净 Git 签出、独立工作目录中准备。安装器脚本不联网、不安装工具链、不签名或发布。需要 Python 3.11+（维护测试时使用 fontTools 4.62.1）、Windows x64、系统 .NET Framework x64 编译器。

1. 用仓库的 **tools/prepare.py** 准备并核对网页依赖；将锁定的 6 个上游压缩包放在独立缓存（也可按工具说明离线提供）。它们不会进入 Git。
2. 从 [Node.js 官方发行目录](https://nodejs.org/download/release/v24.24.0/)取得 **node-v24.24.0-win-x64.zip**，SHA-256 为 **97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc**。比较官方 SHA 文件，并核对 ZIP 内 x64 node.exe 的 OpenJS Foundation Authenticode 签名。
3. 从 [NuGet 官方包页](https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.4370.26)取得 **Microsoft.Web.WebView2 1.0.4370.26** nupkg，SHA-256 为 **1c0dacac84b70109b3fd42f90c53a0ba942abc3a87590d7a4e0ccd86e4a06cf4**。用 NuGet 的签名验证命令核对 Microsoft 作者与仓库签名。
4. 从 [SIL 官方许可原文](https://openfontlicense.org/open-font-license-official-text/)取得完整 OFL 1.1 许可纯文本；这个构建的固定版本 SHA-256 是 **1d361a8f8e8ce6e68457dcd93fb56e162e6baa3bbb7e7573a290d44399f6b57e**（SIL 官方 [OFL.txt](https://openfontlicense.org/documents/OFL.txt)）。不必接受不明镜像或放宽校验。
5. 以下命令使用占位名，替换为对应本机位置。OUTPUT_DIR 必须是尚不存在的独立目录，不能位于源码树内。

~~~text
python tools/prepare.py --cache CACHE_DIR
python packaging/windows/build.py --cache CACHE_DIR --node-zip NODE_X64_ZIP --sdk-nupkg WEBVIEW2_NUPKG --ofl OFL_TXT --out OUTPUT_DIR
~~~

发布输入由 Git 文件清单限定，另加入经过哈希比对、按许可挑选的运行依赖。安装包只包含 Node 可执行文件与原 3 份 WebView2 SDK 文件，不含 npm 或 WebView2 Runtime 安装器。PDF.js 保留原始 Adobe CMaps；不分发旧 Foxit 或 Liberation 标准字体文件。KaTeX 字体保留 OFL 和保留字体名称。详见 [项目第三方说明](../../THIRD_PARTY.md) 和输出安装包的 notices。

## 隔离与签名

输出的安装程序默认不是公开发行件。只能用合成工作区验收，不覆盖同名安装。解释器只绑定回环，工作台访问由原生应用内的临时能力限制，试用包拒绝启用云模型和生产接入。卸载只删除专属程序入口，保留独立试用数据。

可信签名的正式发行需要已授权且可公开显示的项目发行者、公开可信的 Authenticode 证书及 RFC 3161 的 SHA-256 时间戳。正式签名后再独立验证发行者、签名链、时间戳、解包清单和哈希。构建时生成的哈希不是签名，签名会改变文件字节；不要以自签名或信任根变更来代替公开可信签名。参见 [Microsoft SignTool](https://learn.microsoft.com/windows/win32/seccrypto/signtool)。签名后也不能保证 SmartScreen 不提示。

### R4 公开预发布

当前 Windows x64 安装包用本目录的脚本与 isolated_trial.py 应用 R4 本机试用界面和边界。源树包含完整的安装器及转换代码；Linux 另见同级 linux 目录的独立配方。公开 EXE 是经独立测试的未签名候选，不要以普通源码开发服务冒充安装版。不同 C# 编译环境的二进制字节可能不同，不作跨环境逐字节重建承诺。切勿改变签名或终端防护要求。
