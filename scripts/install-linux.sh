#!/usr/bin/env bash
set -euo pipefail

# Kerno Linux 一键编译并安装到用户本地目录（~/.local/bin、桌面入口与 AI Skill）
# 用法：
#   bash scripts/install-linux.sh           # 跑测试 -> 编译 -> 安装
#   bash scripts/install-linux.sh --fast    # 跳过单测 -> 编译 -> 安装

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
BIN_DIR="$HOME/.local/bin"
APP_DIR="$HOME/.local/share/applications"
ICON_DIR="$HOME/.local/share/icons/hicolor/128x128/apps"
SKILL_SRC="$ROOT_DIR/skills/kerno/SKILL.md"
SKILL_DST="$HOME/.agents/skills/kerno/SKILL.md"

SKIP_TESTS=0
for arg in "$@"; do
  case "$arg" in
    --fast|--skip-tests) SKIP_TESTS=1 ;;
    -h|--help)
      echo "Usage: $0 [--fast|--skip-tests]"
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
  echo "==> [1/4] 运行前端与 Rust 全量测试..."
  pnpm test
  (cd src-tauri && cargo test)
else
  echo "==> [1/4] 已跳过测试 (--fast)"
fi

echo "==> [2/4] 编译 Release 版桌面应用与 CLI..."
pnpm build
(cd src-tauri && cargo build --release --bin kerno --bin kerno-cli)

echo "==> [3/4] 安装可执行文件到 $BIN_DIR..."
mkdir -p "$BIN_DIR" "$APP_DIR" "$ICON_DIR"
install -m 755 "$ROOT_DIR/src-tauri/target/release/kerno" "$BIN_DIR/kerno"
install -m 755 "$ROOT_DIR/src-tauri/target/release/kerno-cli" "$BIN_DIR/kerno-cli"

if [ -f "$ROOT_DIR/src-tauri/icons/128x128.png" ]; then
  cp "$ROOT_DIR/src-tauri/icons/128x128.png" "$ICON_DIR/kerno.png"
fi

cat > "$APP_DIR/kerno.desktop" <<EOF
[Desktop Entry]
Name=Kerno
Comment=Local-First Notion Workspace powered by Rust & SQLite
Exec=$BIN_DIR/kerno %U
Icon=kerno
Terminal=false
Type=Application
Categories=Office;Utility;
StartupWMClass=kerno
EOF

echo "==> [4/4] 同步 AI Skill..."
if [ -f "$SKILL_SRC" ]; then
  mkdir -p "$(dirname "$SKILL_DST")"
  cp "$SKILL_SRC" "$SKILL_DST"
fi

echo ""
echo "✓ 安装完成：$BIN_DIR/kerno (CLI & GUI)"
echo "✓ 独立 CLI：$BIN_DIR/kerno-cli"
echo "✓ 桌面入口：$APP_DIR/kerno.desktop"
echo "✓ AI Skill：$SKILL_DST"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    echo "ℹ 提示：$BIN_DIR 尚未加入 PATH，可在 ~/.bashrc 或 ~/.zshrc 中添加：export PATH=\"\$HOME/.local/bin:\$PATH\""
    ;;
esac
