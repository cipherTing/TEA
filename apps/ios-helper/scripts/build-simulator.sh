#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_HELPER_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
PROJECT_PATH="${IOS_HELPER_DIR}/TeaIosHelper.xcodeproj"
HOST_PLIST="${IOS_HELPER_DIR}/Host/Info.plist"
SCHEME="TeaIosHelperUITests"

if ! command -v xcodebuild >/dev/null 2>&1; then
  echo "error: xcodebuild is required (install Xcode on macOS)." >&2
  exit 1
fi

HELPER_VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "${HOST_PLIST}" 2>/dev/null || echo "0.1.0")"
HOST_ARCH="$(uname -m)"
XCODE_RAW="$(xcodebuild -version | awk 'NR==1{ver=$2} NR==2{bld=$NF} END{printf "%s-%s", ver, bld}')"
XCODE_TAG="$(printf '%s' "${XCODE_RAW}" | tr -cs 'A-Za-z0-9._-' '-' | sed 's/^-//; s/-$//')"
XCODE_TAG="${XCODE_TAG:-unknown}"

compute_source_hash() {
  python3 - "${IOS_HELPER_DIR}" <<'PY'
import hashlib, os, sys

root = sys.argv[1]
tracked_dirs = [
    os.path.join(root, "Host"),
    os.path.join(root, "Runner"),
    os.path.join(root, "Packages", "TeaIosCore", "Sources"),
]
tracked_files = [
    os.path.join(root, "Packages", "TeaIosCore", "Package.swift"),
    os.path.join(root, "TeaIosHelper.xcodeproj", "project.pbxproj"),
]
exts = (".swift", ".plist", ".pbxproj")

paths = []
for d in tracked_dirs:
    if os.path.isdir(d):
        for dirpath, dirnames, filenames in os.walk(d):
            dirnames.sort()
            for fn in sorted(filenames):
                if fn.endswith(exts):
                    paths.append(os.path.join(dirpath, fn))
for f in tracked_files:
    if os.path.isfile(f):
        paths.append(f)

unique_rel = sorted({os.path.relpath(p, root).replace(os.sep, "/") for p in paths})
h = hashlib.sha256()
for rel in unique_rel:
    h.update(rel.encode("utf-8"))
    h.update(b"\0")
    with open(os.path.join(root, rel), "rb") as fh:
        h.update(fh.read())
    h.update(b"\0")
print(h.hexdigest()[:12])
PY
}

SOURCE_HASH="$(compute_source_hash)"
DEFAULT_CACHE_DIR="${HOME}/.TEA/ios-helper/${HELPER_VERSION}-${HOST_ARCH}-${XCODE_TAG}-${SOURCE_HASH}"
CACHE_DIR="${TEA_IOS_HELPER_CACHE_DIR:-${DEFAULT_CACHE_DIR}}"
PRODUCTS_DIR="${CACHE_DIR}/Build/Products"

FORCE_REBUILD=0
for arg in "$@"; do
  case "${arg}" in
    --force)
      FORCE_REBUILD=1
      ;;
    -h|--help)
      echo "Usage: $(basename "$0") [--force]"
      echo "Builds unsigned iOS Simulator TeaIosHelperUITests test products into:"
      echo "  \${TEA_IOS_HELPER_CACHE_DIR:-~/.TEA/ios-helper/<version>-<arch>-<xcode>-<hash>}"
      exit 0
      ;;
    *)
      echo "error: unknown argument: ${arg}" >&2
      exit 2
      ;;
  esac
done

find_xctestrun() {
  local dir="$1"
  [[ -d "${dir}" ]] || return 0
  for entry in "${dir}"/*.xctestrun; do
    if [[ -e "${entry}" ]]; then
      printf '%s\n' "${entry}"
      return 0
    fi
  done
}

existing_xctestrun="$(find_xctestrun "${PRODUCTS_DIR}")"
if [[ "${FORCE_REBUILD}" -eq 0 && -n "${existing_xctestrun}" ]]; then
  echo "Using cached iOS helper build: ${existing_xctestrun}"
  exit 0
fi

mkdir -p "${CACHE_DIR}"

echo "Building TeaIosHelperUITests for iOS Simulator -> ${CACHE_DIR}"
xcodebuild build-for-testing \
  -project "${PROJECT_PATH}" \
  -scheme "${SCHEME}" \
  -sdk iphonesimulator \
  -destination "generic/platform=iOS Simulator" \
  -derivedDataPath "${CACHE_DIR}" \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGN_IDENTITY=""

built_xctestrun="$(find_xctestrun "${PRODUCTS_DIR}")"
if [[ -z "${built_xctestrun}" ]]; then
  echo "error: build succeeded but no .xctestrun found under ${PRODUCTS_DIR}" >&2
  exit 1
fi

echo "Built iOS helper bundle: ${built_xctestrun}"
