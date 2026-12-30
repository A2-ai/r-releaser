#!/usr/bin/env bash
#
# Uploads a directory prepared by prepare-prism to PRISM. Every input comes
# from the environment:
#
#   UPLOAD_DIR      directory holding prepared-inventory.json, manifest.json
#                   and the files the inventory names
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
INVENTORY="${UPLOAD_DIR}/prepared-inventory.json"
INVENTORY_CHECKS="$(dirname "${BASH_SOURCE[0]}")/check-inventory.jq"

# Exactly the files prepared-inventory.json names are uploaded, each routed by
# the entry recorded there: sources first, then binaries, then docs, so a
# refused source ends the run before anything built from it is sent.
# inventory_check exits before any request unless the directory is what the
# inventory describes.
inventory_names=()
inventory_types=()

inventory_check() {
  if [ -z "${UPLOAD_DIR}" ]; then
    echo "::error::prepared_dir is empty"
    exit 1
  fi

  # find does not look inside a symlink it is given without a trailing slash,
  # so a linked directory would escape the check on what the directory holds.
  while [ "${UPLOAD_DIR}" != "/" ] && [ "${UPLOAD_DIR%/}" != "${UPLOAD_DIR}" ]; do
    UPLOAD_DIR="${UPLOAD_DIR%/}"
  done
  if [ -L "${UPLOAD_DIR}" ]; then
    echo "::error::prepared_dir is a symbolic link: ${UPLOAD_DIR}"
    exit 1
  fi
  if [ ! -d "${UPLOAD_DIR}" ]; then
    echo "::error::prepared_dir is not a directory: ${UPLOAD_DIR}"
    exit 1
  fi

  # No file is read until every entry is known to be a plain file.
  local irregular required refused=0
  irregular=$(find "${UPLOAD_DIR}" -mindepth 1 -maxdepth 1 \( ! -type f -o -links +1 \) \
    | jq -R -s -c --arg dir "${UPLOAD_DIR}/" 'split("\n") | map(select(length > 0) | ltrimstr($dir))')
  if [ "${irregular}" != "[]" ]; then
    echo "::error::prepared_dir holds a subdirectory, a link or a special file: ${irregular}"
    refused=1
  fi
  for required in manifest.json prepared-inventory.json; do
    if [ ! -f "${UPLOAD_DIR}/${required}" ] || [ ! -r "${UPLOAD_DIR}/${required}" ]; then
      echo "::error::prepared_dir does not directly hold a readable ${required}: ${UPLOAD_DIR}"
      refused=1
    fi
  done
  if [ "${refused}" -ne 0 ]; then
    exit 1
  fi

  for required in manifest.json prepared-inventory.json; do
    if ! jq empty "${UPLOAD_DIR}/${required}" > /dev/null 2>&1; then
      echo "::error::${required} in prepared_dir is not valid JSON"
      refused=1
    fi
  done
  if [ "${refused}" -ne 0 ]; then
    exit 1
  fi

  shopt -s nullglob dotglob
  local entries=("${UPLOAD_DIR}"/*)
  shopt -u nullglob dotglob

  local problems
  problems=$(jq -n -r --slurpfile manifest "${MANIFEST}" --slurpfile inventory "${INVENTORY}" \
    -f "${INVENTORY_CHECKS}" --args -- "${entries[@]##*/}")
  if [ -n "${problems}" ]; then
    local problem
    while IFS= read -r problem; do
      echo "::error::${problem}"
    done <<< "${problems}"
    exit 1
  fi

  # The names are read once, with the status checked, and that one list is both
  # verified here and uploaded: a loop fed by <(jq ...) cannot see jq fail.
  local listed line file_name
  if ! listed=$(jq -r '.files | to_entries
      | sort_by((.value.entry.type | if . == "source" then 0 elif . == "binary" then 1 else 2 end), .key)
      | .[] | "\(.value.entry.type)\t\(.key)"' "${INVENTORY}"); then
    echo "::error::Could not list the files in prepared-inventory.json"
    exit 1
  fi
  while IFS= read -r line; do
    if [ -n "${line}" ]; then
      inventory_types+=("${line%%$'\t'*}")
      inventory_names+=("${line#*$'\t'}")
    fi
  done <<< "${listed}"
  if [ "${#inventory_names[@]}" -eq 0 ]; then
    echo "::error::The file list read from prepared-inventory.json is empty"
    exit 1
  fi

  local expected actual mismatched=0
  for file_name in "${inventory_names[@]}"; do
    expected=$(jq -r --arg f "${file_name}" '.files[$f].sha256' "${INVENTORY}")
    actual=$(sha256sum < "${UPLOAD_DIR}/${file_name}" | cut -d ' ' -f 1)
    if [ "${actual}" != "${expected}" ]; then
      echo "::error::${file_name}: sha256 does not match prepared-inventory.json"
      mismatched=1
    fi
  done
  if [ "${mismatched}" -ne 0 ]; then
    exit 1
  fi
}

# Sets route_package, route_version, route_os and route_no_sys_deps ("true",
# "false" or "absent") for one name.
route() {
  local entry
  entry=$(jq -c --arg f "$1" '.files[$f].entry' "${INVENTORY}") || return 1
  route_package=$(jq -r '.package' <<< "${entry}") || return 1
  route_version=$(jq -r '.version' <<< "${entry}") || return 1
  route_os=$(jq -r 'if (.os | type) == "string" then .os else "" end' <<< "${entry}") || return 1
  route_no_sys_deps=$(jq -r 'if has("no_sys_deps") then .no_sys_deps | tostring else "absent" end' <<< "${entry}") || return 1
}

inventory_check

# Response text as annotation data: a line break in it would otherwise start a
# log line the runner could read as a workflow command.
escaped() {
  local text="$1"
  text="${text//'%'/%25}"
  text="${text//$'\r'/%0D}"
  text="${text//$'\n'/%0A}"
  printf '%s' "${text}"
}

# A string field of a JSON response, or nothing: an error body need not be JSON.
# For wording a failure only; no outcome is decided from it.
response_field() {
  escaped "$(jq -r --arg field "$2" \
    'if type == "object" and (.[$field] | type) == "string" then .[$field] else empty end' \
    <<< "$1" 2> /dev/null || true)"
}

# Sends one file and sets outcome to stored, unchanged, covered or
# kept-existing. Only 429, 5xx and a request that got no response are retried.
post_file() {
  local file_path="$1"
  local file_name="$2"
  local url="$3"
  local asset_type="$4"
  local attempt=0
  local wait_seconds=2
  outcome=""

  while [ "${attempt}" -lt "${RETRY_COUNT}" ]; do
    attempt=$((attempt + 1))
    echo "  Attempt ${attempt}/${RETRY_COUNT} for ${file_name}..."

    local response_file
    response_file=$(mktemp)
    local http_code transfer=0
    http_code=$(curl --disable --silent \
      --output "${response_file}" \
      --write-out "%{http_code}" \
      --connect-timeout 30 \
      --max-time 600 \
      -X POST \
      -H "Authorization: Bearer ${AUTH_TOKEN}" \
      -H "Content-Type: application/octet-stream" \
      -H "X-Filename: ${file_name}" \
      --data-binary "@${file_path}" \
      "${url}") || transfer=$?

    local response_body
    response_body=$(cat "${response_file}" 2>/dev/null || echo "")
    rm -f "${response_file}"
    local shown_body
    shown_body=$(escaped "${response_body}")

    # curl reports the status it read even when the transfer then broke off,
    # so the status of an incomplete response decides nothing but a redirect.
    if [ "${transfer}" -ne 0 ] && [[ ! "${http_code}" =~ ^3[0-9][0-9]$ ]]; then
      http_code="000"
    fi

    case "${http_code}" in
      201)
        echo "  Stored ${file_name} (HTTP 201)"
        outcome="stored"
        return 0
        ;;
      200)
        # PRISM answers 201 for every docs upload it stores, a replacement
        # included, so a 200 is no evidence that the docs were stored.
        if [ "${asset_type}" = "docs" ]; then
          echo "::error::${file_name}: PRISM answered HTTP 200 to a docs upload, which it answers with 201 when the docs are stored - ${shown_body}"
          return 1
        fi
        echo "  ${file_name} is already stored with the same content (HTTP 200)"
        outcome="unchanged"
        return 0
        ;;
      409)
        # One parse decides the conflict, and only from a body that is a
        # single JSON object.
        local verdict kind existing uploaded covering_os covering_glibc
        if ! verdict=$(jq -s -r --arg type "${asset_type}" '
            def shown: if type == "string" and length > 0 then . else "not given" end;
            if length != 1 or (.[0] | type) != "object" then error("not one object") else .[0] end
            | [ (if $type == "binary" and .error == "covered_by_existing" then "covered"
                 elif $type == "binary" and .error == "checksum_mismatch" then "kept-existing"
                 elif $type == "source" and .error == "checksum_mismatch" then "source-mismatch"
                 else "unrecognised" end),
                (.existing_archive_hash | shown),
                (.uploaded_archive_hash | shown),
                (.covering_os_release
                  | if type == "object" then [.distribution, .version] | map(strings) | join(" ") else "" end
                  | shown),
                (.covering_build_glibc | shown) ]
            | @tsv' <<< "${response_body}" 2> /dev/null); then
          verdict="unrecognised"
        fi
        IFS=$'\t' read -r kind existing uploaded covering_os covering_glibc <<< "${verdict}"
        local hashes
        hashes="existing_archive_hash $(escaped "${existing}"), uploaded_archive_hash $(escaped "${uploaded}")"
        case "${kind}" in
          covered)
            # The response is not shown whole: PRISM's message recommends
            # ?force=true, and being covered is a normal outcome.
            echo "::warning::${file_name} was NOT ingested (HTTP 409 covered_by_existing) - PRISM already holds a lower-glibc portable binary that covers this upload. No re-upload is needed. Existing binary: OS $(escaped "${covering_os}"), glibc $(escaped "${covering_glibc}"), ${hashes}."
            outcome="covered"
            return 0
            ;;
          kept-existing)
            echo "::warning::${file_name} was NOT stored (HTTP 409 checksum_mismatch) - PRISM already holds a different archive for this binary and keeps it (${hashes})."
            outcome="kept-existing"
            return 0
            ;;
          source-mismatch)
            echo "::error::${file_name} was refused (HTTP 409 checksum_mismatch) - PRISM keeps the source already published for this version and does not replace it (${hashes}). Publish the change as a new version."
            return 1
            ;;
        esac
        local code message
        code=$(response_field "${response_body}" error)
        message=$(response_field "${response_body}" message)
        echo "::error::${file_name} was refused with a conflict this action does not recognise: HTTP 409${code:+ ${code}} - ${message:-${shown_body}}"
        return 1
        ;;
      429 | 5[0-9][0-9] | 000 | "") ;;
      3[0-9][0-9])
        echo "::error::${file_name}: PRISM answered with a redirect (HTTP ${http_code}), which is not followed because the request carries the token. Check prism_api_url."
        return 1
        ;;
      *)
        local code message
        code=$(response_field "${response_body}" error)
        message=$(response_field "${response_body}" message)
        echo "::error::Non-retryable upload failure for ${file_name}: HTTP ${http_code}${code:+ ${code}} - ${message:-${shown_body}}"
        return 1
        ;;
    esac

    if [ "${transfer}" -ne 0 ]; then
      echo "::warning::Retryable upload attempt ${attempt} failed for ${file_name}: no complete response (curl exit ${transfer})"
    else
      echo "::warning::Retryable upload attempt ${attempt} failed for ${file_name}: HTTP ${http_code} - ${shown_body}"
    fi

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
  local route_type="$2"

  if ! route "${file_name}"; then
    echo "::error::Could not read the routing fields for ${file_name}"
    return 1
  fi

  # Docs are sent as the same raw body as a package, to the version's docs
  # route. no_sys_deps/force are package-only flags and never apply.
  local url="${PRISM_API_URL}/packages"
  local params=""
  if [ "${route_type}" = "docs" ]; then
    url="${PRISM_API_URL}/packages/${route_package}/versions/${route_version}/docs"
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

  post_file "${UPLOAD_DIR}/${file_name}" "${file_name}" "${url}${params:+?${params}}" "${route_type}"
}

