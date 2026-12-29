#!/usr/bin/env bash
#
# Uploads release assets to PRISM. Every input comes from the environment:
#
#   UPLOAD_MODE     where the file list and each file's routing come from: legacy
#   UPLOAD_DIR      directory holding the assets and manifest.json
#   PRISM_API_URL   base URL of the PRISM API
#   AUTH_TOKEN      bearer token
#   RETRY_COUNT     maximum upload attempts per file
#   PACKAGE_NAME    used in the log only; empty means the repository name
#   NO_SYS_DEPS     "true" to send ?no_sys_deps=true for verified linux binaries
#   FORCE           "true" to add force=true to those requests
#
# GITHUB_REPOSITORY and GITHUB_OUTPUT come from the runner.

set -euo pipefail

if [ -z "${PACKAGE_NAME}" ]; then
  PACKAGE_NAME="${GITHUB_REPOSITORY##*/}"
fi

MANIFEST="${UPLOAD_DIR}/manifest.json"

# A mode is two functions. <mode>_list_files appends the names to upload to
# upload_names. <mode>_route sets route_type, route_package, route_version,
# route_os and route_no_sys_deps ("true", "false" or "absent") for one name.

# Legacy mode uploads every regular file in the directory except manifest.json
# and routes each by its manifest entry. A file with no entry, or a lookup that
# fails, is uploaded as a package with no flags.
legacy_list_files() {
  local file file_name
  for file in "${UPLOAD_DIR}"/*; do
    [ -f "${file}" ] || continue
    file_name="$(basename "${file}")"
    if [ "${file_name}" != "manifest.json" ]; then
      upload_names+=("${file_name}")
    fi
  done
}

legacy_route() {
  local file_name="$1"
  route_type=$(jq -r --arg f "${file_name}" '.[$f].type // empty' "${MANIFEST}" 2>/dev/null || true)
  route_package=$(jq -r --arg f "${file_name}" '.[$f].package // empty' "${MANIFEST}" 2>/dev/null || true)
  route_version=$(jq -r --arg f "${file_name}" '.[$f].version // empty' "${MANIFEST}" 2>/dev/null || true)
  route_os=$(jq -r --arg f "${file_name}" '.[$f].os // empty' "${MANIFEST}" 2>/dev/null || true)
  route_no_sys_deps=$(jq -r --arg f "${file_name}" 'if .[$f] | has("no_sys_deps") then .[$f].no_sys_deps | tostring else "absent" end' "${MANIFEST}" 2>/dev/null || echo "absent")
}

case "${UPLOAD_MODE}" in
  legacy)
    list_files=legacy_list_files
    route=legacy_route
    ;;
  *)
    echo "::error::Unknown UPLOAD_MODE '${UPLOAD_MODE}'"
    exit 1
    ;;
esac

# Retry policy:
# - 2xx: success
# - 409: idempotent success (already uploaded)
# - 4xx (except 429): non-retryable failure
# - 429 and non-4xx failures (e.g., 5xx/network): retry with backoff
post_file() {
  local file_path="$1"
  local file_name="$2"
  local url="$3"
  local attempt=0
  local wait_seconds=2

  while [ "${attempt}" -lt "${RETRY_COUNT}" ]; do
    attempt=$((attempt + 1))
    echo "  Attempt ${attempt}/${RETRY_COUNT} for ${file_name}..."

    local response_file
    response_file=$(mktemp)
    local http_code
    http_code=$(curl --silent \
      --output "${response_file}" \
      --write-out "%{http_code}" \
      --connect-timeout 30 \
      --max-time 600 \
      -X POST \
      -H "Authorization: Bearer ${AUTH_TOKEN}" \
      -H "Content-Type: application/octet-stream" \
      -H "X-Filename: ${file_name}" \
      --data-binary "@${file_path}" \
      "${url}" || true)

    local response_body
    response_body=$(cat "${response_file}" 2>/dev/null || echo "")
    rm -f "${response_file}"

    if [[ "${http_code}" =~ ^2[0-9][0-9]$ ]]; then
      echo "  Uploaded ${file_name} (HTTP ${http_code})"
      return 0
    fi

    # Treat duplicate uploads as idempotent success, but surface the
    # conflict variant so covered_by_existing (fixable with force=true)
    # is distinguishable from a plain re-upload.
    if [ "${http_code}" = "409" ]; then
      local conflict
      conflict=$(echo "${response_body}" | jq -r '.error // empty' 2>/dev/null || true)
      if [ "${conflict}" = "covered_by_existing" ]; then
        echo "::warning::${file_name} was NOT ingested (HTTP 409 covered_by_existing) - a lower-glibc no_sys_deps archive already covers it. Re-run with force=true to ingest anyway. Response: ${response_body}"
      else
        echo "::warning::${file_name} already exists on server (HTTP 409${conflict:+ ${conflict}}); treating as success. Response: ${response_body}"
      fi
      return 0
    fi

    if [[ "${http_code}" =~ ^4[0-9][0-9]$ ]] && [ "${http_code}" != "429" ]; then
      echo "::error::Non-retryable upload failure for ${file_name}: HTTP ${http_code} - ${response_body}"
      return 1
    fi

    echo "::warning::Retryable upload attempt ${attempt} failed for ${file_name}: HTTP ${http_code} - ${response_body}"

    if [ "${attempt}" -lt "${RETRY_COUNT}" ]; then
      echo "  Retrying in ${wait_seconds}s..."
      sleep "${wait_seconds}"
      wait_seconds=$((wait_seconds * 2))
    fi
  done

  echo "::error::Failed to upload ${file_name} after ${RETRY_COUNT} attempt(s)"
  return 1
}

upload_file() {
  local file_name="$1"

  "${route}" "${file_name}"

  # Docs tarballs are documents, not packages: they go to
  # /documents/{package}/versions/{version}. The request itself is the
  # same raw octet-stream body as a package upload, so only the URL
  # changes. no_sys_deps/force are package-only flags and never apply.
  local url="${PRISM_API_URL}/packages"
  local params=""
  if [ "${route_type}" = "docs" ]; then
    if [ -z "${route_package}" ] || [ -z "${route_version}" ]; then
      echo "::error::Docs entry ${file_name} has no package/version in manifest.json"
      return 1
    fi
    url="${PRISM_API_URL}/documents/${route_package}/versions/${route_version}"
  elif [ "${NO_SYS_DEPS}" = "true" ]; then
    # declare linux binaries as portable, but only when build-bin's
    # verifier confirmed it in the manifest (docs/portability-contract.md).
    # source and non-linux binaries are never marked no_sys_deps, and the
    # API rejects force without no_sys_deps, so both flags stay in this branch.
    if [ "${route_type}" = "binary" ] && [ "${route_os}" = "linux" ]; then
      case "${route_no_sys_deps}" in
        true)
          params="no_sys_deps=true"
          if [ "${FORCE}" = "true" ]; then
            params="${params}&force=true"
          fi
          ;;
        absent)
          echo "::warning::${file_name}: no_sys_deps input is true but the manifest has no no_sys_deps field (built by an older build-bin, or verification could not run at build time) — not sending the flag. Rebuild with a current build-bin, passing no_sys_deps so an unverifiable claim fails there with the reason."
          ;;
        *)
          echo "::warning::${file_name}: no_sys_deps input is true but build-time verification recorded no_sys_deps=false — not sending the flag. The binary links system libraries; see https://github.com/A2-ai/r-releaser/blob/main/docs/portability-contract.md."
          ;;
      esac
    fi
  fi

  post_file "${UPLOAD_DIR}/${file_name}" "${file_name}" "${url}${params:+?${params}}"
}

if [ "${FORCE}" = "true" ] && [ "${NO_SYS_DEPS}" != "true" ]; then
  echo "::warning::force=true has no effect without no_sys_deps=true; the API rejects force on its own"
fi

uploaded_count=0
failed_count=0
uploaded_assets_file="$(mktemp)"
upload_names=()
"${list_files}"

echo "::group::Upload assets (package: ${PACKAGE_NAME})"

# The + expansion keeps an empty list from tripping set -u on bash before 4.4.
for file_name in ${upload_names[@]+"${upload_names[@]}"}; do
  echo "Uploading ${file_name}..."
  if upload_file "${file_name}"; then
    uploaded_count=$((uploaded_count + 1))
    echo "${file_name}" >> "${uploaded_assets_file}"
  else
    failed_count=$((failed_count + 1))
  fi
done

json_array=$(jq -R -s -c 'split("\n") | map(select(length > 0))' "${uploaded_assets_file}")
rm -f "${uploaded_assets_file}"

echo "::endgroup::"
echo "Summary: ${uploaded_count} uploaded, ${failed_count} failed"

{
  echo "uploaded-count=${uploaded_count}"
  echo "failed-count=${failed_count}"
  echo "uploaded-assets=${json_array}"
} >> "${GITHUB_OUTPUT}"

if [ "${failed_count}" -gt 0 ]; then
  echo "::error::${failed_count} asset(s) failed to upload"
  exit 1
fi
