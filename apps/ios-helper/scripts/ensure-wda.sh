#!/usr/bin/env bash
set -euo pipefail

# appium/appium-ios now publishes packages/webdriveragent as appium-webdriveragent
# (BSD-3-Clause). Extract the release directly, without running npm lifecycle scripts.
WDA_VERSION="v17.3.0"
WDA_COMMIT="e1fb7259e7bb63e07a28e12d67175573768b3870"
WDA_TARBALL_URL="https://registry.npmjs.org/appium-webdriveragent/-/appium-webdriveragent-${WDA_VERSION#v}.tgz"
WDA_TARBALL_SHA256="46cccffa4f07e7416032e3c91d357e0b2586b4e5823d4d4ef76ebd907f812fc8"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_HELPER_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
LOCAL_LINK_DIR="${IOS_HELPER_DIR}/build"
LOCAL_WDA_LINK="${LOCAL_LINK_DIR}/WebDriverAgent"

DEFAULT_CACHE_DIR="${HOME}/.TEA/cache/WebDriverAgent/${WDA_VERSION}"
CACHE_DIR="${TEA_WDA_CACHE_DIR:-${DEFAULT_CACHE_DIR}}"
STAMP_VALUE="${WDA_VERSION}:${WDA_COMMIT}:${WDA_TARBALL_SHA256}"

FORCE_FETCH=0
PRINT_PATH_ONLY=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --force)
      FORCE_FETCH=1
      shift
      ;;
    --print-path)
      PRINT_PATH_ONLY=1
      shift
      ;;
    -h|--help)
      echo "Usage: $(basename "$0") [--force] [--print-path]"
      echo "Ensures pinned appium-webdriveragent (${WDA_VERSION} @ ${WDA_COMMIT}) is cached at:"
      echo "  \${TEA_WDA_CACHE_DIR:-~/.TEA/cache/WebDriverAgent/${WDA_VERSION}}"
      echo "Override with TEA_WDA_DIR=/path/to/WebDriverAgent to use a local checkout."
      exit 0
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

log() {
  if [[ "${PRINT_PATH_ONLY}" -eq 0 ]]; then
    echo "$@"
  else
    echo "$@" >&2
  fi
}

validate_wda_tree() {
  local dir="$1"
  [[ -f "${dir}/WebDriverAgent.xcodeproj/project.pbxproj" ]] || return 1
  [[ -f "${dir}/WebDriverAgentLib/Utilities/FBConfiguration.h" ]] || return 1
  [[ -f "${dir}/WebDriverAgentLib/Categories/XCUIApplicationProcess+FBQuiescence.m" ]] || return 1
  grep -q 'FBSnapshotHonorModalViewsKey' "${dir}/WebDriverAgentLib/Categories/XCAXClient_iOS+FBSnapshotReqParams.h" || return 1
  [[ -f "${dir}/LICENSE" ]] || return 1
  return 0
}

link_local_wda() {
  local target_dir="$1"
  mkdir -p "${LOCAL_LINK_DIR}"
  ln -sfn "${target_dir}" "${LOCAL_WDA_LINK}"
}

if [[ -n "${TEA_WDA_DIR:-}" ]]; then
  if [[ ! -d "${TEA_WDA_DIR}" ]]; then
    echo "error: TEA_WDA_DIR does not exist: ${TEA_WDA_DIR}" >&2
    exit 1
  fi
  RESOLVED_DIR="$(cd "${TEA_WDA_DIR}" && pwd)"
  if ! validate_wda_tree "${RESOLVED_DIR}"; then
    echo "error: TEA_WDA_DIR lacks required WebDriverAgentLib files or modal snapshot support. Check ${WDA_VERSION} compatibility: ${RESOLVED_DIR}" >&2
    exit 1
  fi
  link_local_wda "${RESOLVED_DIR}"
  log "Using TEA_WDA_DIR override: ${RESOLVED_DIR}"
  if [[ "${PRINT_PATH_ONLY}" -eq 1 ]]; then
    printf '%s\n' "${RESOLVED_DIR}"
  fi
  exit 0
