#!/usr/bin/env bash
#
# Creates the immutable edition {package}/{version} in the package's own
# registry, then reports what it serves. Every input comes from the environment:
#
#   PRISM_API_URL     base URL of the PRISM API, ending in /api/v1
#   AUTH_TOKEN        bearer token
#   PACKAGE_NAME      package, and the registry of the same name
#   PACKAGE_VERSION   version, and the edition of the same name
#   PLATFORM_IDS      "all", or a comma-separated list of PRISM platform ids
#   LATEST            "true" to also bring the registry's latest edition up to date
#   RETRY_COUNT       maximum attempts per request

set -euo pipefail

# shellcheck source=shared/prism-request.sh
. "$(dirname "${BASH_SOURCE[0]}")/../shared/prism-request.sh"

PINS_FILTER="$(dirname "${BASH_SOURCE[0]}")/../shared/linked-to-pins.jq"

registry_path="/registries/${PACKAGE_NAME}"
edition_path="${registry_path}/editions/${PACKAGE_VERSION}"
version_path="/packages/${PACKAGE_NAME}/versions/${PACKAGE_VERSION}"
shown_edition="${PACKAGE_NAME}/${PACKAGE_VERSION}"

check_inputs() {
  require_match package_name "${PACKAGE_NAME}" '^[A-Za-z][A-Za-z0-9.]*[A-Za-z0-9]$' "an R package name"
  require_match package_version "${PACKAGE_VERSION}" '^[0-9]+([.-][0-9]+)+$' "an R package version"
  require_match retry_count "${RETRY_COUNT}" '^[1-9][0-9]*$' "a positive integer"
  PLATFORM_IDS="${PLATFORM_IDS//[[:space:]]/}"
  require_match platform_ids "${PLATFORM_IDS}" '^(all|[0-9]+(,[0-9]+)*)$' \
    "\"all\" or a comma-separated list of PRISM platform ids"
}

check_registry() {
  request GET "${registry_path}"
  case "${response_status}" in
    200) ;;
    404)
      fail "PRISM has no registry ${PACKAGE_NAME}. A PRISM administrator has to create it, with type \"individual package\"; this action's token cannot. PRISM answered: $(describe_response)"
      ;;
    *) fail "Could not read registry ${PACKAGE_NAME}: $(describe_response). Nothing was created." ;;
  esac
  local type
  type=$(jq -er '.data.registry.registry_type | strings' "${response_file}" 2> /dev/null) \
    || fail "PRISM's answer for registry ${PACKAGE_NAME} names no registry type. Check prism_api_url."
  if [ "${type}" != "individual package" ]; then
    fail "Registry ${PACKAGE_NAME} has type \"$(escaped "${type}")\", not \"individual package\", so it cannot hold an edition of one package."
  fi
}

# Whether the edition is there. Stops the run when PRISM does not say.
edition_exists() {
  request GET "${edition_path}"
  case "${response_status}" in
    200) return 0 ;;
    404) return 1 ;;
    *) fail "Could not read edition ${shown_edition}: $(describe_response)" ;;
  esac
}

