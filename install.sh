#!/usr/bin/env bash
set -euo pipefail

# Gemini Enterprise IDE - Cross-OS Installer / Updater / Uninstaller (macOS & Linux)
# Zero sudo required. Verifies SHA256 against checksums.sha256 before installing.

REPO="${GEMINI_IDE_REPO:-kuratajr/gemini-enterprise-ide}"
VERSION="${GEMINI_IDE_VERSION:-latest}"
DOWNLOAD_BASE="${GEMINI_IDE_DOWNLOAD_BASE:-}"
MODE="${GEMINI_IDE_MODE:-auto}"
BROWSER="${GEMINI_IDE_BROWSER:-auto}"
NO_SERVICE="${GEMINI_IDE_NO_SERVICE:-0}"
DRY_RUN="${GEMINI_IDE_DRY_RUN:-0}"
UNINSTALL="${GEMINI_IDE_UNINSTALL:-0}"
BOOTSTRAP_NODE="${GEMINI_IDE_BOOTSTRAP_NODE:-0}"
NODE_PORTABLE_VERSION="${GEMINI_IDE_NODE_VERSION:-22.14.0}"
WORKSPACES=()

if [ -n "${GEMINI_IDE_WORKSPACE:-}" ]; then
  WORKSPACES+=("$GEMINI_IDE_WORKSPACE")
fi

usage() {
  cat <<'EOF'
Gemini Enterprise IDE - macOS & Linux Installer (v0.6.0)

Usage:
  install.sh [options]

Options:
  --mode <auto|daemon|vscode|both>       Install mode (default: auto)
                                         auto: installs VSIX + ge-hub if VS Code CLI exists,
                                               otherwise switches cleanly to standalone daemon mode
  --browser <auto|chrome|edge|firefox|all>
                                         Browser instructions preference (default: auto)
  --workspace <dir>                      Register a workspace directory via ge-hub (repeatable)
  --version <tag|latest>                 Release tag to install (default: latest)
  --repo <owner/repo>                    GitHub repo override (default: kuratajr/gemini-enterprise-ide)
  --download-base <url>                  Mirror URL override for release assets
  --bootstrap-node                       Download official portable Node 22 into ~/.local/share/gemini-enterprise-ide/node (no sudo) if Node >= 20 is missing
  --no-service                           Do not register LaunchAgent / systemd --user service
  --dry-run                              Download, verify SHA256, and inspect archive without modifying the machine
  --uninstall                            Remove service, ge-hub CLI, staged extensions, and VS Code extension
  -h, --help                             Show this help message
EOF
}

log() {
  printf '[GeminiEnterpriseIDE] %s\n' "$*"
}

warn() {
  printf '[GeminiEnterpriseIDE] WARNING: %s\n' "$*" >&2
}

die() {
  printf '[GeminiEnterpriseIDE] ERROR: %s\n' "$*" >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --mode)
      [ $# -ge 2 ] || die "--mode requires a value"
      MODE="$2"
      shift 2
      ;;
    --mode=*)
      MODE="${1#*=}"
      shift
      ;;
    --browser)
      [ $# -ge 2 ] || die "--browser requires a value"
      BROWSER="$2"
      shift 2
      ;;
    --browser=*)
      BROWSER="${1#*=}"
      shift
      ;;
    --workspace)
      [ $# -ge 2 ] || die "--workspace requires a directory path"
      WORKSPACES+=("$2")
      shift 2
      ;;
    --workspace=*)
      WORKSPACES+=("${1#*=}")
      shift
      ;;
    --version)
      [ $# -ge 2 ] || die "--version requires a value"
      VERSION="$2"
      shift 2
      ;;
    --version=*)
      VERSION="${1#*=}"
      shift
      ;;
    --repo)
      [ $# -ge 2 ] || die "--repo requires a value"
      REPO="$2"
      shift 2
      ;;
    --repo=*)
      REPO="${1#*=}"
      shift
      ;;
    --download-base)
      [ $# -ge 2 ] || die "--download-base requires a URL"
      DOWNLOAD_BASE="$2"
      shift 2
      ;;
    --download-base=*)
      DOWNLOAD_BASE="${1#*=}"
      shift
      ;;
    --bootstrap-node)
      BOOTSTRAP_NODE=1
      shift
      ;;
    --no-bootstrap-node)
      BOOTSTRAP_NODE=0
      shift
      ;;
    --no-service)
      NO_SERVICE=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown option: $1 (use --help for usage)"
      ;;
  esac
