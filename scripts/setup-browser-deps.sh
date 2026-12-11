#!/usr/bin/env bash
# 本机无 root 时为 Chromium（Playwright）解包所需系统库与中文字体。
# 仅在容器/受限环境需要；宿主机若已具备依赖，可跳过本脚本直接 npm run test:e2e。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST="$ROOT/.browser-libs"
DEBS="$DEST/debs"
PREFIX="$DEST/root"
APTROOT="/tmp/yard-aptroot"
ARCH="$(uname -m)"

mkdir -p "$DEBS" "$PREFIX" "$DEST/fonts"

if [ ! -f "$APTROOT/etc/apt/sources.list" ]; then
  mkdir -p "$APTROOT"/{etc/apt/sources.list.d,var/lib/apt/lists,var/cache/apt/archives,var/lib/dpkg}
  cat > "$APTROOT/etc/apt/sources.list" <<'EOF'
deb [trusted=yes] http://deb.debian.org/debian bookworm main
deb [trusted=yes] http://deb.debian.org/debian bookworm-updates main
deb [trusted=yes] http://security.debian.org/debian-security bookworm-security main
EOF
fi

APT_CFG=(-o "Dir=$APTROOT" -o "Dir::State::status=$APTROOT/var/lib/dpkg/status"
         -o "Dir::Cache=$DEST/aptcache" -o "APT::Get::List-Cleanup=0")
mkdir -p "$DEST/aptcache/archives/partial"
apt-get "${APT_CFG[@]}" update -qq

# Chromium 运行时依赖（按需扩展）
DEPS=(libnspr4 libnss3 libatk1.0-0 libdbus-1-3 libxcomposite1 libxdamage1 libxfixes3
      libxrandr2 libgbm1 libxkbcommon0 libasound2 libatspi2.0-0 libdrm2
      libwayland-server0 libxi6 fonts-noto-cjk)
( cd "$DEBS" && apt-get "${APT_CFG[@]}" download "${DEPS[@]}" )

shopt -s nullglob
for f in "$DEBS"/*.deb; do
  dpkg-deb -x "$f" "$PREFIX" 2>/dev/null || true
done

# 提取中文字体并生成 fontconfig
if [ -d "$PREFIX/usr/share/fonts/opentype/noto" ]; then
  cp "$PREFIX"/usr/share/fonts/opentype/noto/*.ttc "$DEST/fonts/" 2>/dev/null || true
fi
cat > "$DEST/fonts/fonts.conf" <<'EOF'
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>PLACEHOLDER_FONTS</dir>
  <cachedir>/tmp/yard-fc-cache</cachedir>
  <match target="pattern">
    <test qual="any" name="family"><string>sans-serif</string></test>
    <edit name="family" mode="append" binding="strong"><string>Noto Sans CJK SC</string></edit>
  </match>
</fontconfig>
EOF
sed -i "s#PLACEHOLDER_FONTS#$DEST/fonts#" "$DEST/fonts/fonts.conf" 2>/dev/null || \
  perl -pi -e "s#PLACEHOLDER_FONTS#$DEST/fonts#" "$DEST/fonts/fonts.conf"
command -v fc-cache >/dev/null && fc-cache -f "$DEST/fonts" >/dev/null 2>&1 || true

echo "本地浏览器依赖已就绪: $PREFIX ($ARCH)"
echo "测试会自动设置 LD_LIBRARY_PATH / FONTCONFIG_FILE，无需手动导出。"