# Writes the create body, holding everything about it that can be checked
# before the edition exists.
build_body() {
  local platforms_file="${work_dir}/platforms" pins_file="${work_dir}/pins" body_file="$1"

  request GET /platforms
  if [ "${response_status}" != "200" ]; then
    fail "Could not read PRISM's platforms: $(describe_response). Nothing was created."
  fi
  jq -e --arg ids "${PLATFORM_IDS}" '
    (.data.platforms | arrays)
    | if $ids == "all" then {found: ., unknown: []}
      else ($ids | split(",") | map(tonumber) | unique) as $wanted
        | {found: map(select(.id as $id | $wanted | index($id))), unknown: ($wanted - map(.id))}
      end' "${response_file}" > "${platforms_file}" 2> /dev/null \
    || fail "PRISM's list of platforms could not be read. Nothing was created."
  local unknown
  unknown=$(jq -r '.unknown | join(", ")' "${platforms_file}")
  if [ -n "${unknown}" ]; then
    fail "platform_ids names platforms PRISM does not have: ${unknown}. Nothing was created."
  fi

  request GET "${version_path}/archives"
  if [ "${response_status}" != "200" ]; then
    fail "Could not read what PRISM holds of ${PACKAGE_NAME} ${PACKAGE_VERSION}: $(describe_response). Nothing was created."
  fi
  jq --argjson r_versions "$(jq -c '[.found[].r_version]' "${platforms_file}")" \
    -f "${PINS_FILTER}" "${response_file}" > "${pins_file}" 2> /dev/null \
    || fail "PRISM's list of archives for ${PACKAGE_NAME} ${PACKAGE_VERSION} could not be read. Nothing was created."
  local conflicts
  conflicts=$(jq -r '.conflicts
    | map("R \(.r_version): " + (.hashes | map("\(.hash) (\(.binaries | join(", ")))") | join(", ")))
    | join("; ")' "${pins_file}")
  if [ -n "${conflicts}" ]; then
    fail "The binaries of ${PACKAGE_NAME} ${PACKAGE_VERSION} were built against different versions of the packages it links to, and an edition can pin only one linked_to_hash per R version. $(escaped "${conflicts}"). Nothing was created."
  fi

  jq -n --arg name "${PACKAGE_NAME}" --arg version "${PACKAGE_VERSION}" --arg ids "${PLATFORM_IDS}" \
    --slurpfile pins "${pins_file}" '
    $pins[0].pins as $pins
    | {mutable: false,
       packages: [{name: $name, version: $version} + (if $pins == [] then {} else {linked_to_hash: $pins} end)]}
      + (if $ids == "all" then {all_platforms: true}
         else {platform_ids: ($ids | split(",") | map(tonumber) | unique)} end)' > "${body_file}"
}

create() {
  local body_file="${work_dir}/body" query=""
  build_body "${body_file}"
  if [ "${LATEST}" = "true" ]; then
    query="?latest=true"
  fi

  echo "Creating the edition${query:+ and bringing latest up to date}:"
  jq . "${body_file}"
  request POST "${edition_path}${query}" "${body_file}"
  if [ "${response_status}" = "201" ]; then
    echo "Created edition ${shown_edition}"
    return
  fi

  local refusal
  refusal=$(describe_response)
  if retryable; then
    fail "Could not create edition ${shown_edition}: ${refusal}. PRISM may have created it all the same; a re-run finds it if so."
  fi
  # An earlier attempt whose answer was lost, or another run, got there first.
  if [ "${response_status}" = "409" ] && edition_exists; then
    echo "::notice::Edition ${shown_edition} already exists; it was created while this run was creating it"
    return
  fi
  fail "PRISM did not create edition ${shown_edition}: ${refusal}"
}

# Says where the edition serves the version. By now the edition is there and
# this action cannot change it, so nothing here fails.
report() {
  local platforms_file="${work_dir}/subscribed" lines_file="${work_dir}/lines"

  request GET "${edition_path}/platforms"
  if [ "${response_status}" != "200" ]; then
    echo "::warning::Edition ${shown_edition} exists, but what it serves could not be checked: $(describe_response)"
    return
  fi
  cp "${response_file}" "${platforms_file}"
  request GET "${edition_path}${version_path}/archives"
  if [ "${response_status}" != "200" ]; then
    echo "::warning::Edition ${shown_edition} exists, but what it serves could not be checked: $(describe_response)"
    return
  fi
  if ! jq -r --slurpfile subscribed "${platforms_file}" '
    [.data.archives[] | select(.archived | not) | .platform.id | numbers] as $served
    | $subscribed[0].data.platforms[]
    | [(if .id as $id | $served | index($id) then "served" else "unserved" end), .id,
       "\([.system, .build, .architecture] | map(strings) | join(" ")), R \(.r_version) (platform \(.id))"]
    | @tsv' "${response_file}" > "${lines_file}" 2> /dev/null; then
    echo "::warning::Edition ${shown_edition} exists, but PRISM's answer about what it serves could not be read"
    return
  fi

  local state id label hashes
  while IFS=$'\t' read -r state id label; do
    if [ "${state}" = "served" ]; then
      echo "  serves a binary on $(escaped "${label}")"
      continue
    fi
    echo "  serves no binary on $(escaped "${label}")"
    request GET "/platforms/${id}/archives?package=${PACKAGE_NAME}&version=${PACKAGE_VERSION}"
    if [ "${response_status}" != "200" ] \
      || ! hashes=$(jq -r '[.data.archives[].hash] | join(", ")' "${response_file}" 2> /dev/null); then
      echo "::warning::Whether PRISM holds a binary for $(escaped "${label}") could not be checked: $(describe_response)"
    elif [ -n "${hashes}" ]; then
      echo "::warning::Edition ${shown_edition} serves no binary on $(escaped "${label}"), although PRISM holds one that fits ($(escaped "${hashes}"))"
    fi
  done < "${lines_file}"
}

check_inputs
echo "::group::Create edition ${shown_edition}"
check_registry
if edition_exists; then
  echo "::notice::Edition ${shown_edition} already exists; nothing was created"
else
  create
fi
report
echo "::endgroup::"
