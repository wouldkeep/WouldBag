# Shared WouldBag Linux trial path resolution. The caller sets -eu and umask 077.
die(){ printf '%s\n' "$*" >&2; exit 1; }
[ "$(id -u)" -ne 0 ] || die '请用普通桌面账户运行，不要加 sudo。'
[ "$(uname -s)" = Linux ] && [ "$(uname -m)" = x86_64 ] || die '这个包只适用于 Linux x86_64。'
: "${HOME:?需要本机家目录}"
data_home=${XDG_DATA_HOME:-"$HOME/.local/share"}
state_home=${XDG_STATE_HOME:-"$HOME/.local/state"}
check_base() {
 case "$1" in /*) ;; *) die 'XDG 路径必须是用户目录中的绝对路径。';; esac
 [ "$1" != / ] || die '不能将系统根目录用作试用目录。'
}
check_base "$data_home"; check_base "$state_home"
data_home=$(realpath -m -- "$data_home"); state_home=$(realpath -m -- "$state_home")
case "$data_home" in *%*|*\"*|*\\*|*'$'*|*"$(printf '\140')"*) die '这个试用版的应用菜单路径不支持引号、百分号或反斜杠。';; esac
if [ "$(printf '%s' "$data_home" | wc -l | tr -d ' ')" != 0 ]; then die '应用菜单路径不能包含换行。'; fi
check_base "$data_home"; check_base "$state_home"
dest="$data_home/wouldbag-linux-review-r4"
desktop="$data_home/applications/wouldbag-linux-review-r4.desktop"
state="$state_home/wouldbag-linux-review-r4"
marker='WouldBag Linux trial R4 / 0.2.9-review.4 / x86_64'
