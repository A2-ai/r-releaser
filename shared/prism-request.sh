# shellcheck shell=bash
#
# Requests to PRISM's unified API for the edition actions. Sourced, not run.
# The caller sets PRISM_API_URL, AUTH_TOKEN and RETRY_COUNT.
#
# Bodies travel in files: a shared edition's membership can be larger than one
# command-line argument may be.

work_dir=$(mktemp -d)
trap 'rm -rf "${work_dir}"' EXIT
response_file="${work_dir}/response"
response_status=""
transfer_exit=0
PINS_FILTER="$(dirname "${BASH_SOURCE[0]}")/linked-to-pins.jq"
pins_file="${work_dir}/pins"
pins_problem=""

# A line break in text that is not ours would otherwise start a log line the
# runner could read as a workflow command.
escaped() {
  local text="$1"
  text="${text//'%'/%25}"
  text="${text//$'\r'/%0D}"
  text="${text//$'\n'/%0A}"
  printf '%s' "${text}"
}

fail() {
  echo "::error::$1"
  exit 1
}

require_match() {
  local name="$1" value="$2" pattern="$3" expected="$4"
  if [[ ! "${value}" =~ ${pattern} ]]; then
    fail "${name} must be ${expected} (got \"$(escaped "${value}")\")"
  fi
}

require_package_name() {
  require_match "$1" "$2" '^[A-Za-z][A-Za-z0-9.]*[A-Za-z0-9]$' "an R package name"
}

require_package_version() {
  require_match "$1" "$2" '^[0-9]+([.-][0-9]+)+$' "an R package version"
}

# Sends one request and leaves its status in response_status and its body in
# response_file. The status is 000 when no complete response arrived, except
# for a redirect: that is never followed, whatever became of its body.
#
# Reads are open, so only a write carries the token.
send_once() {
  local method="$1" path="$2" body_file="${3:-}"
  local options=(--disable --silent --output "${response_file}" --write-out '%{http_code}'
    --connect-timeout 30 --max-time 600 -X "${method}")
  if [ "${method}" != "GET" ]; then
    options+=(-H "Authorization: Bearer ${AUTH_TOKEN}" -H "Content-Type: application/json")
  fi
  if [ -n "${body_file}" ]; then
    options+=(--data-binary "@${body_file}")
  fi

  : > "${response_file}"
  transfer_exit=0
  response_status=$(curl "${options[@]}" "${PRISM_API_URL}${path}") || transfer_exit=$?
  if [ "${transfer_exit}" -ne 0 ] && [[ ! "${response_status}" =~ ^3[0-9][0-9]$ ]]; then
    response_status="000"
  fi
}

# Whether the last response leaves the request undecided.
retryable() {
  [[ "${response_status}" =~ ^(000|429|5[0-9][0-9])$ ]]
}

# The last response in words, for an annotation. Reads and writes put their
# error in different places, and a few routes answer in plain text.
describe_response() {
  if [ "${response_status}" = "000" ]; then
    echo "no complete response (curl exit ${transfer_exit})"
    return
  fi
  if [[ "${response_status}" =~ ^3 ]]; then
    echo "PRISM answered with a redirect (HTTP ${response_status}), which is not followed; check prism_api_url"
    return
  fi
  local text
  text=$(jq -r '
    if (.data | type) == "object" and (.data.message | type) == "string" then
      [.data.message, (.data.details | strings)] | map(select(. != "")) | join(": ")
    elif (.message | type) == "string" then
      [(.error | strings), .message] | join(" - ")
    else error("not an error body") end' "${response_file}" 2> /dev/null) || text=$(cat "${response_file}")
  echo "HTTP ${response_status}${text:+ $(escaped "${text}")}"
}

# send_once, repeated with doubling waits while the request is undecided. The
# caller reads response_status, which is still an undecided one when the
# attempts are used up.
request() {
  local method="$1" path="$2"
  local attempt=1 wait_seconds=2
  while :; do
    send_once "$@"
    if ! retryable || [ "${attempt}" -ge "${RETRY_COUNT}" ]; then
      return 0
    fi
    echo "::warning::${method} ${path}: $(describe_response); retrying in ${wait_seconds}s (attempt ${attempt} of ${RETRY_COUNT})"
    sleep "${wait_seconds}"
    wait_seconds=$((wait_seconds * 2))
    attempt=$((attempt + 1))
  done
}

# Works out the pins of a package version in an edition whose platforms have
# the given R versions (a JSON array). Leaves them in pins_file, or the reason
# there are none to send in pins_problem, for the caller to end the run with.
# shellcheck disable=SC2034  # the callers read pins_problem
read_pins() {
  local name="$1" version="$2" r_versions="$3"
  pins_problem=""
  request GET "/packages/${name}/versions/${version}/archives"
  if [ "${response_status}" != "200" ]; then
    pins_problem="Could not read what PRISM holds of ${name} ${version}: $(describe_response)"
    return 0
  fi
  if ! jq --argjson r_versions "${r_versions}" -f "${PINS_FILTER}" "${response_file}" > "${pins_file}" 2> /dev/null; then
    pins_problem="PRISM's list of archives for ${name} ${version} could not be read"
    return 0
  fi
  local conflicts
  conflicts=$(jq -r '.conflicts
    | map("R \(.r_version): " + (.hashes | map("\(.hash) (\(.binaries | join(", ")))") | join(", ")))
    | join("; ")' "${pins_file}")
  if [ -n "${conflicts}" ]; then
    pins_problem="The binaries of ${name} ${version} were built against different versions of the packages it links to, and an edition can pin only one linked_to_hash per R version. $(escaped "${conflicts}")"
  fi
}