done

case "$MODE" in
  auto|daemon|vscode|both) ;;
  *) die "Invalid --mode '$MODE'. Expected one of: auto, daemon, vscode, both." ;;
esac

case "$BROWSER" in
  auto|chrome|edge|firefox|all) ;;
  *) die "Invalid --browser '$BROWSER'. Expected one of: auto, chrome, edge, firefox, all." ;;
esac

OS_NAME="$(uname -s)"
ARCH_NAME="$(uname -m)"

case "$OS_NAME" in
  Darwin)
    PLATFORM="macos"
    DATA_DIR="$HOME/Library/Application Support/GeminiEnterpriseIDE"
    ;;
  Linux)
    PLATFORM="linux"
    DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/gemini-enterprise-ide"
    ;;
  *)
    die "Unsupported OS '$OS_NAME'. Use install.ps1 on Windows."
    ;;
esac

PORTABLE_NODE_DIR="$HOME/.local/share/gemini-enterprise-ide/node"
BIN_DIR="$HOME/.local/bin"
SHIM_PATH="$BIN_DIR/ge-hub"
HUB_MJS_PATH="$DATA_DIR/bin/ge-hub.mjs"
CHROMIUM_EXT_DIR="$DATA_DIR/browser-extension"
FIREFOX_EXT_DIR="$DATA_DIR/browser-extension-firefox"
LAUNCH_AGENT_PLIST="$HOME/Library/LaunchAgents/com.gemini-enterprise-ide.hub.plist"
SYSTEMD_UNIT_PATH="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/gemini-enterprise-ide-hub.service"

if [ -z "$DOWNLOAD_BASE" ]; then
  if [ "$VERSION" = "latest" ]; then
    DOWNLOAD_BASE="https://github.com/$REPO/releases/latest/download"
  else
    DOWNLOAD_BASE="https://github.com/$REPO/releases/download/$VERSION"
  fi
else
  DOWNLOAD_BASE="${DOWNLOAD_BASE%/}"
fi

download_file() {
  local url="$1"
  local dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 2 --connect-timeout 15 -o "$dest" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
  else
    die "Neither curl nor wget is available to download $url"
  fi
}

sha256_file() {
  local target="$1"
  local raw=""
  if command -v shasum >/dev/null 2>&1; then
    raw="$(shasum -a 256 "$target" | awk '{print $1}')"
  elif command -v sha256sum >/dev/null 2>&1; then
    raw="$(sha256sum "$target" | awk '{print $1}')"
  elif command -v openssl >/dev/null 2>&1; then
    raw="$(openssl dgst -sha256 "$target" | awk '{print $NF}')"
  else
    die "No SHA256 utility found (need shasum, sha256sum, or openssl)."
  fi
  printf '%s' "$raw" | tr '[:lower:]' '[:upper:]'
}

lookup_expected_sha256() {
  local sum_file="$1"
  local file_name="$2"
  local line="" hash="" name="" base=""
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    [ -n "$line" ] || continue
    hash="$(printf '%s\n' "$line" | awk '{print $1}')"
    name="$(printf '%s\n' "$line" | sed -E 's/^[[:space:]]*[0-9a-fA-F]{64}[[:space:]]+\*?//')"
    case "$hash" in
      *[!0-9a-fA-F]*) continue ;;
    esac
    [ "${#hash}" -eq 64 ] || continue
    base="${name##*/}"
    if [ "$base" = "$file_name" ]; then
      printf '%s' "$hash" | tr '[:lower:]' '[:upper:]'
      return 0
    fi
  done < "$sum_file"
  return 1
}

