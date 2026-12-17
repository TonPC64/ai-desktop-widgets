#!/bin/bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUNTIME="$HOME/.local/share/ai-desktop-widgets"
WIDGET_DIR="$HOME/Library/Application Support/Übersicht/widgets"
WIDGETS="all"

ensure_ubersicht() {
  [ -d "/Applications/Übersicht.app" ] && return
  if command -v brew >/dev/null 2>&1; then
    echo "Übersicht not found; installing via Homebrew..."
    brew install --cask ubersicht
  else
    echo "Übersicht is not installed and Homebrew is unavailable." >&2
    echo "Install it from https://tracesof.net/uebersicht/ then re-run." >&2
    exit 1
  fi
}

usage() {
  cat <<'EOF'
Usage: scripts/install.sh [--only widget] [--widgets claude,copilot,codex,agy]

Install Übersicht desktop widgets.

Options:
  --only widget                 Install the widget component (the only component).
  --widgets NAME[,NAME...]      Choose claude, copilot, codex, agy, all, or both.
  -h, --help                    Show this help.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --only)
      [ "$#" -ge 2 ] || { echo "--only needs a component" >&2; exit 2; }
      [ "$2" = widget ] || { echo "only 'widget' is supported" >&2; exit 2; }
      shift 2
      ;;
    --widgets)
      [ "$#" -ge 2 ] || { echo "--widgets needs a selection" >&2; exit 2; }
      WIDGETS="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

case "$WIDGETS" in
  all) selected=(claude copilot codex agy) ;;
  both) selected=(claude copilot) ;;
  *)
    IFS=, read -r -a selected <<<"$WIDGETS"
    [ "${#selected[@]}" -gt 0 ] || { echo "no widgets selected" >&2; exit 2; }
    for widget in "${selected[@]}"; do
      case "$widget" in claude|copilot|codex|agy) ;; *) echo "unknown widget: $widget" >&2; exit 2 ;; esac
    done
    ;;
esac

ensure_ubersicht
mkdir -p "$RUNTIME/scripts" "$WIDGET_DIR"
runtime_files=()
for widget in "${selected[@]}"; do
  case "$widget" in
    claude) runtime_files+=(widget-data.sh claude-status.sh status.js claude-usage-windows.js pet-hook.sh install-pet-hooks.js) ;;
    copilot) runtime_files+=(copilot-data.sh) ;;
    codex) runtime_files+=(codex-data.sh codex-data.js) ;;
    agy) runtime_files+=(agy-data.sh) ;;
  esac
done

for file in "${runtime_files[@]}"; do
  install -m 755 "$ROOT/scripts/$file" "$RUNTIME/scripts/$file"
done

if [[ " ${selected[*]} " == *" copilot "* ]]; then
  copilot_config_dir="${XDG_CONFIG_HOME:-$HOME/.config}/ai-desktop-widgets"
  copilot_config="$copilot_config_dir/copilot.env"
  mkdir -p "$copilot_config_dir"
  if [ ! -f "$copilot_config" ]; then
    cat > "$copilot_config" <<'EOF'
# Override the Copilot monthly AIU budget for both Übersicht and AI Widgets.
COPILOT_MONTHLY_AIU_LIMIT=35000
EOF
  fi
fi

if [[ " ${selected[*]} " == *" claude "* ]]; then
  cp "$ROOT/package.json" "$ROOT/package-lock.json" "$RUNTIME/"
  npm install --omit=dev --prefix "$RUNTIME"
fi

for widget in "${selected[@]}"; do
  source_widget="$ROOT/ubersicht/${widget}-status.widget"
  cp -R "$source_widget" "$WIDGET_DIR/"
done

if [[ " ${selected[*]} " == *" claude "* ]]; then
  mkdir -p "$HOME/.claude"
  CLAUDE_TOUCH_RUNTIME="$RUNTIME" node "$RUNTIME/scripts/install-pet-hooks.js"
fi

echo "Installed: ${selected[*]}"