if [ "${FORCE}" = "true" ] && [ "${NO_SYS_DEPS}" != "true" ]; then
  echo "::warning::force=true has no effect without no_sys_deps=true; the API rejects force on its own"
fi

uploaded_count=0
failed_count=0
attempted_count=0
outcomes_file="$(mktemp)"

echo "::group::Upload assets (package: ${PACKAGE_NAME})"

for index in "${!inventory_names[@]}"; do
  file_name="${inventory_names[${index}]}"
  echo "Uploading ${file_name}..."
  attempted_count=$((attempted_count + 1))
  if upload_file "${file_name}" "${inventory_types[${index}]}"; then
    uploaded_count=$((uploaded_count + 1))
    printf '%s\t%s\n' "${outcome}" "${file_name}" >> "${outcomes_file}"
  else
    failed_count=$((failed_count + 1))
    if [ "${inventory_types[${index}]}" = "source" ]; then
      echo "::error::Stopped at ${file_name}: nothing more is uploaded once a source fails ($((${#inventory_names[@]} - attempted_count)) asset(s) not attempted)"
      break
    fi
  fi
done

# Every asset when given no outcome, in the order uploaded.
assets_with() {
  jq -R -s -c --arg outcome "${1:-}" \
    '[split("\n")[] | select(length > 0) | split("\t") | select($outcome == "" or .[0] == $outcome) | .[1]]' \
    "${outcomes_file}"
}

uploaded_assets=$(assets_with)
stored_assets=$(assets_with stored)
unchanged_assets=$(assets_with unchanged)
covered_assets=$(assets_with covered)
kept_existing_assets=$(assets_with kept-existing)
rm -f "${outcomes_file}"

echo "::endgroup::"
echo "Summary: ${uploaded_count} uploaded, ${failed_count} failed, $((${#inventory_names[@]} - attempted_count)) not attempted"
echo "  stored: ${stored_assets}"
echo "  unchanged: ${unchanged_assets}"
echo "  covered: ${covered_assets}"
echo "  kept existing: ${kept_existing_assets}"

{
  echo "uploaded-count=${uploaded_count}"
  echo "failed-count=${failed_count}"
  echo "uploaded-assets=${uploaded_assets}"
  echo "stored-assets=${stored_assets}"
  echo "unchanged-assets=${unchanged_assets}"
  echo "covered-assets=${covered_assets}"
  echo "kept-existing-assets=${kept_existing_assets}"
} >> "${GITHUB_OUTPUT}"

if [ "${failed_count}" -gt 0 ]; then
  echo "::error::${failed_count} asset(s) failed to upload"
  exit 1
fi