find_code_cli() {
  if command -v code >/dev/null 2>&1; then
    command -v code
    return 0
  fi
  local candidate=""
  for candidate in \
    "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" \
    "$HOME/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" \
    "/usr/local/bin/code" \
    "/usr/bin/code" \
    "/snap/bin/code"; do
    if [ -x "$candidate" ]; then
      printf '%s' "$candidate"
      return 0
    fi
  done
  return 1
}

node_major_version() {
  local node_bin="$1"
  local raw=""
  raw="$("$node_bin" -v 2>/dev/null || true)"
  raw="${raw#v}"
  printf '%s' "${raw%%.*}"
}

find_node_ge_20() {
  local candidate="" major=""
  for candidate in "$PORTABLE_NODE_DIR/bin/node" "$(command -v node 2>/dev/null || true)" "/opt/homebrew/bin/node" "/usr/local/bin/node"; do
    [ -n "$candidate" ] && [ -x "$candidate" ] || continue
    major="$(node_major_version "$candidate")"
    case "$major" in
      ''|*[!0-9]*) continue ;;
    esac
    if [ "$major" -ge 20 ]; then
      printf '%s' "$candidate"
      return 0
    fi
  done
  return 1
}

bootstrap_portable_node() {
  local node_os="" node_arch="" ext="tar.gz"
  case "$PLATFORM" in
    macos) node_os="darwin" ;;
    linux) node_os="linux" ;;
  esac
  case "$ARCH_NAME" in
    x86_64|amd64) node_arch="x64" ;;
    arm64|aarch64) node_arch="arm64" ;;
    *)
      warn "Unsupported CPU architecture '$ARCH_NAME' for portable Node bootstrap."
      return 1
      ;;
  esac

  local archive_base="node-v${NODE_PORTABLE_VERSION}-${node_os}-${node_arch}"
  local archive_name="${archive_base}.${ext}"
  local base_url="https://nodejs.org/dist/v${NODE_PORTABLE_VERSION}"
  local node_tmp=""
  node_tmp="$(mktemp -d "${TMPDIR:-/tmp}/ge-node-XXXXXX")"
  log "Bootstrapping official portable Node v${NODE_PORTABLE_VERSION} into $PORTABLE_NODE_DIR (zero sudo)..." >&2
  if ! download_file "${base_url}/${archive_name}" "${node_tmp}/${archive_name}" || \
     ! download_file "${base_url}/SHASUMS256.txt" "${node_tmp}/SHASUMS256.txt"; then
    rm -rf "$node_tmp"
    warn "Failed to download portable Node v${NODE_PORTABLE_VERSION} from nodejs.org."
    return 1
  fi

  local expected="" actual=""
  expected="$(lookup_expected_sha256 "${node_tmp}/SHASUMS256.txt" "$archive_name" || true)"
  actual="$(sha256_file "${node_tmp}/${archive_name}")"
  if [ -z "$expected" ] || [ "$actual" != "$expected" ]; then
    rm -rf "$node_tmp"
    die "Security verification failed: SHA256 mismatch for portable Node archive ${archive_name}."
  fi

  mkdir -p "$(dirname "$PORTABLE_NODE_DIR")"
  rm -rf "$PORTABLE_NODE_DIR"
  tar -xzf "${node_tmp}/${archive_name}" -C "${node_tmp}"
  mv "${node_tmp}/${archive_base}" "$PORTABLE_NODE_DIR"
  rm -rf "$node_tmp"

  if [ -x "$PORTABLE_NODE_DIR/bin/node" ]; then
    log "Portable Node installed: $("$PORTABLE_NODE_DIR/bin/node" -v)" >&2
    printf '%s' "$PORTABLE_NODE_DIR/bin/node"
    return 0
  fi
  return 1
}

resolve_abs_dir() {
  local raw="$1"
  if [ -d "$raw" ]; then
    (cd "$raw" && pwd -P)
  else
    printf '%s' "$raw"
  fi
}

