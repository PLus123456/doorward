#!/usr/bin/env bash
set -euo pipefail

if [[ $# -gt 1 || ( $# -eq 1 && "${1:-}" != --systemd ) ]]; then
    printf '%s\n' '用法：bash tools/ops/security-check.sh [--systemd]' >&2
    exit 2
fi

app=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
if [[ ${1:-} == --systemd ]]; then
    printf '\n## Linux 服务账户和沙箱\n\n'
    pid=$(systemctl show --value --property=MainPID amt-console.service)
    [[ "$pid" =~ ^[1-9][0-9]*$ ]]
    uid=$(ps -o euid= -p "$pid")
    [[ "${uid//[[:space:]]/}" == "$(id -u amt-console)" ]]
    printf '%s\n' '主进程使用 amt-console 专用账户。'
    systemd-analyze security --no-pager amt-console.service
    exit
fi

printf '\n## 本机自动验收\n\n'
result=0
built=yes
if ! node "$app/tools/build-legacy.mjs"; then
    built=no
    result=1
fi
node --test "$app"/server/test/*.test.mjs || result=1

printf '\n## 浏览器内容安全策略\n\n'
chrome=${AMT_CHROME:-}
if [[ -z "$chrome" ]]; then
    if [[ $(uname -s) == Darwin ]]; then
        chrome='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    else
        chrome=$(command -v chromium || command -v google-chrome || true)
    fi
fi
if [[ "$built" == no ]]; then
    printf '%s\n' '高级控制台构建失败，浏览器验收待运行。'
elif [[ -n "$chrome" ]] && command -v "$chrome" >/dev/null; then
    AMT_CHROME="$chrome" node "$app/tools/browser-check.mjs" || result=1
elif [[ -n "${AMT_CHROME:-}" ]]; then
    printf '%s\n' '找不到 AMT_CHROME 指定的浏览器。' >&2
    result=1
else
    printf '%s\n' '缺少 Chromium 或 Chrome，浏览器验收待运行。可用 AMT_CHROME 指定程序路径。'
fi

printf '\n## Linux 服务账户和沙箱\n\n'
printf '%s\n' '在装有该服务的 Linux 演练环境中，用 --systemd 检查运行身份及 systemd-analyze security。'
exit "$result"
