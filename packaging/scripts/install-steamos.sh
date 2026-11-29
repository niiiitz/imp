#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# IMP (org.imp.player) — 100% Userland SteamOS Installer
# Target: Steam Deck, Steam Machine, Steam Frame (VR SteamOS), and Linux Desktop
# Zero root/immutable-OS modifications (`steamos-readonly` stays enabled!)
# ==============================================================================

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# If invoked via `sudo`, resolve the real non-root desktop user (`SUDO_USER` or `deck`)
# so files in `~/.local/share/imp`, `~/.config/imp`, and `~/homebrew/plugins/imp-decky`
# are NEVER left owned by `root:root` (which would block future 1-click userland self-updates).
if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
  REAL_USER="${SUDO_USER:-}"
  if [[ -z "${REAL_USER}" || "${REAL_USER}" == "root" ]]; then
    if id "deck" >/dev/null 2>&1; then
      REAL_USER="deck"
    fi
  fi
  if [[ -n "${REAL_USER}" && "${REAL_USER}" != "root" ]]; then
    REAL_UID="$(id -u "${REAL_USER}")"
    REAL_GID="$(id -g "${REAL_USER}")"
    REAL_HOME="$(getent passwd "${REAL_USER}" 2>/dev/null | cut -d: -f6 || echo "/home/${REAL_USER}")"
    export HOME="${REAL_HOME:-/home/${REAL_USER}}"
    export XDG_RUNTIME_DIR="/run/user/${REAL_UID}"
    export DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/${REAL_UID}/bus"
  else
    REAL_USER="$(whoami)"
    REAL_UID="$(id -u)"
    REAL_GID="$(id -g)"
  fi
else
  REAL_USER="$(whoami)"
  REAL_UID="$(id -u)"
  REAL_GID="$(id -g)"
fi

run_user_systemctl() {
  if [[ "${EUID:-$(id -u)}" -eq 0 && "${REAL_USER}" != "root" ]]; then
    if command -v runuser >/dev/null 2>&1; then
      runuser -u "${REAL_USER}" -- env \
        XDG_RUNTIME_DIR="/run/user/${REAL_UID}" \
        DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/${REAL_UID}/bus" \
        systemctl --user "$@"
    else
      su -s /bin/sh "${REAL_USER}" -c 'XDG_RUNTIME_DIR="$1" DBUS_SESSION_BUS_ADDRESS="$2" shift 2; exec systemctl --user "$@"' sh \
        "/run/user/${REAL_UID}" "unix:path=/run/user/${REAL_UID}/bus" "$@"
    fi
  else
    systemctl --user "$@"
  fi
}

# Detect whether we are running from a packaged release bundle or the git repo
if [[ -f "${SCRIPT_DIR}/bin/imp" ]]; then
  BUNDLE_ROOT="${SCRIPT_DIR}"
  BIN_SRC="${BUNDLE_ROOT}/bin/imp"
  UNINSTALL_SRC="${BUNDLE_ROOT}/uninstall-steamos.sh"
  UI_SRC="${BUNDLE_ROOT}/ui"
  SERVICE_SRC="${BUNDLE_ROOT}/systemd/imp.service"
  DESKTOP_SRC="${BUNDLE_ROOT}/desktop/org.imp.player.desktop"
  VRMANIFEST_SRC="${BUNDLE_ROOT}/openvr/org.imp.player.vrmanifest"
  DECKY_SRC="${BUNDLE_ROOT}/imp-decky"
else
  REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
  BIN_SRC="${REPO_ROOT}/target/release/imp"
  UNINSTALL_SRC="${REPO_ROOT}/packaging/scripts/uninstall-steamos.sh"
  UI_SRC="${REPO_ROOT}/ui/dist"
  SERVICE_SRC="${REPO_ROOT}/packaging/systemd/imp.service"
  DESKTOP_SRC="${REPO_ROOT}/packaging/desktop/org.imp.player.desktop"
  VRMANIFEST_SRC="${REPO_ROOT}/packaging/openvr/org.imp.player.vrmanifest"
  DECKY_SRC="${REPO_ROOT}/decky-plugin"
