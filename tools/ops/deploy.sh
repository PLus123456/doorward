#!/usr/bin/env bash
set -euo pipefail

usage() {
    printf '%s\n' '用法：bash tools/ops/deploy.sh --local <演练目录>' \
        '      bash tools/ops/deploy.sh --host <SSH 主机> --identity <SSH 私钥>' >&2
    exit 2
}

case "${1:-}" in
    --local)
        [[ $# -eq 2 && -n "$2" ]] || usage
        mode=local
        destination=$2
        ;;
    --host)
        [[ $# -eq 4 && "$3" == --identity && -f "$4" && -r "$4" ]] || usage
        [[ "$2" =~ ^[A-Za-z0-9][A-Za-z0-9.:-]*$ ]] || usage
        mode=remote
        host=$2
        identity=$4
        ;;
    *) usage ;;
esac

source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
work=$(mktemp -d "${TMPDIR:-/tmp}/amt-console-deploy.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT

stage=$work/payload
mkdir -p "$stage/server/dist" "$stage/tools/ops" "$stage/sdk"
cp "$source_dir"/server/*.mjs "$source_dir"/server/package{,-lock}.json "$stage/server/"
for module in amt relay; do
    if [[ -d "$source_dir/server/$module" ]]; then
        cp -R "$source_dir/server/$module" "$stage/server/"
    fi
done

# 构建时只复制本地制品，后端运行时用不到上游源码和前端开发依赖。
node --input-type=module -e '
    import { pathToFileURL } from "node:url";
    const { buildLegacy } = await import(pathToFileURL(process.argv[2]));
    await buildLegacy({ output: process.argv[3] });
' build-ops "$source_dir/tools/build-legacy.mjs" "$stage/server/dist/legacy"
cp -R "$source_dir"/sdk/*.js "$source_dir"/sdk/{index.d.ts,LICENSE,package.json,vendored} "$stage/sdk/"
if [[ -f "$source_dir/app/dist/index.html" ]]; then
    mkdir "$stage/app"
    cp -R "$source_dir/app/dist" "$stage/app/"
fi

cp "$source_dir"/tools/{admin,verify-audit}.mjs "$stage/tools/"
cp "$source_dir"/tools/ops/{amt-console.service,install-release.sh,health.mjs,archive.mjs,backup.mjs,restore.mjs,security-check.sh} \
    "$stage/tools/ops/"
(cd -- "$stage/server" && env NODE_ENV=production npm ci --offline --omit=dev --ignore-scripts --no-audit --no-bin-links --no-fund)

# 制品只允许普通文件和目录。SCP/SSH 私钥、配置、数据和测试目录均独立保存。
if [[ -n "$(find "$stage" ! -type f ! -type d -print -quit)" ]]; then
    printf '%s\n' '部署制品内含链接或特殊文件，已中止。' >&2
    exit 1
fi
if [[ -n "$(find "$stage" \( -name '*.local.*' -o -name '*.key' -o -name 'state.json' \) -print -quit)" ]]; then
    printf '%s\n' '部署制品内含独立保存的文件，已中止。' >&2
    exit 1
fi

# 版本由 root 安装，专用服务账户需要读取产物和它们的父目录。
find "$stage" -type d -exec chmod 0755 {} +
find "$stage" -type f -exec chmod a+r,go-w {} +

archive=$work/release.tar.gz
COPYFILE_DISABLE=1 tar --no-xattrs -czf "$archive" -C "$stage" .
if [[ "$mode" == local ]]; then
    bash "$stage/tools/ops/install-release.sh" --local "$archive" "$destination"
else
    ssh -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -i "$identity" -- "root@$host" '
        set -eu
        umask 077
        work=$(mktemp -d /tmp/amt-console-incoming.XXXXXXXX)
        trap '\''rm -rf -- "$work"'\'' EXIT
        cat > "$work/release.tar.gz"
        tar -xOzf "$work/release.tar.gz" ./tools/ops/install-release.sh > "$work/install-release.sh"
        bash "$work/install-release.sh" --system "$work/release.tar.gz"
    ' < "$archive"
fi
