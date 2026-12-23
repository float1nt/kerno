#!/usr/bin/env bash
set -euo pipefail

# Kerno macOS 一键编译、原子覆盖安装到 /Applications、更新 CLI 软链与 Skill、并平滑重启
# 用法：
#   pnpm release:install            # 跑全量测试 -> 编译 -> 安装到 /Applications -> 重启
#   pnpm release:install -- --fast  # 跳过单测，仅编译 -> 安装 -> 重启
#   pnpm release:install -- --skip-build  # 直接把已有构建产物安装到 /Applications -> 重启

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_NAME="Kerno.app"
BUILD_APP="$ROOT_DIR/src-tauri/target/release/bundle/macos/$APP_NAME"
TARGET_APP="/Applications/$APP_NAME"
STAGING_APP="/Applications/.Kerno.app.staging.$$"
CLI_LINK="$HOME/.local/bin/kerno"
SKILL_SRC="$ROOT_DIR/skills/kerno/SKILL.md"
SKILL_DST="$HOME/.agents/skills/kerno/SKILL.md"

SKIP_TESTS=0
SKIP_BUILD=0
NO_LAUNCH=0

for arg in "$@"; do
  case "$arg" in
    --fast|--skip-tests) SKIP_TESTS=1 ;;
    --skip-build)        SKIP_BUILD=1; SKIP_TESTS=1 ;;
    --no-launch)         NO_LAUNCH=1 ;;
    -h|--help)
      echo "Usage: $0 [--fast|--skip-tests] [--skip-build] [--no-launch]"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 2
      ;;
  esac
done

export PATH="$HOME/.cargo/bin:$PATH"
cd "$ROOT_DIR"

if [ "$SKIP_TESTS" -eq 0 ]; then
  echo "==> [1/5] 运行前端/Node 与 Rust 全量测试..."
  pnpm test
  (cd src-tauri && cargo test)
else
  echo "==> [1/5] 已跳过测试 (--fast / --skip-build)"
fi

if [ "$SKIP_BUILD" -eq 0 ]; then
  echo "==> [2/5] 编译 Release 版 $APP_NAME..."
  pnpm tauri build --bundles app
else
  echo "==> [2/5] 已跳过编译 (--skip-build)"
fi

if [ ! -d "$BUILD_APP" ]; then
  echo "Error: 未找到构建产物 $BUILD_APP，请先执行构建。" >&2
  exit 1
fi

echo "==> [3/5] 平滑退出正在运行的 Kerno（触发编辑器草稿落盘）..."
if pgrep -x kerno >/dev/null 2>&1; then
  osascript -e 'tell application "Kerno" to quit' >/dev/null 2>&1 || true
  for _ in $(seq 1 30); do
    if ! pgrep -x kerno >/dev/null 2>&1; then
      break
    fi
    sleep 0.1
  done
  if pgrep -x kerno >/dev/null 2>&1; then
    pkill -x kerno >/dev/null 2>&1 || true
    sleep 0.3
  fi
fi

echo "==> [4/5] 原子安装到 $TARGET_APP..."
rm -rf "$STAGING_APP"
trap 'rm -rf "$STAGING_APP"' EXIT
ditto "$BUILD_APP" "$STAGING_APP"
rm -rf "$TARGET_APP"
mv "$STAGING_APP" "$TARGET_APP"
touch "$TARGET_APP"

# 刷新 macOS LaunchServices 缓存，确保 Dock / 访达 / Spotlight 立刻显示新图标与版本
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
if [ -x "$LSREGISTER" ]; then
  "$LSREGISTER" -f "$TARGET_APP" >/dev/null 2>&1 || true
fi

echo "==> [5/5] 同步 CLI 软链与 AI Skill..."
mkdir -p "$(dirname "$CLI_LINK")"
ln -sf "$TARGET_APP/Contents/MacOS/kerno" "$CLI_LINK"

if [ -f "$SKILL_SRC" ]; then
  mkdir -p "$(dirname "$SKILL_DST")"
  cp "$SKILL_SRC" "$SKILL_DST"
fi

APP_SIZE="$(du -sh "$TARGET_APP" | awk '{print $1}')"
echo ""
echo "✓ 安装完成：$TARGET_APP ($APP_SIZE)"
echo "✓ CLI 软链：$CLI_LINK -> $TARGET_APP/Contents/MacOS/kerno"
echo "✓ AI Skill：$SKILL_DST"

case ":$PATH:" in
  *":$HOME/.local/bin:"*) ;;
  *)
    echo "ℹ 提示：~/.local/bin 尚未加入 PATH，可在 ~/.zshrc 中添加：export PATH=\"\$HOME/.local/bin:\$PATH\""
    ;;
esac

if [ "$NO_LAUNCH" -eq 0 ]; then
  echo "==> 正在启动新版 Kerno..."
  open "$TARGET_APP"
fi