install_service_fallback() {
  local node_bin="$1"
  if [ "$PLATFORM" = "macos" ]; then
    mkdir -p "$HOME/Library/LaunchAgents" "$HOME/.gemini-enterprise-ide"
    cat > "$LAUNCH_AGENT_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.gemini-enterprise-ide.hub</string>
  <key>ProgramArguments</key>
  <array>
    <string>${node_bin}</string>
    <string>${HUB_MJS_PATH}</string>
    <string>run</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${HOME}/.gemini-enterprise-ide/hub.log</string>
  <key>StandardErrorPath</key>
  <string>${HOME}/.gemini-enterprise-ide/hub.err.log</string>
</dict>
</plist>
EOF
    launchctl bootout "gui/$(id -u)" "$LAUNCH_AGENT_PLIST" >/dev/null 2>&1 || true
    launchctl bootstrap "gui/$(id -u)" "$LAUNCH_AGENT_PLIST" >/dev/null 2>&1 || \
      launchctl load -w "$LAUNCH_AGENT_PLIST" >/dev/null 2>&1 || \
      warn "LaunchAgent written to $LAUNCH_AGENT_PLIST; start manually with 'ge-hub start'."
    log "Registered macOS LaunchAgent: $LAUNCH_AGENT_PLIST"
  else
    mkdir -p "$(dirname "$SYSTEMD_UNIT_PATH")" "$HOME/.gemini-enterprise-ide"
    cat > "$SYSTEMD_UNIT_PATH" <<EOF
[Unit]
Description=Gemini Enterprise IDE Standalone MCP Hub
After=network-online.target

[Service]
Type=simple
ExecStart="${node_bin}" "${HUB_MJS_PATH}" run
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user daemon-reload >/dev/null 2>&1 || true
      systemctl --user enable --now gemini-enterprise-ide-hub.service >/dev/null 2>&1 || \
        warn "systemd user unit written to $SYSTEMD_UNIT_PATH; start manually with 'ge-hub start'."
      log "Registered systemd --user service: $SYSTEMD_UNIT_PATH"
    else
      warn "systemctl not found; unit saved at $SYSTEMD_UNIT_PATH. Start manually with 'ge-hub start'."
    fi
  fi
}

run_uninstall() {
  log "Starting uninstall..."

  if [ -x "$SHIM_PATH" ]; then
    "$SHIM_PATH" uninstall-service >/dev/null 2>&1 || true
    "$SHIM_PATH" stop >/dev/null 2>&1 || true
  fi

  if [ "$PLATFORM" = "macos" ]; then
    if [ -f "$LAUNCH_AGENT_PLIST" ]; then
      launchctl bootout "gui/$(id -u)" "$LAUNCH_AGENT_PLIST" >/dev/null 2>&1 || \
        launchctl unload -w "$LAUNCH_AGENT_PLIST" >/dev/null 2>&1 || true
      rm -f "$LAUNCH_AGENT_PLIST"
      log "Removed LaunchAgent: $LAUNCH_AGENT_PLIST"
    fi
  else
    if [ -f "$SYSTEMD_UNIT_PATH" ]; then
      if command -v systemctl >/dev/null 2>&1; then
        systemctl --user disable --now gemini-enterprise-ide-hub.service >/dev/null 2>&1 || true
      fi
      rm -f "$SYSTEMD_UNIT_PATH"
      if command -v systemctl >/dev/null 2>&1; then
        systemctl --user daemon-reload >/dev/null 2>&1 || true
      fi
      log "Removed systemd user service: $SYSTEMD_UNIT_PATH"
    fi
  fi

  if [ -e "$SHIM_PATH" ]; then
    rm -f "$SHIM_PATH"
    log "Removed CLI shim: $SHIM_PATH"
  fi

  local code_cmd=""
  if code_cmd="$(find_code_cli 2>/dev/null)"; then
    local ext_id=""
    for ext_id in local.gemini-enterprise-ide local.vscode-mcp-bridge; do
      log "Uninstalling VS Code extension '$ext_id'..."
      "$code_cmd" --uninstall-extension "$ext_id" >/dev/null 2>&1 || true
    done
  fi

  local dir=""
  for dir in "$DATA_DIR" "$PORTABLE_NODE_DIR" "$HOME/.vscode-mcp-bridge"; do
    if [ -d "$dir" ]; then
      rm -rf "$dir"
      log "Removed: $dir"
    fi
  done

  if [ -d "$HOME/.local/share/gemini-enterprise-ide" ]; then
    rmdir "$HOME/.local/share/gemini-enterprise-ide" >/dev/null 2>&1 || true
  fi

  cat <<'EOF'

====================================================================
  Gemini Enterprise IDE - Uninstall Complete
====================================================================
  1) Remove "Supper Assistant GE" from chrome://extensions / edge://extensions
     and/or Firefox about:debugging if loaded.
  2) Reload VS Code (Cmd/Ctrl+Shift+P -> Developer: Reload Window) if installed.
  3) User config (~/.gemini-enterprise-ide) was preserved; delete it
     manually if you also want to wipe workspaces and auth tokens.
