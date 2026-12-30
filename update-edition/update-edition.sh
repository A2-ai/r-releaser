#!/usr/bin/env bash
#
# Replaces one version of a package in an existing mutable edition and leaves
# everything else in it as it was. Every input comes from the environment:
#
#   PRISM_API_URL     base URL of the PRISM API, ending in /api/v1
#   AUTH_TOKEN        bearer token
#   REGISTRY          registry that has the edition
#   EDITION           edition to update
#   PACKAGE_NAME      package, which the edition must already hold
#   PACKAGE_VERSION   version to put in
#   REPLACES          version to take out, or empty when the edition holds one
#   RETRY_COUNT       maximum attempts per read, and for the whole update
#
# GITHUB_OUTPUT comes from the runner.

set -euo pipefail

# shellcheck source=shared/prism-request.sh
. "$(dirname "${BASH_SOURCE[0]}")/../shared/prism-request.sh"

PLAN_FILTER="$(dirname "${BASH_SOURCE[0]}")/plan.jq"
PAGE_SIZE=1000

edition_path="/registries/${REGISTRY}/editions/${EDITION}"
shown_edition="${REGISTRY}/${EDITION}"
membership_file="${work_dir}/membership"
plan_file="${work_dir}/plan"
body_file="${work_dir}/body"
replaced=""
shown_change=""
attempt=1
wait_seconds=2

# The runner keeps the last value written, so the output is right whenever the
# step ends, a cancelled job included.
set_written() {
  edition_written="$1"
  echo "edition-written=$1" >> "${GITHUB_OUTPUT}"
}

# Ends the run, saying first what became of the edition: a failed step alone
# would suggest that nothing changed.
stop() {
  case "${edition_written}" in
    true)
      fail "Edition ${shown_edition} was updated (${shown_change}), but verification failed: $1."
      ;;
    unknown)
      fail "This run sent an update of edition ${shown_edition} (${shown_change}) and may have made the change: $1."
      ;;
    *) fail "$1. Nothing was written." ;;
  esac
}

# Counts one more attempt at the update, after a wait.
start_again() {
  if [ "${attempt}" -ge "${RETRY_COUNT}" ]; then
    stop "$1; gave up after attempt ${attempt} of ${RETRY_COUNT}"
  fi
  echo "::warning::$1; starting again in ${wait_seconds}s (attempt ${attempt} of ${RETRY_COUNT})"
  sleep "${wait_seconds}"
  wait_seconds=$((wait_seconds * 2))
  attempt=$((attempt + 1))
}

require_prism_name() {
  require_match "$1" "$2" '^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$' "a PRISM name"
  if [[ "$2" == *..* ]]; then
    fail "$1 must be a PRISM name (got \"$2\")"
  fi
}

check_inputs() {
  require_prism_name registry "${REGISTRY}"
  require_prism_name edition "${EDITION}"
  require_package_name package_name "${PACKAGE_NAME}"
  require_package_version package_version "${PACKAGE_VERSION}"
  if [ -n "${REPLACES}" ]; then
    require_package_version replaces "${REPLACES}"
  fi
  require_match retry_count "${RETRY_COUNT}" '^[1-9][0-9]*$' "a positive integer"
}

check_edition() {
  request GET "${edition_path}"
  case "${response_status}" in
    200) ;;
    404) stop "PRISM has no edition ${shown_edition}, and this action does not create one. PRISM answered: $(describe_response)" ;;
    *) stop "Could not read edition ${shown_edition}: $(describe_response)" ;;
  esac
  local mutable
  mutable=$(jq -er '.data.mutable | booleans | tostring' "${response_file}" 2> /dev/null) \
    || stop "PRISM's answer for edition ${shown_edition} does not say whether it is mutable. Check prism_api_url"
  if [ "${mutable}" != "true" ]; then
    stop "Edition ${shown_edition} is immutable, so the versions in it cannot change"
  fi
}

