# What to do to an edition so that it holds the requested version of a package.
#
# Input: the edition's whole membership, [{name, version, archived}].
# $name and $version are the requested package version. $replaces names the
# version it takes the place of, or is "".
#
# Output, one of:
#   {outcome: "applied"}                     it is current already
#   {outcome: "replace", replaced, keep}     keep: every other current version
#   {outcome: "refused", reason}

# The order PRISM's edition writes use (rv::Version): "-" separates like ".",
# and trailing zeros do not count.
def order:
  gsub("-"; ".") | split(".") | map(tonumber? // 0)
  | until(length == 0 or .[-1] != 0; .[:-1]);

def refused(reason): {outcome: "refused", reason: reason};

map(select(.archived | not) | {name, version}) as $current
| [$current[] | select(.name == $name) | .version] as $held
| if $held | index([$version]) then
    {outcome: "applied"}
  elif $held == [] then
    refused("it holds no current version of \($name), and this action cannot add a package to an edition")
  elif $replaces == "" and ($held | length) > 1 then
    refused("it holds more than one current version of \($name) (\($held | join(", "))); name the one to replace in the replaces input")
  elif $replaces != "" and ($held | index([$replaces]) | not) then
    refused("it does not currently hold \($name) \($replaces), which the replaces input names; it holds \($held | join(", "))")
  else
    (if $replaces == "" then $held[0] else $replaces end) as $replaced
    | if ($version | order) < ($replaced | order) then
        refused("\($name) \($version) is older than \($replaced), the version it would replace")
      else
        {outcome: "replace",
         replaced: $replaced,
         keep: ($current | map(select(.name != $name or .version != $replaced)))}
      end
  end