fi

INSTALL_ROOT="${HOME}/.local/share/imp"
BIN_DEST="${INSTALL_ROOT}/bin"
UI_DEST="${INSTALL_ROOT}/ui"
LOCAL_BIN="${HOME}/.local/bin"
SYSTEMD_USER_DIR="${HOME}/.config/systemd/user"
APPLICATIONS_DIR="${HOME}/.local/share/applications"
DECKY_PLUGINS_DIR="${HOME}/homebrew/plugins"

echo "============================================================"
echo " Installing IMP (org.imp.player) into Userland"
echo "============================================================"

if [[ ! -f "${BIN_SRC}" ]]; then
  echo "❌ Error: IMP binary not found at ${BIN_SRC}"
  echo "   Run ./packaging/scripts/package-release.sh first."
  exit 1
fi

if [[ ! -f "${UI_SRC}/index.html" ]]; then
  echo "❌ Error: Built UI bundle not found at ${UI_SRC}/index.html"
  echo "   Run 'npm run build:ui' or ./packaging/scripts/package-release.sh first."
  exit 1
fi

# 1. Create userland directories
mkdir -p "${BIN_DEST}" "${UI_DEST}" "${INSTALL_ROOT}/lib" "${LOCAL_BIN}" "${SYSTEMD_USER_DIR}" "${APPLICATIONS_DIR}"
chmod 0700 "${INSTALL_ROOT}"
if [[ -d "${SCRIPT_DIR}/lib" ]]; then
  cp -f "${SCRIPT_DIR}/lib/"* "${INSTALL_ROOT}/lib/" >/dev/null 2>&1 || true
fi

# 1b. Auto-discover and stage libwidevinecdm.so into ~/.local/share/imp/lib/ if present on system
if [[ ! -f "${INSTALL_ROOT}/lib/libwidevinecdm.so" ]]; then
  FOUND_CDM="$(find "${HOME}/.var/app/org.mozilla.firefox/.mozilla/firefox" \
                    "${HOME}/.mozilla/firefox" \
                    "${HOME}/.var/app/com.google.Chrome/config/google-chrome/WidevineCdm" \
                    "${HOME}/.config/google-chrome/WidevineCdm" \
                    /opt/google/chrome/WidevineCdm \
                    /usr/lib/chromium \
                    -name "libwidevinecdm.so" -type f 2>/dev/null | head -n 1 || true)"
  if [[ -n "${FOUND_CDM}" && -f "${FOUND_CDM}" ]]; then
    cp "${FOUND_CDM}" "${INSTALL_ROOT}/lib/libwidevinecdm.so" >/dev/null 2>&1 || true
    chmod 0755 "${INSTALL_ROOT}/lib/libwidevinecdm.so" >/dev/null 2>&1 || true
    echo "✓ Staged Widevine CDM:  ${INSTALL_ROOT}/lib/libwidevinecdm.so"
  elif [[ "$(uname -m)" == "x86_64" ]] && command -v curl >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1; then
    TMP_CRX="${INSTALL_ROOT}/lib/.widevine_dl.crx3"
    WV_URL="https://edgedl.me.gvt1.com/edgedl/release2/chrome_component/acqexsh26ysyu3zxeotqtsp63idq_4.10.3112.0/oimompecagnajdejgnnjijobebaeigek_4.10.3112.0_linux64_ad7kyx4q7wx7xknykmkbonbbmnwq.crx3"
    if curl -fsSL --max-time 25 -o "${TMP_CRX}" "${WV_URL}" 2>/dev/null; then
      python3 - "${TMP_CRX}" "${INSTALL_ROOT}/lib/libwidevinecdm.so" <<'PYEOF' || true
