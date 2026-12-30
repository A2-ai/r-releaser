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

- `GET/POST {api}/registries/{registry}/editions/{edition}` (`?latest=true` on POST to enter the latest-history)
- `PUT {api}/registries/{registry}/editions/{edition}` (`?force=true` to bypass immutability/linkedToHash verification)

Two kinds, by the `mutable` flag:

| | Immutable (`mutable: false`) | Mutable |
|---|---|---|
| Purpose | Permanent snapshot of one package release, e.g. `mypkg/1.2.0` | Rolling channel, e.g. `hyperion-eco/dev` |
| Created by | `create-edition`, one per release | Out-of-band (platform team) |
| Changed by | Never (except `PUT ?force=true`) | `update-edition` bumping one member's version |

### linkedToHash

Per package, per R version, PRISM pins which compiled binary satisfies a `LinkingTo` relationship via a `linkedToHash` map (`r_version → hash`). On `GET` it arrives as that map; a `PUT` body wants it as an array of `{r_version, hash}`. `update-edition` preserves other packages' hashes verbatim but **drops** the updated package's hash so the server re-resolves it against the freshly uploaded binaries. A hash-verification failure on PUT can be bypassed with `force`, at the cost of skipping that safety check.

## Known constraints

- `update-edition` cannot add a package to an edition — the API accepts membership changes only through other channels, so the action hard-errors if the package isn't already a member. First-time inclusion in a shared edition is a manual step.
- Edition updates are read-modify-write with no conditional-update mechanism (no ETag/If-Match). Two concurrent `update-edition` runs against the same edition can lose one update; the retry loop narrows but does not close that window. Serialize deploys into a shared edition (e.g. a per-edition concurrency group in the calling workflow).
- The `latest` flag on edition creation is append-only history; there is no API here for demoting a latest edition.
