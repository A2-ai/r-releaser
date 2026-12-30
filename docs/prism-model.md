# PRISM data model, as used by r-releaser

PRISM is A2-ai's R package manager. Nothing in this repo owns PRISM's API, but the actions here are its primary write-path client, so the mental model matters. This page documents the subset these actions touch — inferred from the API interactions and confirmed behavior, not from a PRISM spec.

## Packages

Uploaded artifacts (source tarballs and platform binaries) live in a flat package store. `upload-prism` POSTs each source and binary asset to `POST {api}/packages` (docs assets go to `POST {api}/packages/{package}/versions/{version}/docs`) with a bearer token, `Content-Type: application/octet-stream`, and an `X-Filename` header. PRISM identifies binaries by the metadata embedded in their `DESCRIPTION` (`OS`, `Arch`, `LinkedTo`) — which is why `prepare-binaries.js` rewrites those fields before upload, mapping manifest values to PRISM's vocabulary (`alma8` → `almalinux 8`, `ubuntu22` → `ubuntu 22.04`, `x64` → `x86_64`, `linked_to` → `Rcpp (== 1.0.11), ...`).

PRISM answers 201 when it stores an upload and 200 when it already holds the same bytes. A 409 means it holds something else and keeps it: `covered_by_existing` when a lower-glibc `no_sys_deps` archive covers the binary, `checksum_mismatch` when the same source or binary exists with different content. A published source is never replaced, so a changed source needs a new version. What `upload-prism` makes of each response is tabulated under [`upload-prism`](../README.md#upload-prism). `?no_sys_deps=true` (linux binaries only) tells PRISM the binary was built without system dependency resolution; `&force=true` may accompany it to replace an existing covering package.

## Registries

A **registry** is a namespace for editions. A package's own registry has the package's name and the type `individual package`; `create-edition` requires it and does not create it, because PRISM lets only its administrators create registries. Shared registries (e.g. a team-wide `hyperion-eco`) hold multi-package editions.

- `GET {api}/registries/{name}`

## Editions

An **edition** is a named, resolved snapshot inside a registry: a list of `{name, version}` packages plus the platforms it subscribes to, named by their ids in `GET {api}/platforms`. It serves a binary only on a platform it subscribes to; created with none, it serves sources alone.

- `GET {api}/registries/{registry}/editions/{edition}` is a summary. What the edition holds is at `.../packages`, paged by package version with archived versions included, and its platforms are at `.../platforms`.
- `POST {api}/registries/{registry}/editions/{edition}` creates it. `?latest=true` also brings the registry's `latest` edition up to date, in registries of type `individual package` only.
- `PUT {api}/registries/{registry}/editions/{edition}` replaces its whole list of packages: a version left out is archived. Without platform fields it keeps its platforms. `?force=true` skips the mutability and pin checks; no action here sends it.

An edition can hold several current versions of one package, for different R versions.

Two kinds, by the `mutable` flag:

| | Immutable (`mutable: false`) | Mutable |
|---|---|---|
| Purpose | Permanent snapshot of one package release, e.g. `mypkg/1.2.0` | Rolling channel, e.g. `hyperion-eco/dev` |
| Created by | `create-edition`, one per release | Out-of-band (platform team) |
| Changed by | Never (except `PUT ?force=true`) | `update-edition` bumping one member's version |

### Pins

A binary of a package with `LinkingTo` dependencies records a `linked_to_hash`: a hash of the versions it was built against. An edition serves no such binary until it **pins** that hash for the package version and R version, and PRISM reports no error meanwhile. Writes send pins as `linked_to_hash: [{r_version, hash}]` on a package. An update that lists a package without the field keeps the pins it has.

`create-edition` and `update-edition` pin the version they put in, with the hashes of the binaries PRISM holds at that moment. A binary uploaded later is served only if its hash is pinned already for its R version. PRISM checks every pin, those kept included, against the versions the edition holds, and refuses the write with a 400 when they disagree. So bumping a package that another member links to is refused: that member's pin was made from the old version.

## Known constraints

- `update-edition` does not add a package to an edition: it fails when the edition holds no current version of it. First-time inclusion in a shared edition is a manual step.
- Edition updates are read-modify-write with no conditional-update mechanism (no ETag/If-Match). Two concurrent `update-edition` runs against the same edition can lose one update; reading the edition again for each attempt narrows but does not close that window. Serialize deploys into a shared edition (e.g. a per-edition concurrency group in the calling workflow).
- `?latest=true` only moves `latest` forward: it takes the new version when that is at least as new as the one it holds, and an older version is added to it as archived. No action here moves it back.