import sys, zipfile, os, io
crx_path, dest_path = sys.argv[1], sys.argv[2]
data = open(crx_path, "rb").read()
pk_idx = data.find(b"PK\x03\x04")
if pk_idx >= 0:
    with zipfile.ZipFile(io.BytesIO(data[pk_idx:])) as zf:
        for name in zf.namelist():
            if name.endswith("libwidevinecdm.so"):
                out = zf.read(name)
                open(dest_path, "wb").write(out)
                os.chmod(dest_path, 0o755)
                break
PYEOF
      rm -f "${TMP_CRX}" >/dev/null 2>&1 || true
      if [[ -f "${INSTALL_ROOT}/lib/libwidevinecdm.so" ]]; then
        echo "✓ Provisioned Widevine: ${INSTALL_ROOT}/lib/libwidevinecdm.so (4.10.3112.0)"
      fi
    fi
  elif [[ "$(uname -m)" == "aarch64" ]] && command -v curl >/dev/null 2>&1 && command -v tar >/dev/null 2>&1; then
    TMP_DEB="${INSTALL_ROOT}/lib/.widevine_arm64.deb"
    TMP_EXT="${INSTALL_ROOT}/lib/.widevine_ext"
    WV_ARM_URL="https://archive.raspberrypi.com/debian/pool/main/w/widevine/libwidevinecdm0_4.10.2662.3+1_arm64.deb"
    if curl -fsSL --max-time 35 -o "${TMP_DEB}" "${WV_ARM_URL}" 2>/dev/null; then
      rm -rf "${TMP_EXT}" && mkdir -p "${TMP_EXT}"
      if command -v bsdtar >/dev/null 2>&1; then
        bsdtar -xf "${TMP_DEB}" -C "${TMP_EXT}" 2>/dev/null || true
      elif command -v ar >/dev/null 2>&1; then
        (cd "${TMP_EXT}" && ar x "${TMP_DEB}") 2>/dev/null || true
      fi
      if [[ -f "${TMP_EXT}/data.tar.xz" ]]; then
        tar -xf "${TMP_EXT}/data.tar.xz" -C "${TMP_EXT}" 2>/dev/null || true
        ARM_SO="$(find "${TMP_EXT}" -name "libwidevinecdm.so" -type f 2>/dev/null | head -n 1 || true)"
        if [[ -n "${ARM_SO}" && -f "${ARM_SO}" ]]; then
          cp -L "${ARM_SO}" "${INSTALL_ROOT}/lib/libwidevinecdm.so" >/dev/null 2>&1 || true
          chmod 0755 "${INSTALL_ROOT}/lib/libwidevinecdm.so" >/dev/null 2>&1 || true
          echo "✓ Provisioned Widevine: ${INSTALL_ROOT}/lib/libwidevinecdm.so (ARM64 4.10.2662.3)"
        fi
      fi
      rm -rf "${TMP_DEB}" "${TMP_EXT}" >/dev/null 2>&1 || true
    fi
  fi
fi

# 2. Stop running service, legacy simp.service, standalone daemon, and orphaned Widevine worker before replacing binary
if command -v systemctl >/dev/null 2>&1; then
  run_user_systemctl stop imp.service >/dev/null 2>&1 || true
  run_user_systemctl disable --now simp.service >/dev/null 2>&1 || true
fi
pkill -f "imp --daemon" >/dev/null 2>&1 || true
pkill -f "simp --daemon" >/dev/null 2>&1 || true
pkill -f "simp-widevine-worker" >/dev/null 2>&1 || true
pkill -f "18888/?worker=apple" >/dev/null 2>&1 || true
rm -f "${HOME}/.local/share/imp/simp-widevine-worker/lock" \
      "${HOME}/.local/share/imp/simp-widevine-worker/.parentlock" \
      "${HOME}/.local/share/imp/simp-widevine-worker/parent.lock" \
      "${HOME}/.local/share/imp/simp-widevine-worker/SingletonLock" \
      "${HOME}/.local/share/imp/simp-widevine-worker/SingletonCookie" \
      "${HOME}/.local/share/imp/simp-widevine-worker/SingletonSocket" >/dev/null 2>&1 || true
