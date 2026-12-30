# The linked_to_hash pins a package version needs in an edition, read from the
# binaries PRISM stores for it: GET /packages/{pkg}/versions/{version}/archives.
# $r_versions lists the R versions of the edition's platforms.
#
# PRISM serves no binary of a version that links to other packages until the
# edition pins the hash of what the binary was built against, and says nothing
# about it. An edition holds one pin per R version, so two hashes for one R
# version are a conflict the caller cannot settle.

def built_on: [.os_release.distribution, .os_release.version, .architecture] | map(strings) | join(" ");

[.data.archives[] | select(.linked_to_hash != null)] as $linked
| [ $r_versions | unique[] as $r
    | {r_version: $r,
       hashes: ([$linked[] | select(.r_version == $r)] | group_by(.linked_to_hash)
                | map({hash: .[0].linked_to_hash, binaries: (map(built_on) | unique)}))}
    | select(.hashes != []) ]
| { pins: map(select(.hashes | length == 1) | {r_version, hash: .hashes[0].hash}),
    conflicts: map(select(.hashes | length > 1)) }
