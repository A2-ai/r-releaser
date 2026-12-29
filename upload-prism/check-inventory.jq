# Prints one line per problem with a prepared directory. No output means the
# directory may be uploaded.
#
# $manifest and $inventory come from --slurpfile, so each is an array of the
# JSON values in its file. The positional arguments are the names of the
# directory's entries.
#
# The name, package and version rules repeat shared/manifest-schema.js, which
# cannot run here. \z is used because $ also matches before a final newline.

def reserved: ["manifest.json", "prepared-inventory.json"];

def bare_name: test("\\A[^-./\\\\\\x00-\\x1f\\x7f][^/\\\\\\x00-\\x1f\\x7f]*\\z");
def package_name: type == "string" and test("\\A[A-Za-z][A-Za-z0-9.]*[A-Za-z0-9]\\z");
def package_version: type == "string" and test("\\A[0-9]+([.-][0-9]+)+\\z");
def digest: type == "string" and test("\\A[0-9a-f]{64}\\z");

def problem(condition; message): if condition then message else empty end;

def shape_problems:
  problem(($manifest | length) != 1 or ($manifest[0] | type) != "object";
    "manifest.json must hold one JSON object"),
  if ($inventory | length) != 1 or ($inventory[0] | type) != "object" then
    "prepared-inventory.json must hold one JSON object"
  else
    $inventory[0]
    | problem((.files | type) != "object"; "prepared-inventory.json: \"files\" must be an object"),
      problem((.skipped | type) != "object"; "prepared-inventory.json: \"skipped\" must be an object")
  end;

# The fields the upload is routed by. A field the asset's type needs is an
# error when missing; no_sys_deps may be absent, which is not the same as false.
def routing_problems($shown):
  problem(.type != "source" and .type != "binary" and .type != "docs";
    "\($shown): \"type\" must be \"source\", \"binary\" or \"docs\""),
  problem(.package | package_name | not; "\($shown): \"package\" must be an R package name"),
  problem(.version | package_version | not; "\($shown): \"version\" must be an R package version"),
  problem(.type == "binary" and ((.os | type) != "string" or .os == "");
    "\($shown): a binary entry needs \"os\""),
  problem(.type == "binary" and has("no_sys_deps") and (.no_sys_deps | type) != "boolean";
    "\($shown): \"no_sys_deps\" must be a boolean");

def name_problems($name):
  problem(($name | bare_name | not) or any(reserved[]; . == $name);
    "\($name | tojson): not a bare asset file name");

def file_problems($name):
  ($name | tojson) as $shown
  | name_problems($name),
    if type != "object" then
      "\($shown): must be an object with \"entry\", \"sha256\" and \"transformed\""
    else
      problem(.sha256 | digest | not; "\($shown): \"sha256\" must be 64 lowercase hex characters"),
      problem((.transformed | type) != "boolean"; "\($shown): \"transformed\" must be a boolean"),
      if (.entry | type) != "object" then
        "\($shown): \"entry\" must be an object"
      else
        (.entry | routing_problems($shown)),
        problem(($manifest[0] | has($name)) and .entry != $manifest[0][$name];
          "\($shown): \"entry\" differs from its manifest.json entry"),
        problem(.transformed == true and .entry.type != "binary";
          "\($shown): only a binary can be transformed"),
        problem(.transformed == false and (.entry | has("sha256")) and .sha256 != .entry.sha256;
          "\($shown): not transformed, but its digest differs from the producer's")
      end
    end;

# Skip rules apply to binaries alone. Whether the recorded rule really matched
# is for prepare-prism to get right; it is not checked again here.
def skipped_problems($name):
  ($name | tojson) as $shown
  | name_problems($name),
    problem((if type == "object" then .rule else null end) | type != "string" or . == "";
      "\($shown): a skipped asset must record the \"rule\" that matched, as a non-empty string"),
    problem(($manifest[0] | has($name))
        and ($manifest[0][$name] | if type == "object" then .type else null end) != "binary";
      "\($shown): skipped, but only a binary can be skipped");

def inventory_problems:
  ($inventory[0].files | keys) as $files
  | ($inventory[0].skipped | keys) as $skipped
  | ($manifest[0] | keys) as $known
  | problem(($files | length) == 0; "prepared-inventory.json names no file to upload"),
    ($inventory[0].files | to_entries[] | .key as $name | .value | file_problems($name)),
    ($inventory[0].skipped | to_entries[] | .key as $name | .value | skipped_problems($name)),
    (($files - ($files - $skipped))[] | "\(tojson): under both \"files\" and \"skipped\""),
    (($known - $files - $skipped)[] | "\(tojson): in manifest.json but under neither \"files\" nor \"skipped\""),
    (($files + $skipped | unique) - $known | .[] | "\(tojson): not in manifest.json"),
    ((reserved + $files) - $ARGS.positional | .[] | "\(tojson): missing from the prepared directory"),
    ($ARGS.positional - reserved - $files | .[] | "\(tojson): in the prepared directory but not under \"files\"");

[shape_problems] as $shape
| if ($shape | length) > 0 then $shape[] else inventory_problems end
