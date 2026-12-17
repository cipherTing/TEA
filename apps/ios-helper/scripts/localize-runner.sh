#!/usr/bin/env bash
set -euo pipefail

# Injects localized InfoPlist.strings (en, zh-Hans, zh-Hant), display-name keys,
# and compiled AppIcon assets (Assets.car + CFBundleIcons) into the outer XCTRunner
# wrapper bundle (TeaHelperUITests-Runner.app).
#
# Apple's USES_XCTRUNNER generates TeaHelperUITests-Runner.app from its XCTRunner
# template using only Runner/Info.plist inside PlugIns/TeaHelperUITests.xctest/.
# SpringBoard reads the outer Runner.app Info.plist, <lang>.lproj/InfoPlist.strings,
# and compiled Assets.car / CFBundleIcons for the Home Screen and Settings icon.

if [[ $# -ne 1 || -z "$1" ]]; then
  echo "Usage: $(basename "$0") <path/to/TeaHelperUITests-Runner.app>" >&2
  exit 2
fi

RUNNER_APP="$1"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_HELPER_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
LOC_SRC_DIR="${IOS_HELPER_DIR}/Runner/Localization"
ASSETS_SRC_DIR="${IOS_HELPER_DIR}/Runner/Assets.xcassets"
RUNNER_PLIST="${RUNNER_APP}/Info.plist"

if [[ ! -d "${RUNNER_APP}" ]]; then
  echo "error: runner app bundle not found: ${RUNNER_APP}" >&2
  exit 1
fi
if [[ ! -f "${RUNNER_PLIST}" ]]; then
  echo "error: runner Info.plist not found: ${RUNNER_PLIST}" >&2
  exit 1
fi
if [[ ! -d "${LOC_SRC_DIR}" ]]; then
  echo "error: localization source directory not found: ${LOC_SRC_DIR}" >&2
  exit 1
fi
if [[ ! -d "${ASSETS_SRC_DIR}/AppIcon.appiconset" ]]; then
  echo "error: app icon asset catalog not found: ${ASSETS_SRC_DIR}/AppIcon.appiconset" >&2
  exit 1
fi

TMP_ICON_DIR="$(mktemp -d "${TMPDIR:-/tmp}/tea-runner-icon.XXXXXX")"
cleanup_icon_tmp() {
  rm -rf "${TMP_ICON_DIR}"
}
trap cleanup_icon_tmp EXIT
trap 'cleanup_icon_tmp; exit 130' INT
trap 'cleanup_icon_tmp; exit 143' TERM

LOCALES=()
shopt -s nullglob
for lproj_dir in "${LOC_SRC_DIR}"/*.lproj; do
  [[ -d "${lproj_dir}" ]] || continue
  src_strings="${lproj_dir}/InfoPlist.strings"
  if [[ ! -f "${src_strings}" ]]; then
    continue
  fi
  plutil -lint "${src_strings}" >/dev/null
  lproj_name="$(basename "${lproj_dir}")"
  locale="${lproj_name%.lproj}"
  dest_dir="${RUNNER_APP}/${lproj_name}"
  mkdir -p "${dest_dir}"
  plutil -convert binary1 -o "${dest_dir}/InfoPlist.strings" "${src_strings}"
  plutil -lint "${dest_dir}/InfoPlist.strings" >/dev/null
  LOCALES+=("${locale}")
done
shopt -u nullglob

if [[ ${#LOCALES[@]} -eq 0 ]]; then
  echo "error: no *.lproj/InfoPlist.strings found under ${LOC_SRC_DIR}" >&2
  exit 1
fi

TARGET_PLATFORM="$(/usr/libexec/PlistBuddy -c 'Print :DTPlatformName' "${RUNNER_PLIST}" 2>/dev/null || true)"
if [[ "${TARGET_PLATFORM}" != "iphoneos" && "${TARGET_PLATFORM}" != "iphonesimulator" ]]; then
  TARGET_PLATFORM="iphonesimulator"
fi
MIN_IOS_VERSION="$(/usr/libexec/PlistBuddy -c 'Print :MinimumOSVersion' "${RUNNER_PLIST}" 2>/dev/null || true)"
MIN_IOS_VERSION="${MIN_IOS_VERSION:-15.0}"
PARTIAL_ICON_PLIST="${TMP_ICON_DIR}/assetcatalog_generated_info.plist"
ACTOOL_LOG="${TMP_ICON_DIR}/actool.log"

if ! xcrun actool \
  --compile "${RUNNER_APP}" \
  --platform "${TARGET_PLATFORM}" \
  --minimum-deployment-target "${MIN_IOS_VERSION}" \
  --app-icon AppIcon \
  --target-device iphone \
  --target-device ipad \
  --optimization space \
  --compress-pngs \
  --errors \
  --warnings \
  --output-format human-readable-text \
  --output-partial-info-plist "${PARTIAL_ICON_PLIST}" \
  "${ASSETS_SRC_DIR}" >"${ACTOOL_LOG}" 2>&1; then
  echo "error: xcrun actool failed while compiling ${ASSETS_SRC_DIR}:" >&2
  cat "${ACTOOL_LOG}" >&2
  exit 1
fi

if [[ ! -f "${RUNNER_APP}/Assets.car" ]]; then
  echo "error: actool did not emit ${RUNNER_APP}/Assets.car" >&2
  cat "${ACTOOL_LOG}" >&2
  exit 1
fi
if [[ ! -f "${PARTIAL_ICON_PLIST}" ]]; then
  echo "error: actool did not emit partial Info.plist at ${PARTIAL_ICON_PLIST}" >&2
  cat "${ACTOOL_LOG}" >&2
  exit 1
fi

XCTEST_PLIST="${RUNNER_APP}/PlugIns/TeaHelperUITests.xctest/Info.plist"
FALLBACK_SOURCE_PLIST="${IOS_HELPER_DIR}/Runner/Info.plist"

python3 - "${RUNNER_PLIST}" "${PARTIAL_ICON_PLIST}" "${XCTEST_PLIST}" "${FALLBACK_SOURCE_PLIST}" "${LOCALES[@]}" <<'PY'
import os, plistlib, sys, tempfile

plist_path = sys.argv[1]
partial_icon_path = sys.argv[2]
xctest_plist_path = sys.argv[3]
fallback_source_plist_path = sys.argv[4]
locales = sorted(set(sys.argv[5:]))

with open(plist_path, "rb") as fh:
    data = plistlib.load(fh)

with open(partial_icon_path, "rb") as fh:
    icon_meta = plistlib.load(fh)

required_icon_keys = ("CFBundleIcons", "CFBundleIcons~ipad")
missing_keys = [k for k in required_icon_keys if not isinstance(icon_meta.get(k), dict) or not icon_meta[k]]
if missing_keys:
    sys.stderr.write(f"error: actool partial Info.plist missing required icon key(s): {', '.join(missing_keys)}\n")
    sys.exit(1)

version_meta = {}
for candidate in (xctest_plist_path, fallback_source_plist_path):
    if os.path.isfile(candidate):
        with open(candidate, "rb") as fh:
            version_meta = plistlib.load(fh)
        break

short_ver = str(version_meta.get("CFBundleShortVersionString") or "").strip()
bundle_ver = str(version_meta.get("CFBundleVersion") or "").strip()
if short_ver and "$(" not in short_ver:
    data["CFBundleShortVersionString"] = short_ver
if bundle_ver and "$(" not in bundle_ver:
    data["CFBundleVersion"] = bundle_ver

data["CFBundleDevelopmentRegion"] = "en"
data["CFBundleDisplayName"] = "TEA Helper"
data["LSHasLocalizedDisplayName"] = True
data["CFBundleLocalizations"] = locales
for key in required_icon_keys:
    data[key] = icon_meta[key]

plist_dir = os.path.dirname(os.path.abspath(plist_path))
fd, tmp_plist = tempfile.mkstemp(prefix=".Info.plist.", dir=plist_dir)
try:
    with os.fdopen(fd, "wb") as fh:
        plistlib.dump(data, fh, fmt=plistlib.FMT_BINARY)
    os.replace(tmp_plist, plist_path)
except BaseException:
    try:
        os.unlink(tmp_plist)
    except OSError:
        pass
    raise
PY

plutil -lint "${RUNNER_PLIST}" >/dev/null
