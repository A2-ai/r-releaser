# r-releaser

GitHub Actions for building R packages into source tarballs and platform binaries, describing them in a metadata manifest, and deploying them to [PRISM](docs/prism-model.md), A2-ai's R package manager.

These actions are consumed by the workflow templates in [A2-ai/r-package-workflows](https://github.com/A2-ai/r-package-workflows). A typical release run sequences them as:

```
build-src ──► build-bin (once per platform) ──► merge-manifests ──► prepare-prism ──► upload-prism ──► create-edition / update-edition
```

Deployment is split across two jobs, so that the job holding the PRISM token never opens an archive:

```
... ──► merge-manifests ──► prepare-prism (no token) ──► upload-prism (token) ──► create-edition / update-edition
```

## Actions

### setup-build-env

Prepares the build environment before `rv sync` runs: installs the
distro's compiler toolchain (`toolchain: auto`, or `none` to skip) and system
libraries (`sysdeps: auto` resolves them with `rv sysdeps`; `none` skips; a
space-separated package list installs exactly those). With `auto`,
`sysdeps_ignore` names dependencies to pass as `--ignore` flags (for rules the
database resolves to nonexistent package names) and `sysdeps_extra` names
packages to install in addition (for requirements the database omits).
`rv_config` names the rv config file `rv sysdeps` should read (as
`--config-file`), for repos whose release syncs a file other than
`rproject.toml`; empty uses rv's default. Before installing system libraries on an EL clone (AlmaLinux/Rocky/CentOS), EPEL is
installed and the builder repo (PowerTools on EL8, CRB on EL9+) is enabled for
that install; on RHEL/UBI both are best-effort — EPEL comes from the Fedora
mirror and CRB is enabled only if the system defines it. An empty `auto` result is
ambiguous and annotated as such: either nothing is required, or the platform
is unsupported by `rv sysdeps` (almalinux10 and native Rocky are known
unsupported). Detects dnf/microdnf/yum/apt-get/zypper and uses sudo only when
not root. The distro toolchain and system libraries are linux-only; with
`toolchain: auto`, rustup (stable toolchain, minimal profile) and xz install
on linux and macOS unless `rust: none` — a dependency compiled from source
during `rv sync` may need them, which is unknowable up front. With
`rust: none`, xz still installs when `src/rust/vendor.tar.xz` is present.
No-op on Windows.

### build-src

Rewrites `DESCRIPTION` in the working directory with caller metadata (plus `GitOrigin`/`GitSHA`), strips `Remotes:`, runs `R CMD build .`, and writes a `source` manifest entry.

| Input | Default | Notes |
|---|---|---|
| `library` | required | R library path for the build (`R_LIBS_SITE`/`R_LIBS_USER`) |
| `metadata` | `{}` | JSON object of scalar fields merged into `DESCRIPTION` and the manifest |
| `build-vignettes` / `resave-data` / `md5` | `true` | Map to the corresponding `R CMD build` flags |
| `user` | — | Passed as `--user=<user>` |
| `manifest_path` | `manifest.json` | Where the manifest entry is written |

Outputs: `tarball_path`, `tarball_name`, `manifest_path`, `linking_to_deps` (JSON array parsed from `LinkingTo`).

### build-bin

Runs `R CMD INSTALL --build` on the source tarball, names the product `{pkg}_{ver}_{platform}_{arch}_{rminor}{ext}`, resolves each `LinkingTo` dependency's version from the installed library, and **merges** a `binary` entry into the manifest (an existing manifest at `manifest_path` is preserved, not overwritten).

The platform tag embeds the `/etc/os-release` `ID` plus major version (e.g. `linux_almalinux8`). Building on a distro that is not listed in [`shared/platforms.json`](shared/platforms.json) fails immediately, because `prepare-prism` would be unable to map the binary later.

On linux, every shared object in the installed package is verified against the [portability contract](docs/portability-contract.md) (a static `readelf` read of `DT_NEEDED`), and the result is recorded in the manifest as `no_sys_deps`, alongside the highest required `GLIBC_` version as `glibc_max`. When verification cannot run, a claimed build fails and an unclaimed build warns and records neither field.

| Input | Default | Notes |
|---|---|---|
| `src_tarball_path` | required | Source tarball from build-src |
| `library` | required | Library containing the package's dependencies |
| `linking_to_deps` | `[]` | JSON array from build-src's `linking_to_deps` output |
| `include_builtin_linking_to_deps` | `false` | When `true`, base/recommended packages ([`builtin_packages.json`](build-bin/builtin_packages.json)) are included in `linked_to`; excluded otherwise |
| `no_sys_deps` | `false` | Claims binary portability per the [portability contract](docs/portability-contract.md); the build fails when the claim is violated or cannot be verified. Linux-only; ignored with a warning elsewhere |
| `manifest_path` | `manifest.json` | Merged into, not replaced |

Outputs: `binary_path`, `binary_name`, `manifest_path`.

### build-docs

Builds the package's [pkgdown](https://pkgdown.r-lib.org) site with `Rscript`, tars the resulting `docs/` directory into `{package}_{version}_docs.tar.gz`, and **merges** a `docs` entry into the manifest.

Any `_pkgdown.yml` found under `working_dir` is normalized first: `url`, `template`, `redirects` and `destination` are stripped and `template: {bootstrap: 5}` is prepended, because PRISM serves the site inside its own chrome and at its own paths. A package without a `_pkgdown.yml` gets a minimal one. `pkgdown::build_site` is retried with `examples = FALSE` if the first attempt fails, and the compressed tarball is rejected above 200 MB — the limit the docs endpoint accepts.

| Input | Default | Notes |
|---|---|---|
| `library` | required | R library path holding pkgdown and the package's dependencies |
| `working_dir` | `.` | Package source root (where `DESCRIPTION` lives) |
| `repo_url` | `''` | Value for R's `repos` option during the build |
| `manifest_path` | `manifest.json` | Merged into, not replaced |
| `asset_name` | `{package}_{version}_docs.tar.gz` | Release asset name and manifest key, so it must not collide with the source tarball or any binary |

Outputs: `docs_tarball_path`, `docs_tarball_name`, `manifest_path`.

### merge-manifests

Collects per-job manifests (uploaded as workflow artifacts) from `manifest_dir` matching `manifest_glob`, merges them, validates the result against the [manifest schema](shared/schemas/manifest.schema.json), and writes `manifest.json` at the workspace root. Conflicting duplicate keys fail the merge; identical duplicates are tolerated.

### deploy-prism

Retired. It deployed in a single job, unpacking archives beside the PRISM token. The action now fails at once with a message naming its replacement, [`prepare-prism`](#prepare-prism) followed by [`upload-prism`](#upload-prism). A workflow that still calls it has to be regenerated with the current gh-prism.

### prepare-prism

Checks a directory of downloaded release assets against its `manifest.json` and prepares it for `upload-prism`. It takes no token and makes no request, so it belongs in a job that has no secrets.

In order, it:

1. Validates `manifest.json`.
2. Checks the directory against the manifest before changing anything: every entry has a file, every other file has an entry, each is a regular file with no other link, and each recorded `sha256` matches.
3. Rewrites each binary's embedded `DESCRIPTION` and deletes the binaries a `skip` rule matches.
4. Writes [`prepared-inventory.json`](#the-prepared-inventory) last, so a run that stops part-way leaves a directory `upload-prism` refuses.

The directory is prepared in place. It reads archive listings as GNU tar and Info-ZIP print them, so it runs on Linux runners.

Preparing the same binary twice gives the same bytes, so a re-run uploads an archive PRISM already holds instead of a conflicting one. A rewritten archive lists its members in name order, with an entry for every directory, records owner 0 and no zip extra fields, and keeps each file's time. A directory that holds anything takes the latest time of what it holds. This holds for the same versions of `tar`, `gzip` and `zip`: a runner image that changes one of them can change the bytes.

| Input | Default | Notes |
|---|---|---|
| `assets_dir` | required | Directory that directly holds `manifest.json` and every asset it names, and nothing else |
| `skip` | — | Comma-separated skip rules. Tokens joined with `+` must all match; a binary is skipped when any rule matches. Tokens match a binary's `os`, `os_codename`, `arch` or `r_version` in the manifest, e.g. `windows+4.3, ubuntu22, arm64`. A rule that matches no binary fails the step before anything is changed |
| `require_digests` | `false` | `true` fails when a manifest entry records no `sha256`. With `false`, an entry without one is not compared; an entry that records one is always compared |

Output: `prepared_dir`, the absolute path of the prepared directory.

`require_digests: true` shows that every asset matches `manifest.json`. It does not show that the manifest came from the intended build: a replaced manifest with matching replaced assets passes. Neither `prepare-prism` nor `upload-prism` verifies an attestation or chooses an artifact. The calling workflow must verify the manifest's attestation before it runs `prepare-prism`, and must hand the prepared directory to the deploy job by the artifact ID the preparation job returned.

### upload-prism

Uploads a directory prepared by `prepare-prism`. This is the action for the job that holds the PRISM token. It opens no archive and runs none of `tar`, `unzip`, `zip`, `node` or `gh`; it needs `bash`, `curl`, `jq`, `sha256sum` and `find`.

Before any request it checks the directory against `prepared-inventory.json` and stops if they disagree. It refuses:

- a `prepared_dir` that is empty, missing or a symlink, or that does not directly hold `manifest.json` and `prepared-inventory.json`;
- a subdirectory, a symlink, a hard link or a special file in the directory;
- a file the inventory does not name, a named file that is missing, and a file whose `sha256` differs from the inventory's;
- an inventory that disagrees with the manifest, or that names nothing to upload.

It then uploads each file the inventory names, routed by the entry recorded there, as a raw `application/octet-stream` body, against PRISM's unified API (`prism_api_url` ends in `/api/v1`). Source and binary assets go to `{prism_api_url}/packages`; `docs` assets go to `{prism_api_url}/packages/{package}/versions/{version}/docs`. Sources are sent first, then binaries, then docs, by name within each.

What PRISM answers decides the outcome of each asset:

| Response | Asset | Outcome | Output |
|---|---|---|---|
| 201 | any | stored | `stored-assets` |
| 200 | source, binary | PRISM already holds the same content | `unchanged-assets` |
| 200 | docs | failure: PRISM answers 201 whenever it stores docs | |
| 409 `covered_by_existing` | binary | not stored: a lower-glibc `no_sys_deps` archive covers it (warning) | `covered-assets` |
| 409 `checksum_mismatch` | binary | not stored: PRISM holds a different archive and keeps it (warning naming both hashes) | `kept-existing-assets` |
| 409 `checksum_mismatch` | source | failure: PRISM keeps the source already published for that version, so the change has to be published as a new version | |
| any other 409 | any | failure | |
| any other 2xx, any 3xx | any | failure, not retried | |
| any other 4xx | any | failure, showing PRISM's `error` and `message` | |
| 429, 5xx, no complete response | any | retried with doubling backoff up to `retry_count` attempts, then failure | |

A redirect is never followed, so the token is sent only to `prism_api_url`. A source that fails ends the run: nothing after it is sent. After any other failure the remaining assets are still uploaded. Any failure exits non-zero.

`?no_sys_deps=true` is sent only for a linux binary, when the `no_sys_deps` input is true **and** the entry records `no_sys_deps: true` from build-bin's verifier; an entry recording `false` or lacking the field warns and uploads unflagged. `force` adds `force=true` to those requests and has no effect without `no_sys_deps`.

Key inputs: `prism_api_url`, `auth_token`, `prepared_dir` (required); `package_name`, `retry_count`, `no_sys_deps`, `force`. Outputs: `stored-assets`, `unchanged-assets`, `covered-assets` and `kept-existing-assets` (JSON arrays of file names, one per outcome above); `uploaded-assets` and `uploaded-count` (all four together); `failed-count` (assets not attempted after a failed source are not counted).

`prepared_dir` must be the directory that directly holds `prepared-inventory.json`. When the prepared directory reaches this job as a workflow artifact, check where the download step put it: it can be a subdirectory named after the artifact.

### create-edition

Creates the **immutable** edition `{package}/{version}` in the registry named after the package, against PRISM's unified API. Run it after `upload-prism`: PRISM must already hold the version.

The registry must exist, with type `individual package`. Only a PRISM administrator can create one, so a missing registry fails the step.

| Input | Default | Notes |
|---|---|---|
| `prism_api_url`, `auth_token`, `package_name`, `package_version` | required | The token needs `registry:create_edition` on the package's registry |
| `latest` | `false` | `true` also brings the registry's `latest` edition up to date. Once that edition exists the token needs `registry:update_edition` too |
| `platform_ids` | `all` | The platforms the edition subscribes to: `all`, or a comma-separated list of platform ids of that PRISM deployment |
| `retry_count` | `3` | Attempts per request on 429, 5xx and network errors |

An edition serves a binary only on a platform it subscribes to. `all` means every platform PRISM has when the edition is created, whether or not this release built for it, so a binary uploaded later can be served too. A platform PRISM adds afterwards is not included.

A package with `LinkingTo` dependencies gets no binary in an edition until the edition pins the hash of what the binary was built against. The action reads the hashes from the binaries PRISM holds and sends one per R version. If the binaries for one R version carry different hashes it fails before creating anything, and names the binaries that carry each hash.

The pins are set once, when the edition is created. A binary of such a package that is uploaded later is served only if the edition already pins its hash for its R version. One for an R version that had no binary at that time, or one built against other versions of the linked packages, is not served. Serving it takes a forced update of the edition, which this action never makes.

An edition that already exists is left as it is and the step succeeds, so a re-run is safe; `latest` and `platform_ids` then have no effect. In both cases the log lists the platforms the edition serves the version on. Where it serves none although PRISM holds a binary that fits, the step prints a warning and still succeeds.

### update-edition

Replaces one version of a package in an existing **mutable** edition, against PRISM's unified API, and leaves everything else in the edition as it was. Run it after `upload-prism`: PRISM must already hold the version.

| Input | Default | Notes |
|---|---|---|
| `prism_api_url`, `auth_token`, `registry`, `edition`, `package_name`, `package_version` | required | The token needs `registry:update_edition` on the registry |
| `replaces` | empty | The version to take out. Needed only when the edition holds more than one current version of the package |
| `retry_count` | `3` | Attempts per read, and for the whole update, on 429, 5xx and network errors |

What it does depends on the package's current versions in the edition, that is, those not archived:

| The edition holds | Result |
|---|---|
| the requested version | Nothing is written and the step succeeds, so a re-run is safe. `replaces` is then ignored |
| one other version | It is replaced |
| several other versions | Fails naming them, unless `replaces` names one of them |
| none | Fails: the action cannot add a package to an edition |

It also fails, writing nothing, when the requested version is older than the one it would replace, when `replaces` names a version that is not current, and when the edition is missing or immutable.

The other versions are sent back by name and version alone, so PRISM keeps their pins, and the edition keeps its platforms. The new version's pins are read from the binaries PRISM holds, as in [`create-edition`](#create-edition), for the R versions of the edition's platforms. After the update the action reads the edition back and fails unless the new version is current, the replaced one is archived and the other current versions are those it sent.

**A failed step does not mean that nothing changed.** The error says which it was, and so does the output `edition-written`, which is set on failure too:

| `edition-written` | Meaning |
|---|---|
| `true` | PRISM confirmed the update. If the step failed, the check after it did |
| `unknown` | An update was sent and its answer was lost, so this run may have made the change. The step succeeds when it then finds the edition as it wanted it |
| `false` | No update was sent, or PRISM refused it |

PRISM checks every pin in the edition against the versions the edition holds, and the action has no way around that check. It therefore refuses, before anything changes:

- a package built against another version of a `LinkingTo` package than the edition holds, or, in a registry of type `repository`, against one the edition does not hold at all;
- a package that another member of the edition links to, because that member is pinned to the old version. This needs an administrator, or one update of both members.

Do not let two runs update the same edition at once. Each reads the edition and sends all of it back, so the later one can undo the earlier one's change.

## The manifest

`manifest.json` is a JSON object keyed by release-asset filename, defined by [`shared/schemas/manifest.schema.json`](shared/schemas/manifest.schema.json) and validated at merge and deploy time by the dependency-free checker in [`shared/manifest-schema.js`](shared/manifest-schema.js). Source entries carry provenance metadata (`GitOrigin`, `GitSHA`, `PrismRemote*`); binary entries carry `os`, `os_codename`, `arch`, `r_version`, and `linked_to`, plus the optional portability fields `no_sys_deps` and `glibc_max` on linux builds; docs entries are just `package`, `version`, and `type: "docs"`, which is how [`upload-prism`](#upload-prism) knows to route the asset to the docs endpoint. Every entry also carries `sha256`, the digest of the file as the build action wrote it; manifests from versions that did not record it have none.

Releases built before the build actions recorded `sha256` stay as they are. Their manifests carry no digests, so a workflow that sets `require_digests: true` does not deploy them, and that requirement is not relaxed for them. Maintainers are not asked to rebuild or re-release them.

## The prepared inventory

`prepared-inventory.json` is written by `prepare-prism` beside `manifest.json` and read by `upload-prism`. The two files describe different things:

| | `manifest.json` | `prepared-inventory.json` |
|---|---|---|
| Written by | the build actions, merged by `merge-manifests` | `prepare-prism`, as its last step |
| Describes | what the build produced: every asset, with the `sha256` of the file as built | what may be uploaded: every file in the prepared directory, with the `sha256` of the file as prepared |
| Changed by preparation | never | — |

```json
{
  "files": {
    "pkg_1.0.0.tar.gz": {
      "entry": { "package": "pkg", "version": "1.0.0", "type": "source", "needs_compilation": false, "sha256": "<digest as built>" },
      "sha256": "<digest as prepared>",
      "transformed": false
    }
  },
  "skipped": {
    "pkg_1.0.0_windows_x64_4.4.zip": { "rule": "windows" }
  }
}
```

- `files` has one entry per file to upload. `entry` is the asset's manifest entry, copied unchanged; a field the producer left out stays out. `sha256` is the digest of the file as prepared. `transformed` is `true` only for a binary whose `DESCRIPTION` was rewritten, which is why its digest differs from the manifest's. Source and docs assets are never transformed, so their two digests are equal.
- `skipped` has one entry per binary a skip rule removed, with the rule that matched.
- `files` and `skipped` share no name, and together they name exactly the manifest's keys.

A prepared directory is flat: the two JSON files and exactly the files named under `files`, with no subdirectory and no link.

`upload-prism` checks all of this again. That check is for completeness and corruption between the two jobs. It is not a second attestation: the preparation job is trusted to transform the assets correctly.

## Development

```sh
npm ci          # single workspace install (shared, build-src, build-bin, build-docs, merge-manifests)
npm test        # vitest across all packages
npm run bundle  # rebuild every action's dist/ with ncc — commit the result
```

CI enforces tests, up-to-date `dist/` bundles, and actionlint. The JS actions run from their ncc bundles (`dist/index.js`); `prepare-prism/prepare.js` and `prepare-prism/prepare-binaries.js` run unbundled and therefore must not require anything outside `node:` builtins and `../shared`. `upload-prism` runs `upload.sh` and `check-inventory.jq`, and `create-edition` runs `create-edition.sh` and `update-edition` runs `update-edition.sh` and `plan.jq`, both with `shared/prism-request.sh` and `shared/linked-to-pins.jq`; none of them may call `node` or an archive tool. `deploy-split.test.js` holds each action to its side of the split.

## Versioning

Two branches are in use, and neither is tagged.

- `deploy-prism` is the branch existing consumers reference, as `@deploy-prism`. It does not have `prepare-prism`, `upload-prism` or `build-docs`, so those cannot be referenced from it.
- `feat/gh-compatibility` has every action described here, including `prepare-prism` and `upload-prism`.

A change reaches a consumer on its next workflow run once it is on the branch that consumer references. Semver tags (`v1.0.0` with a moving `v1` major tag) may be introduced later once the release process stabilizes.
