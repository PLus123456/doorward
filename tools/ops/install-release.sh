#!/usr/bin/env bash
set -euo pipefail

fail() {
    printf '%s\n' "$*" >&2
    exit 1
}

prepare_service() {
    command -v systemctl >/dev/null || fail '目标系统缺少 systemctl。'
    local config_dir=${config%/*}
    [[ -d "$config_dir" && ! -L "$config_dir" && $(stat -c %u "$config_dir") == 0 ]] || fail '配置目录必须由 root 所有。'
    [[ -f "$config" && ! -L "$config" && $(stat -c %u "$config") == 0 ]] || fail '请先准备 root 所有的普通配置文件。'
    local dir_mode config_mode
    dir_mode=$(stat -c %a "$config_dir")
    config_mode=$(stat -c %a "$config")
    (( ((8#$dir_mode | 8#$config_mode) & 8#022) == 0 )) || fail '配置目录和文件只能由 root 写入。'
    [[ -f "$key" && ! -L "$key" ]] || fail '请先准备独立保存的主密钥文件。'
    case "$(stat -c '%u:%a:%s' "$key")" in
        0:600:32|0:400:32) ;;
        *) fail '主密钥必须是 root 所有的 32 字节原始数据，文件权限为 0600 或 0400。' ;;
    esac

    if ! getent group amt-console >/dev/null; then
        groupadd --system amt-console
    fi
    if ! getent passwd amt-console >/dev/null; then
        useradd --system --gid amt-console --home-dir /var/lib/amt-console --no-create-home --shell /usr/sbin/nologin amt-console
    fi
    local user_shell
    user_shell=$(getent passwd amt-console | cut -d: -f7)
    [[ $(id -u amt-console) != 0 && $(id -gn amt-console) == amt-console ]] || fail '专用服务账户的 UID 或主组无效。'
    [[ "$user_shell" == /usr/sbin/nologin || "$user_shell" == /sbin/nologin ]] || fail '专用服务账户必须禁止登录。'
    runuser -u amt-console -- test -r "$config" || fail '请赋予专用服务账户配置文件的读取权限。'
}

replace_current() {
    ln -s -- "$1" "$lock/next" && "$node" -e '
        require("node:fs").renameSync(process.argv[1], process.argv[2]);
    ' "$lock/next" "$root/current"
}

install_unit() {
    local stage
    stage=$(mktemp "${unit%/*}/.amt-console.service.XXXXXXXX") || return
    if install -m 0644 "$1" "$stage" && mv -f -- "$stage" "$unit"; then
        return 0
    fi
    rm -f -- "$stage"
    return 1
}

rollback() {
    if ! systemctl stop amt-console.service && systemctl is-active --quiet amt-console.service; then
        return 1
    fi
    if [[ "$was_enabled" == no ]]; then
        systemctl disable amt-console.service >/dev/null 2>&1 || true
    fi
    if [[ -n "$previous" ]]; then
        rm -f -- "$lock/next" || return
        replace_current "$previous" || return
    else
        rm -f -- "$root/current" || return
    fi
    if [[ -f "$lock/previous.service" ]]; then
        install_unit "$lock/previous.service" || return
    else
        rm -f -- "$unit" || return
    fi
    systemctl daemon-reload || return
    if [[ "$was_active" == yes ]]; then
        systemctl start amt-console.service || return
    fi
}

mode=${1:-}
archive=${2:-}
[[ -f "$archive" ]] || fail '找不到部署制品。'
case "$mode" in
    --local)
        [[ $# == 3 && -n "$3" ]] || fail '缺少演练目录。'
        root=$3
        node=$(command -v node)
        ;;
    --system)
        [[ $# == 2 ]] || fail '系统安装参数无效。'
        [[ $(id -u) == 0 ]] || fail '安装 systemd 服务需要 root。'
        root=/opt/amt-console
        config=/etc/amt-console/config.json
        key=/etc/amt-console/master.key
        unit=/etc/systemd/system/amt-console.service
        node=/usr/bin/node
        ;;
    *) fail '请选择本地演练或 systemd 安装。' ;;
esac

"$node" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' || fail '部署需要 Node.js 20 或更新版本。'
umask 022
mkdir -p -- "$root"
root=$(cd -- "$root" && pwd -P)
if [[ "$mode" == --local ]]; then
    case "$root" in
        /|/opt/amt-console|/opt/amt-console/*) fail '请选择独立的本地演练目录。' ;;
    esac
else
    [[ "$root" == /opt/amt-console && $(stat -c '%u:%a' "$root") == 0:755 ]] || fail '安装目录必须是 root 所有的普通 0755 目录。'
fi

lock=$root/.deploy-lock
mkdir -m 0700 -- "$lock" || fail '已经有部署在进行，请先确认该进程结束。'
trap 'rm -rf -- "$lock"' EXIT
if [[ "$mode" == --system ]]; then
    prepare_service
fi

previous=
if [[ -L "$root/current" ]]; then
    previous=$(readlink "$root/current")
    [[ "$previous" =~ ^releases/release\.[[:alnum:]_.-]+$ && -d "$root/$previous" ]] || fail 'current 不是有效的发布链接。'
elif [[ -e "$root/current" ]]; then
    fail 'current 已被其他文件或目录占用。'
fi

mkdir -p -- "$root/releases"
release=$(mktemp -d "$root/releases/release.$(date -u +%Y%m%dT%H%M%SZ).XXXXXXXX")
if ! tar -xzf "$archive" -C "$release" --no-same-owner --no-same-permissions || \
    ! "$node" --check "$release/server/main.mjs"; then
    rm -rf -- "$release"
    fail '制品解包或入口语法检查失败。'
fi
chmod 0755 "$release"
target=releases/${release##*/}

if [[ "$mode" == --system ]]; then
    if [[ -e "$unit" || -L "$unit" ]]; then
        [[ -f "$unit" && ! -L "$unit" ]] || fail 'systemd 服务文件必须是普通文件。'
        cp "$unit" "$lock/previous.service"
    fi
    was_active=no
    was_enabled=no
    if systemctl is-active --quiet amt-console.service; then
        was_active=yes
    fi
    if systemctl is-enabled --quiet amt-console.service; then
        was_enabled=yes
    fi
    install_unit "$release/tools/ops/amt-console.service" || fail '无法安装新的 systemd 服务单元。'
    if ! (replace_current "$target" && systemctl daemon-reload && \
        systemctl restart amt-console.service && systemctl enable amt-console.service); then
        if rollback; then
            fail '新版本启动或启用失败，已恢复发布链接和服务单元。'
        fi
        fail '新版本启动或启用失败，自动回退未完成。请检查 amt-console.service。'
    fi
else
    replace_current "$target"
fi

printf '发布完成 %s/current → %s\n' "$root" "$target"