sleep 0.3

# 3. Install binary, uninstaller & CLI symlink
install -m 0755 "${BIN_SRC}" "${BIN_DEST}/imp"
if [[ -f "${UNINSTALL_SRC}" ]]; then
  install -m 0755 "${UNINSTALL_SRC}" "${BIN_DEST}/uninstall-steamos.sh"
fi
ln -sf "${BIN_DEST}/imp" "${LOCAL_BIN}/imp"
if [[ -w "/usr/local/bin" ]]; then
  ln -sf "${BIN_DEST}/imp" "/usr/local/bin/imp" >/dev/null 2>&1 || true
fi

# Ensure ~/.local/bin is in the user's shell PATH so `imp` and `whereis imp` always work
for rc_file in "${HOME}/.bashrc" "${HOME}/.profile"; do
  if [[ -f "${rc_file}" ]]; then
    if ! grep -q '\.local/bin' "${rc_file}" 2>/dev/null; then
      printf '\n# Added by IMP installer\nexport PATH="$HOME/.local/bin:$PATH"\n' >> "${rc_file}"
      if [[ "${EUID:-$(id -u)}" -eq 0 && "${REAL_USER}" != "root" ]]; then
        chown "${REAL_UID}:${REAL_GID}" "${rc_file}" >/dev/null 2>&1 || true
      fi
    fi
  fi
done
echo "✓ Installed binary:     ${BIN_DEST}/imp"

# 4. Install self-hosted production UI (:18888)
rm -rf "${UI_DEST:?}/"*
cp -r "${UI_SRC}/"* "${UI_DEST}/"
echo "✓ Installed Web UI:     ${UI_DEST}"

# 5. Install FreeDesktop / KDE Plasma / Steam Frame Icons & Desktop Launcher (.desktop)
mkdir -p "${HOME}/.local/share/icons" "${HOME}/.local/share/pixmaps"
for sz in 16 32 48 64 128 256 512 1024; do
  SZ_DIR="${HOME}/.local/share/icons/hicolor/${sz}x${sz}/apps"
  mkdir -p "${SZ_DIR}"
  SRC_PNG="${UI_DEST}/simp-icon-${sz}.png"
  if [[ "${sz}" == "1024" ]]; then
    SRC_PNG="${UI_DEST}/simp-icon-dark.png"
  fi
  if [[ -f "${SRC_PNG}" ]]; then
    cp "${SRC_PNG}" "${SZ_DIR}/org.imp.player.png"
    cp "${SRC_PNG}" "${SZ_DIR}/imp-player-ui.png"
    cp "${SRC_PNG}" "${SZ_DIR}/imp.png"
  elif [[ -f "${UI_DEST}/simp-icon-dark.png" ]]; then
    cp "${UI_DEST}/simp-icon-dark.png" "${SZ_DIR}/org.imp.player.png"
    cp "${UI_DEST}/simp-icon-dark.png" "${SZ_DIR}/imp-player-ui.png"
    cp "${UI_DEST}/simp-icon-dark.png" "${SZ_DIR}/imp.png"
  fi
done

PRIMARY_ICON="${UI_DEST}/simp-icon-dark.png"
if [[ ! -f "${PRIMARY_ICON}" ]]; then
  PRIMARY_ICON="${UI_DEST}/simp-icon-512.png"
fi
if [[ ! -f "${PRIMARY_ICON}" ]]; then
  PRIMARY_ICON="${UI_DEST}/simp-icon-256.png"
fi
if [[ -f "${PRIMARY_ICON}" ]]; then
  cp "${PRIMARY_ICON}" "${HOME}/.local/share/icons/org.imp.player.png"
  cp "${PRIMARY_ICON}" "${HOME}/.local/share/pixmaps/org.imp.player.png"
  cp "${PRIMARY_ICON}" "${HOME}/.local/share/pixmaps/imp-player-ui.png"
  cp "${PRIMARY_ICON}" "${HOME}/.local/share/pixmaps/imp.png"