====================================================================
EOF
}

if [ "$UNINSTALL" = "1" ]; then
  run_uninstall
  exit 0
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/GeminiEnterpriseIDE-setup-XXXXXX")"
cleanup() {
  if [ -n "${TMP_DIR:-}" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

TARBALL_NAME="GeminiEnterpriseIDE-latest.tar.gz"
SUM_NAME="checksums.sha256"
TARBALL_PATH="$TMP_DIR/$TARBALL_NAME"
SUM_PATH="$TMP_DIR/$SUM_NAME"
EXTRACT_DIR="$TMP_DIR/extracted"

TARBALL_URL="$DOWNLOAD_BASE/$TARBALL_NAME"
SUM_URL="$DOWNLOAD_BASE/$SUM_NAME"

log "Downloading $TARBALL_URL ..."
download_file "$TARBALL_URL" "$TARBALL_PATH"

log "Downloading $SUM_URL ..."
download_file "$SUM_URL" "$SUM_PATH"

EXPECTED_HASH="$(lookup_expected_sha256 "$SUM_PATH" "$TARBALL_NAME" || true)"
if [ -z "$EXPECTED_HASH" ]; then
  die "Security verification failed: '$TARBALL_NAME' entry was not found in $SUM_NAME."
fi

ACTUAL_HASH="$(sha256_file "$TARBALL_PATH")"
if [ "$ACTUAL_HASH" != "$EXPECTED_HASH" ]; then
  die "Security verification failed: SHA256 mismatch for $TARBALL_NAME (expected $EXPECTED_HASH, actual $ACTUAL_HASH)."
fi

log "SHA256 verified: $ACTUAL_HASH"
log "Extracting release archive..."
mkdir -p "$EXTRACT_DIR"
tar -xzf "$TARBALL_PATH" -C "$EXTRACT_DIR"

PAYLOAD_ROOT=""
if [ -d "$EXTRACT_DIR/browser-extension" ] || [ -f "$EXTRACT_DIR/ge-hub.mjs" ]; then
  PAYLOAD_ROOT="$EXTRACT_DIR"
else
  for candidate in "$EXTRACT_DIR"/*; do
    if [ -d "$candidate" ] && { [ -d "$candidate/browser-extension" ] || [ -f "$candidate/ge-hub.mjs" ]; }; then
      PAYLOAD_ROOT="$candidate"
      break
    fi
  done
fi

if [ -z "$PAYLOAD_ROOT" ]; then
  die "Extracted archive does not contain browser-extension/ or ge-hub.mjs under $EXTRACT_DIR."
fi

if [ "$DRY_RUN" = "1" ]; then
  log "Dry run archive verified at: $PAYLOAD_ROOT"
  printf 'DRY_RUN_VERIFIED\n'
  exit 0
fi

CODE_CLI="$(find_code_cli 2>/dev/null || true)"
EFFECTIVE_MODE="$MODE"
if [ "$MODE" = "auto" ]; then
  if [ -n "$CODE_CLI" ]; then
    EFFECTIVE_MODE="auto-vscode"
  else
    EFFECTIVE_MODE="daemon"
    log "VS Code CLI (code) not detected -- switching automatically to standalone Daemon mode."
  fi
fi

NODE_BIN="$(find_node_ge_20 2>/dev/null || true)"
if [ -z "$NODE_BIN" ]; then
  if [ "$BOOTSTRAP_NODE" = "1" ]; then
    NODE_BIN="$(bootstrap_portable_node || true)"
  fi
fi

if [ -z "$NODE_BIN" ]; then
  if [ "$EFFECTIVE_MODE" = "daemon" ] || [ "$EFFECTIVE_MODE" = "both" ]; then
    warn "Node.js >= 20 is required for the standalone ge-hub daemon."
    if [ "$PLATFORM" = "macos" ]; then
      warn "Install via Homebrew ('brew install node@22') or re-run with '--bootstrap-node' for zero-sudo portable Node 22."
    else
      warn "Install Node 22 via your package manager / nvm, or re-run with '--bootstrap-node' for zero-sudo portable Node 22."
    fi
  else
    warn "Node.js >= 20 not found in PATH; ge-hub CLI will need Node >= 20 (re-run with '--bootstrap-node' for portable Node 22)."
  fi
fi

mkdir -p "$DATA_DIR/bin" "$BIN_DIR"

if [ -f "$PAYLOAD_ROOT/ge-hub.mjs" ]; then
  cp -f "$PAYLOAD_ROOT/ge-hub.mjs" "$HUB_MJS_PATH"
  chmod 0755 "$HUB_MJS_PATH"
  cat > "$SHIM_PATH" <<EOF
#!/usr/bin/env bash
set -euo pipefail
NODE_BIN=""
if [ -x "${PORTABLE_NODE_DIR}/bin/node" ]; then
  NODE_BIN="${PORTABLE_NODE_DIR}/bin/node"
elif command -v node >/dev/null 2>&1; then
  NODE_BIN="\$(command -v node)"
elif [ -x "/opt/homebrew/bin/node" ]; then
  NODE_BIN="/opt/homebrew/bin/node"
elif [ -x "/usr/local/bin/node" ]; then
  NODE_BIN="/usr/local/bin/node"
else
  printf 'ge-hub requires Node.js >= 20 in PATH or %s\n' "${PORTABLE_NODE_DIR}/bin/node" >&2
  exit 1
fi
exec "\$NODE_BIN" "${HUB_MJS_PATH}" "\$@"
EOF
  chmod 0755 "$SHIM_PATH"
  log "Installed standalone CLI: $SHIM_PATH"
fi

if [ -d "$PAYLOAD_ROOT/browser-extension" ]; then
  rm -rf "$CHROMIUM_EXT_DIR"
  cp -R "$PAYLOAD_ROOT/browser-extension" "$CHROMIUM_EXT_DIR"
  log "Staged Chromium extension: $CHROMIUM_EXT_DIR"
fi

FIREFOX_XPI_STAGED=""
if [ -d "$PAYLOAD_ROOT/browser-extension-firefox" ]; then
  rm -rf "$FIREFOX_EXT_DIR"
  cp -R "$PAYLOAD_ROOT/browser-extension-firefox" "$FIREFOX_EXT_DIR"
  log "Staged Firefox MV3 extension: $FIREFOX_EXT_DIR"
fi

for xpi in "$PAYLOAD_ROOT"/SupperAssistantGE-firefox-*.xpi; do
  if [ -f "$xpi" ]; then
    cp -f "$xpi" "$DATA_DIR/"
    FIREFOX_XPI_STAGED="$DATA_DIR/$(basename "$xpi")"
    log "Staged Firefox XPI: $FIREFOX_XPI_STAGED"
  fi
done

VSIX_INSTALLED=0
if [ "$EFFECTIVE_MODE" = "auto-vscode" ] || [ "$EFFECTIVE_MODE" = "vscode" ] || [ "$EFFECTIVE_MODE" = "both" ]; then
  VSIX_FILE=""
  for candidate in "$PAYLOAD_ROOT"/gemini-enterprise-ide-*.vsix; do
    if [ -f "$candidate" ]; then
      VSIX_FILE="$candidate"
      break
    fi
  done

  if [ -z "$CODE_CLI" ]; then
    if [ "$EFFECTIVE_MODE" = "vscode" ]; then
      die "VS Code CLI (code) was not found. Install VS Code or use '--mode daemon'."
    else
      warn "VS Code CLI (code) not found; skipping VSIX install and continuing with ge-hub daemon."
    fi
  elif [ -n "$VSIX_FILE" ]; then
    log "Installing VS Code extension: $(basename "$VSIX_FILE")..."
    "$CODE_CLI" --install-extension "$VSIX_FILE" --force
    VSIX_INSTALLED=1
  else
    warn "No .vsix package found in archive; skipping VS Code extension install."
  fi
fi

if [ -n "$NODE_BIN" ] && [ -x "$SHIM_PATH" ]; then
  if [ "${#WORKSPACES[@]}" -gt 0 ]; then
    for ws in "${WORKSPACES[@]}"; do
      abs_ws="$(resolve_abs_dir "$ws")"
      log "Registering workspace: $abs_ws"
      "$SHIM_PATH" workspace add "$abs_ws" || warn "Could not register workspace '$abs_ws'."
    done
  fi

  if [ "$EFFECTIVE_MODE" = "daemon" ] || [ "$EFFECTIVE_MODE" = "both" ]; then
    if [ "$NO_SERVICE" != "1" ]; then
      if ! "$SHIM_PATH" install-service >/dev/null 2>&1; then
        install_service_fallback "$NODE_BIN"
      else
        log "Registered background service via ge-hub install-service."
      fi
    fi
    "$SHIM_PATH" start >/dev/null 2>&1 || true
  fi
fi

PATH_NOTE=""
case ":${PATH}:" in
  *":${BIN_DIR}:"*) ;;
  *) PATH_NOTE="Add to your shell profile (~/.zshrc or ~/.bashrc): export PATH=\"\$HOME/.local/bin:\$PATH\"" ;;
esac

cat <<EOF

====================================================================
  Gemini Enterprise IDE - Installed! (mode: ${EFFECTIVE_MODE}, OS: ${PLATFORM}/${ARCH_NAME})
====================================================================
EOF

if [ "$BROWSER" = "auto" ] || [ "$BROWSER" = "all" ] || [ "$BROWSER" = "chrome" ] || [ "$BROWSER" = "edge" ]; then
  cat <<EOF
  [Chrome / Edge / Brave / Arc]
    1) Open chrome://extensions (or edge://extensions / brave://extensions)
    2) Enable "Developer mode" -> Click "Load unpacked"
    3) Select folder:
       ${CHROMIUM_EXT_DIR}
EOF
fi

if [ "$BROWSER" = "auto" ] || [ "$BROWSER" = "all" ] || [ "$BROWSER" = "firefox" ]; then
  cat <<EOF
  [Firefox MV3]
    1) Open about:debugging#/runtime/this-firefox
    2) Click "Load Temporary Add-on..." and select:
       ${FIREFOX_EXT_DIR}/manifest.json
EOF
  if [ -n "$FIREFOX_XPI_STAGED" ]; then
    cat <<EOF
    (Firefox Developer Edition / Nightly: you can also install the XPI:
       ${FIREFOX_XPI_STAGED})
EOF
  fi
fi

if [ "$VSIX_INSTALLED" = "1" ]; then
  cat <<'EOF'
  [VS Code]
    Reload VS Code (Cmd/Ctrl+Shift+P -> Developer: Reload Window)
    and click "Gemini Chat" on the bottom status bar.
EOF
fi

cat <<'EOF'
  [Standalone Daemon / Any IDE (Vim, Neovim, JetBrains, Zed, Terminal)]
    ge-hub workspace add /path/to/your/repo
    ge-hub start
    ge-hub status
    ge-hub open-chat
    ge-hub doctor
EOF

if [ -n "$PATH_NOTE" ]; then
  printf '  [PATH] %s\n' "$PATH_NOTE"
fi

printf '====================================================================\n'