# Leaves every version the edition lists, archived ones included, in
# membership_file. PRISM pages the list, and a page read while the edition
# changes can repeat or miss a version, so the pages have to add up to the
# total each of them reports. PRISM leaves out a total of zero.
read_membership() {
  local pages_file="${work_dir}/pages" page
  while :; do
    : > "${pages_file}"
    page=1
    while :; do
      request GET "${edition_path}/packages?page_num=${page}&page_size=${PAGE_SIZE}"
      if [ "${response_status}" != "200" ]; then
        stop "Could not read what edition ${shown_edition} holds: $(describe_response)"
      fi
      jq -ce '
        {total: (.metadata.total_items // 0),
         rows: [.data.packages[] | .name as $name | .versions[] | {name: $name, version: .number, archived}]}
        | if all(.rows[]; (.name | type) == "string" and (.version | type) == "string" and (.archived | type) == "boolean")
          then . else error("not a membership") end' "${response_file}" >> "${pages_file}" 2> /dev/null \
        || stop "PRISM's list of what edition ${shown_edition} holds could not be read"
      if jq -es '.[-1].rows == [] or (map(.rows | length) | add) >= .[-1].total' "${pages_file}" > /dev/null; then
        break
      fi
      page=$((page + 1))
    done
    jq -s 'map(.rows[])' "${pages_file}" > "${membership_file}"
    if jq -es '(map(.rows[] | [.name, .version]) | (unique | length) as $distinct | length == $distinct)
        and (map(.total) | unique) == [map(.rows | length) | add]' "${pages_file}" > /dev/null; then
      return 0
    fi
    start_again "The pages listing what edition ${shown_edition} holds do not add up to the total PRISM reports"
  done
}

# Writes the update body: every other current version by name and version
# alone, so that PRISM keeps its pins, and no platforms, so that it keeps the
# subscriptions.
build_body() {
  request GET "${edition_path}/platforms"
  if [ "${response_status}" != "200" ]; then
    stop "Could not read the platforms of edition ${shown_edition}: $(describe_response)"
  fi
  local r_versions
  r_versions=$(jq -ce '.data.platforms | arrays | map(.r_version)' "${response_file}" 2> /dev/null) \
    || stop "PRISM's list of the platforms of edition ${shown_edition} could not be read"
  read_pins "${PACKAGE_NAME}" "${PACKAGE_VERSION}" "${r_versions}"
  if [ -n "${pins_problem}" ]; then
    stop "${pins_problem}"
  fi

  jq --arg name "${PACKAGE_NAME}" --arg version "${PACKAGE_VERSION}" --slurpfile pins "${pins_file}" '
    $pins[0].pins as $pins
    | {packages: (.keep + [{name: $name, version: $version}
        + (if $pins == [] then {} else {linked_to_hash: $pins} end)])}' "${plan_file}" > "${body_file}"
}

# Sends the update once. Only a 4xx says that PRISM changed nothing, and it
# says so of this request alone, not of an earlier one whose answer was lost.
send_update() {
  local before="${edition_written}"
  echo "Updating ${PACKAGE_NAME} (${shown_change}), and sending back the edition's $(jq '.keep | length' "${plan_file}") other current versions:"
  jq '.packages[-1]' "${body_file}"

  set_written unknown
  send_once PUT "${edition_path}" "${body_file}"
  case "${response_status}" in
    200)
      set_written true
      return
      ;;
    4??) set_written "${before}" ;;
  esac
  if ! retryable; then
    stop "PRISM did not accept the update of edition ${shown_edition}: $(describe_response)"
  fi
}

update() {
  local outcome
  while :; do
    check_edition
    read_membership
    jq --arg name "${PACKAGE_NAME}" --arg version "${PACKAGE_VERSION}" --arg replaces "${REPLACES}" \
      -f "${PLAN_FILTER}" "${membership_file}" > "${plan_file}"
    outcome=$(jq -r '.outcome' "${plan_file}")
    case "${outcome}" in
      applied) return ;;
      refused) stop "Edition ${shown_edition} cannot be updated: $(escaped "$(jq -r '.reason' "${plan_file}")")" ;;
    esac

    replaced=$(jq -r '.replaced' "${plan_file}")
    shown_change="$(escaped "${replaced}") → ${PACKAGE_VERSION}"
    build_body
    send_update
    if [ "${edition_written}" = "true" ]; then
      read_membership
      return
    fi
    start_again "PRISM did not confirm the update of edition ${shown_edition}: $(describe_response)"
  done
}

# Holds the membership last read against the last update this run sent.
verify_membership() {
  local problems
  problems=$(jq -r --arg name "${PACKAGE_NAME}" --arg replaced "${replaced}" --slurpfile body "${body_file}" '
    ($body[0].packages | map({name, version})) as $sent
    | map(select(.archived | not) | {name, version}) as $current
    | [ (($sent - $current)[] | "\(.name) \(.version) is not current"),
        (($current - $sent)[] | "\(.name) \(.version) is current, which this run did not send"),
        (if any(.[]; .name == $name and .version == $replaced) then empty
         else "\($name) \($replaced) is not archived but gone" end) ]
    | join("; ")' "${membership_file}")
  if [ -n "${problems}" ]; then
    stop "$(escaped "${problems}")"
  fi
}

set_written false
check_inputs
echo "::group::Update edition ${shown_edition}"
update
if [ "${edition_written}" != "false" ]; then
  verify_membership
fi
case "${edition_written}" in
  true) echo "Updated edition ${shown_edition}: ${PACKAGE_NAME} ${shown_change}" ;;
  unknown) echo "::notice::Edition ${shown_edition} now holds ${PACKAGE_NAME} ${PACKAGE_VERSION}; the answer to this run's update was lost, so it cannot be told whether this run made the change" ;;
  *) echo "::notice::Edition ${shown_edition} already holds ${PACKAGE_NAME} ${PACKAGE_VERSION}; nothing was written" ;;
esac
echo "::endgroup::"