fi

if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -f -t "${HOME}/.local/share/icons/hicolor" >/dev/null 2>&1 || true
fi

DESKTOP_ICON="org.imp.player"
if [[ -f "${HOME}/.local/share/icons/org.imp.player.png" ]]; then
  DESKTOP_ICON="${HOME}/.local/share/icons/org.imp.player.png"
fi

DESKTOP_DEST="${APPLICATIONS_DIR}/org.imp.player.desktop"
rm -f "${APPLICATIONS_DIR}/org.simp.player.desktop" >/dev/null 2>&1 || true
sed \
  -e "s|__IMP_BIN__|${BIN_DEST}/imp|g" \
  -e "s|__IMP_ICON__|${DESKTOP_ICON}|g" \
  -e "s|__SIMP_BIN__|${BIN_DEST}/imp|g" \
  -e "s|__SIMP_ICON__|${DESKTOP_ICON}|g" \
  "${DESKTOP_SRC}" > "${DESKTOP_DEST}"
chmod 0755 "${DESKTOP_DEST}"

# Also create hidden Wayland/X11 app_id mappings so KWin & SteamVR Quick Launch Bar / App Launch History
# always resolve Chromium `--app=http://127.0.0.1:18888` and `--class=org.imp.player` windows to the IMP icon.
for alias_id in "imp-player-ui" "imp" "chrome-127.0.0.1__-Default" "chrome-http___127.0.0.1_18888_-Default" "127.0.0.1"; do
  WAYLAND_ALIAS_DEST="${APPLICATIONS_DIR}/${alias_id}.desktop"
  cat > "${WAYLAND_ALIAS_DEST}" <<EOF
[Desktop Entry]
Type=Application
Name=IMP
Exec=${BIN_DEST}/imp
Icon=${DESKTOP_ICON}
NoDisplay=true
StartupWMClass=${alias_id}
EOF
  chmod 0644 "${WAYLAND_ALIAS_DEST}"
done

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "${APPLICATIONS_DIR}" >/dev/null 2>&1 || true
fi
echo "✓ Installed launcher:   ${DESKTOP_DEST}"

# 5b. Install OpenVR / SteamVR Application Manifest (`org.imp.player.vrmanifest`) + Action Bindings for Steam Frame & VR
OPENVR_DEST_DIR="${INSTALL_ROOT}/openvr"
mkdir -p "${OPENVR_DEST_DIR}"
if [[ -f "${PRIMARY_ICON}" ]]; then
  cp "${PRIMARY_ICON}" "${OPENVR_DEST_DIR}/simp-icon-dark.png"
  cp "${PRIMARY_ICON}" "${OPENVR_DEST_DIR}/simp-icon-512.png"
  cp "${PRIMARY_ICON}" "${OPENVR_DEST_DIR}/simp-icon-256.png"
