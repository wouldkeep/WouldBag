#!/bin/sh
set -eu
umask 077
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
. "$here/common.sh"
chrome=$(command -v chromium) || die '未找到系统 Chromium。请用 Debian 官方软件源，或请管理员安装。'
[ -x "$chrome" ] && "$chrome" --version >/dev/null 2>&1 || die 'Chromium 未正常安装或无法启动。'
command -v flock >/dev/null || die '缺少 Debian 的 flock（util-linux）。'
"$here/runtime/node" --version >/dev/null || die '本机 glibc 或 C++ 运行库不支持包内 Node.js。'
[ -f "$here/PACKAGE-MANIFEST.sha256" ] && (cd "$here" && sha256sum -c --quiet PACKAGE-MANIFEST.sha256) ||
 die '解压文件校验不通过，请确认压缩包来源和 SHA-256 后重新解压。'
for f in "$dest" "$desktop"; do
 [ ! -e "$f" ] && [ ! -L "$f" ] || die '该试用版的程序目录或应用菜单入口已存在，未覆盖。'
done
[ ! -L "$data_home/applications" ] || die '应用菜单目录是链接，未安装。'
mkdir -p -- "$data_home" "$data_home/applications"
tmp=$(mktemp -d -- "$data_home/.wouldbag-linux-r4.XXXXXXXX")
entry=$(mktemp -- "$data_home/applications/.wouldbag-linux-r4.XXXXXXXX")
cleanup() {
 [ -z "${entry:-}" ] || rm -f -- "$entry"
 [ -z "${tmp:-}" ] || rm -rf --one-file-system -- "$tmp"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
cp -R -- "$here/app" "$here/runtime" "$here/notices" "$here/WouldBag-Linux-Manual.zh-CN.html" "$here/AGENT-SETUP-PROMPT.md" \
 "$here/LICENSE" "$here/THIRD_PARTY.md" "$here/run-wouldbag" "$here/common.sh" "$here/uninstall.sh" "$tmp/"
printf '%s\n' "$marker" > "$tmp/.wouldbag-linux-installed"
{
 printf '%s\n' '[Desktop Entry]' 'Type=Application' 'Name=WouldBag Linux 入门试用版 R4' 'Comment=独立的本机研究工作台试用库' 'Terminal=false' 'Categories=Office;' 'X-WouldBag-Trial=linux-review-r4'
 printf 'Exec="%s"\nIcon=%s\n' "$dest/run-wouldbag" "$dest/app/nas/web/icon.svg"
} > "$entry"
# Neither mv nor ln may overwrite an entry that appeared while verifying.
mv -T -n -- "$tmp" "$dest"
[ ! -e "$tmp" ] || die '试用安装目录已出现，未覆盖。'
tmp=''
if ! ln -T -- "$entry" "$desktop"; then
 if [ -f "$dest/.wouldbag-linux-installed" ] && [ "$(cat "$dest/.wouldbag-linux-installed")" = "$marker" ]; then rm -rf --one-file-system -- "$dest"; fi
 die '无法注册应用菜单，未改已有入口；请重试。'
fi
printf '%s\n' '已为当前账户安装。请在应用菜单搜索「WouldBag Linux 入门试用版 R4」。' \
 '菜单未刷新时，可从解压目录直接运行 ./run-wouldbag。未写入试用数据。'