fi

STAMP_FILE="${CACHE_DIR}/.tea-wda-stamp"
if [[ "${FORCE_FETCH}" -eq 0 && -f "${STAMP_FILE}" ]]; then
  EXISTING_STAMP="$(cat "${STAMP_FILE}" 2>/dev/null || true)"
  if [[ "${EXISTING_STAMP}" == "${STAMP_VALUE}" ]] && validate_wda_tree "${CACHE_DIR}"; then
    RESOLVED_DIR="$(cd "${CACHE_DIR}" && pwd)"
    link_local_wda "${RESOLVED_DIR}"
    log "Using cached WebDriverAgent (${WDA_VERSION}): ${RESOLVED_DIR}"
    if [[ "${PRINT_PATH_ONLY}" -eq 1 ]]; then
      printf '%s\n' "${RESOLVED_DIR}"
    fi
    exit 0
  fi
fi

if ! command -v curl >/dev/null 2>&1; then
  echo "error: curl is required to download WebDriverAgent ${WDA_VERSION}." >&2
  exit 1
fi
if ! command -v tar >/dev/null 2>&1; then
  echo "error: tar is required to extract WebDriverAgent ${WDA_VERSION}." >&2
  exit 1
fi

PARENT_DIR="$(dirname "${CACHE_DIR}")"
mkdir -p "${PARENT_DIR}"

WORK_DIR="$(mktemp -d "${PARENT_DIR}/.wda-fetch.XXXXXX")"
cleanup() {
  rm -rf "${WORK_DIR}"
}
trap cleanup EXIT

TARBALL_PATH="${WORK_DIR}/WebDriverAgent-${WDA_COMMIT}.tar.gz"
EXTRACT_DIR="${WORK_DIR}/src"
mkdir -p "${EXTRACT_DIR}"

log "Fetching appium-webdriveragent ${WDA_VERSION} (${WDA_COMMIT:0:12})..."
curl -fL --retry 3 --retry-delay 2 --silent --show-error \
  "${WDA_TARBALL_URL}" -o "${TARBALL_PATH}"

ACTUAL_SHA256="$(shasum -a 256 "${TARBALL_PATH}" | awk '{print $1}')"
if [[ "${ACTUAL_SHA256}" != "${WDA_TARBALL_SHA256}" ]]; then
  echo "error: WebDriverAgent tarball SHA-256 mismatch!" >&2
  echo "  expected: ${WDA_TARBALL_SHA256}" >&2
  echo "  actual:   ${ACTUAL_SHA256}" >&2
  exit 1
fi

tar -xzf "${TARBALL_PATH}" --strip-components=1 -C "${EXTRACT_DIR}"
if ! validate_wda_tree "${EXTRACT_DIR}"; then
  echo "error: extracted WebDriverAgent archive is missing required WebDriverAgentLib files." >&2
  exit 1
fi

printf '%s\n' "${STAMP_VALUE}" > "${EXTRACT_DIR}/.tea-wda-stamp"

# Atomically swap into CACHE_DIR to avoid partial trees on interrupted runs.
BACKUP_DIR=""
if [[ -e "${CACHE_DIR}" ]]; then
  BACKUP_DIR="${WORK_DIR}/old-cache"
  mv "${CACHE_DIR}" "${BACKUP_DIR}"
fi
mv "${EXTRACT_DIR}" "${CACHE_DIR}"

RESOLVED_DIR="$(cd "${CACHE_DIR}" && pwd)"
link_local_wda "${RESOLVED_DIR}"
log "Cached WebDriverAgent (${WDA_VERSION}): ${RESOLVED_DIR}"
if [[ "${PRINT_PATH_ONLY}" -eq 1 ]]; then
  printf '%s\n' "${RESOLVED_DIR}"
fi