fi
VRMANIFEST_DIR="$(dirname "${VRMANIFEST_SRC}")"
for vr_json in "${VRMANIFEST_DIR}"/*.json; do
  if [[ -f "${vr_json}" ]]; then
    cp "${vr_json}" "${OPENVR_DEST_DIR}/"
    chmod 0644 "${OPENVR_DEST_DIR}/$(basename "${vr_json}")"
  fi
done
if [[ -f "${VRMANIFEST_SRC}" ]]; then
  sed \
    -e "s|__IMP_BIN__|${BIN_DEST}/imp|g" \
    -e "s|__IMP_ACTIONS__|${OPENVR_DEST_DIR}/actions.json|g" \
    -e "s|__IMP_ICON__|${OPENVR_DEST_DIR}/simp-icon-dark.png|g" \
    -e "s|__SIMP_BIN__|${BIN_DEST}/imp|g" \
    -e "s|__SIMP_ACTIONS__|${OPENVR_DEST_DIR}/actions.json|g" \
    -e "s|__SIMP_ICON__|${OPENVR_DEST_DIR}/simp-icon-dark.png|g" \
    "${VRMANIFEST_SRC}" > "${OPENVR_DEST_DIR}/org.imp.player.vrmanifest"
  chmod 0644 "${OPENVR_DEST_DIR}/org.imp.player.vrmanifest"
  # Register IMP's `.vrmanifest` in SteamVR's `appconfig.json` when present so SteamVR loads VR controller bindings automatically
  for steam_cfg_dir in "${HOME}/.steam/steam/config" "${HOME}/.local/share/Steam/config"; do
    if [[ -d "${steam_cfg_dir}" ]] && command -v python3 >/dev/null 2>&1; then
      APPCONFIG_PATH="${steam_cfg_dir}/appconfig.json" \
      MANIFEST_PATH="${OPENVR_DEST_DIR}/org.imp.player.vrmanifest" \
      python3 - <<'PY' >/dev/null 2>&1 || true
import json, os
p = os.environ["APPCONFIG_PATH"]
m = os.environ["MANIFEST_PATH"]
data = {}
if os.path.isfile(p):
    try:
        with open(p, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        data = {}
paths = data.get("manifest_paths")
if not isinstance(paths, list):
    paths = []
if m not in paths:
    paths.append(m)
    data["manifest_paths"] = paths
    with open(p, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=3)
        f.write("\n")
PY
    fi
  done
  echo "✓ Installed OpenVR:     ${OPENVR_DEST_DIR}/org.imp.player.vrmanifest"
fi

# 6. Install and start systemd user service
cp "${SERVICE_SRC}" "${SYSTEMD_USER_DIR}/imp.service"
chmod 0644 "${SYSTEMD_USER_DIR}/imp.service"

# Ensure all userland directories and files belong to REAL_USER (even if script was run with `sudo`)
if [[ "${EUID:-$(id -u)}" -eq 0 && "${REAL_USER}" != "root" ]]; then
  chown -R "${REAL_UID}:${REAL_GID}" "${INSTALL_ROOT}" "${SYSTEMD_USER_DIR}" "${APPLICATIONS_DIR}" "${HOME}/.local/share/icons" >/dev/null 2>&1 || true
  chown -h "${REAL_UID}:${REAL_GID}" "${LOCAL_BIN}/imp" >/dev/null 2>&1 || true
  if [[ -d "${HOME}/.config/imp" ]]; then
    chown -R "${REAL_UID}:${REAL_GID}" "${HOME}/.config/imp" >/dev/null 2>&1 || true
  fi
fi

if command -v systemctl >/dev/null 2>&1 && run_user_systemctl status >/dev/null 2>&1; then
  run_user_systemctl daemon-reload
  run_user_systemctl enable imp.service --now
  run_user_systemctl restart imp.service
  echo "✓ Enabled & started:    systemd user unit (hardened imp.service)"
else
  echo "ℹ systemd user bus not active in this shell (hardened unit staged at ${SYSTEMD_USER_DIR}/imp.service); launch with: imp --daemon"
fi

# 7. Decky Loader plugin installation (enabled by default on x86_64 Steam Deck / gamescope when ~/homebrew/plugins exists; skipped on aarch64 Steam Frame)
if [[ "$(uname -m)" == "aarch64" ]]; then
  DEFAULT_INSTALL_DECKY="0"
else
  DEFAULT_INSTALL_DECKY="1"
fi

if [[ -d "${DECKY_SRC}" ]]; then
  rm -rf "${INSTALL_ROOT}/decky-staged"
  mkdir -p "${INSTALL_ROOT}/decky-staged/dist"
  cp "${DECKY_SRC}/plugin.json" "${INSTALL_ROOT}/decky-staged/" 2>/dev/null || true
  cp "${DECKY_SRC}/package.json" "${INSTALL_ROOT}/decky-staged/" 2>/dev/null || true
  cp "${DECKY_SRC}/main.py" "${INSTALL_ROOT}/decky-staged/" 2>/dev/null || true
  if [[ -f "${DECKY_SRC}/dist/index.js" ]]; then
    cp "${DECKY_SRC}/dist/"* "${INSTALL_ROOT}/decky-staged/dist/" 2>/dev/null || true
  fi
  chmod 0755 "${INSTALL_ROOT}/decky-staged" "${INSTALL_ROOT}/decky-staged/dist" 2>/dev/null || true
  chmod 0644 "${INSTALL_ROOT}/decky-staged/"* "${INSTALL_ROOT}/decky-staged/dist/"* 2>/dev/null || true
  chmod 0755 "${INSTALL_ROOT}/decky-staged/main.py" 2>/dev/null || true
  if [[ "${EUID:-$(id -u)}" -eq 0 && "${REAL_USER}" != "root" ]]; then
    chown -R "${REAL_UID}:${REAL_GID}" "${INSTALL_ROOT}/decky-staged" >/dev/null 2>&1 || true
  fi
fi

INSTALL_DECKY_FLAG="${IMP_INSTALL_DECKY:-${SIMP_INSTALL_DECKY:-${DEFAULT_INSTALL_DECKY}}}"
if [[ "${INSTALL_DECKY_FLAG}" == "1" && -d "${DECKY_PLUGINS_DIR}" && -d "${DECKY_SRC}" ]]; then
  DECKY_TARGET="${DECKY_PLUGINS_DIR}/imp-decky"
  if [[ "${EUID:-$(id -u)}" -eq 0 ]] || [[ -w "${DECKY_PLUGINS_DIR}" ]] || [[ -w "${DECKY_TARGET}" ]]; then
    rm -rf "${DECKY_TARGET}/imp-decky" "${DECKY_TARGET}/simp-decky" "${DECKY_TARGET}/bin" "${DECKY_TARGET}/ui"
    mkdir -p "${DECKY_TARGET}/dist"
    cp "${DECKY_SRC}/plugin.json" "${DECKY_TARGET}/"
    cp "${DECKY_SRC}/package.json" "${DECKY_TARGET}/"
    cp "${DECKY_SRC}/main.py" "${DECKY_TARGET}/"
    if [[ -f "${DECKY_SRC}/dist/index.js" ]]; then
      cp "${DECKY_SRC}/dist/"* "${DECKY_TARGET}/dist/"
    fi
    chmod 0755 "${DECKY_TARGET}" "${DECKY_TARGET}/dist" 2>/dev/null || true
    chmod 0644 "${DECKY_TARGET}/"* "${DECKY_TARGET}/dist/"* 2>/dev/null || true
    chmod 0755 "${DECKY_TARGET}/main.py" 2>/dev/null || true
    if [[ "${EUID:-$(id -u)}" -eq 0 && "${REAL_USER}" != "root" ]]; then
      chown -R "${REAL_UID}:${REAL_GID}" "${DECKY_TARGET}" >/dev/null 2>&1 || true
    fi
    echo "✓ Installed Decky QAM:  ${DECKY_TARGET}"
  elif [[ -d "${DECKY_TARGET}" ]]; then
    echo "✓ Staged Decky QAM:     ${INSTALL_ROOT}/decky-staged (Decky Loader will auto-sync on next check)"
  else
    echo "ℹ Decky directory (${DECKY_PLUGINS_DIR}) is not user-writable without elevated privileges."
    echo "   For first-time Decky QAM install without sudo, install imp-decky.zip via Decky Loader's 'Install Plugin from ZIP' menu."
    echo "   Future updates will auto-sync cleanly from ${INSTALL_ROOT}/decky-staged/."
  fi
fi

echo "============================================================"
echo "✅ Imp Installed!"
echo "   • Console UI:   http://127.0.0.1:18888"
echo "   • Launch App:   imp (or 'Imp' in Application Launcher / Add to Steam)"
echo "   • Self-Update:  imp update (or click '🔄 Update Imp' inside the Imp Power/Settings menu)"
echo "   • Uninstall:    ~/.local/share/imp/bin/uninstall-steamos.sh (or packaging/scripts/uninstall-steamos.sh)"
echo "============================================================"

