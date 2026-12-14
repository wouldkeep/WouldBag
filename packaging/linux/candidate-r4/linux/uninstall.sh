#!/bin/sh
set -eu
umask 077
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
. "$here/common.sh"
if [ ! -d "$dest" ]; then printf '%s\n' '没有找到本试用版的程序目录；未删除其他内容。'; exit 0; fi
[ ! -L "$dest" ] && [ ! -L "$dest/.wouldbag-linux-installed" ] && [ -f "$dest/.wouldbag-linux-installed" ] &&
 [ "$(cat "$dest/.wouldbag-linux-installed")" = "$marker" ] && [ "$(stat -c %u "$dest")" = "$(id -u)" ] || die '无法确认是本次试用安装，未卸载。'
if [ -e "$desktop" ] || [ -L "$desktop" ]; then
 [ -f "$desktop" ] && [ ! -L "$desktop" ] && [ ! -L "$data_home/applications" ] &&
 grep -Fxq 'X-WouldBag-Trial=linux-review-r4' "$desktop" &&
 grep -Fxq "Exec=\"$dest/run-wouldbag\"" "$desktop" || die '应用菜单入口不属本试用版，未卸载。'
fi
if [ -e "$state/session.lock" ]; then
 [ ! -L "$state" ] && [ ! -L "$state/session.lock" ] || die '无法核对试用进程，请先退出试用窗口。'
 exec 9<"$state/session.lock"
 flock -n 9 || die '试用版仍在运行；保存并退出窗口后重试。'
fi
# Never remove the XDG state or the downloads directory.
rm -rf --one-file-system -- "$dest"
[ ! -f "$desktop" ] || rm -- "$desktop"
printf '%s\n' '已卸载本次试用程序并移除菜单入口。试用资料和下载文件均未删除。'
