# Contributing to oq

Use `nix develop` in the repository, then `just test`, `just lint`, `just build`,
and `just package`. Rust, the WASM standard library, Node, and tool packages are
pinned through `flake.lock`. `rust-toolchain.toml` supplies the same Rust version
to native non-Nix CI legs. The Nix shell declares Git for the real local-Git
integration fixtures; provide Git explicitly when testing outside Nix.
`npm ci --ignore-scripts` installs the locked
TypeScript compiler and the public Yarn 4.13.0 integration-test tool. Normal
root `npm ci`/`npm install` prepare source-package inputs without invoking Rust;
`just build-bindings` / `npm run build` explicitly compile local WASM.

Keep the document engine independent of any application's schemas. Public API
documentation should explain errors and preservation guarantees. Tests should use
real Org documents and filesystem boundaries wherever possible.

The concrete Org tree is provided by orgize; `org-query` adds source ranges and a
JSON view. Org's literal-block comma-quoting rules apply: `,*` inside a source
or example block is literal text, while an unescaped column-zero heading remains
an outline node. See the [Org manual](https://orgmode.org/manual/Literal-Examples.html).
Paired tests cover both cases, plus exact UTF-8/CRLF byte and line positions.
The original source supplies all exposed content without pre-processing.

The jq compiler/interpreter is jaq. The schema loader compiles every program
once, including those of rules in inactive modes, and keeps the compiled
programs in the `Schema`. Each validation reuses them for every document and
selected node; clones share them. The loader parses jaq's definition library
once per schema and compiles each program with only the definitions whose names
it (transitively) mentions, which resolves every call exactly as the whole
library would. A validation converts the document to jaq's value form once for
all modes and selectors, and each selected node once for its assertion, line,
and message programs. `crates/oq-core/tests/evaluation_parity.rs` pins the
resulting reports, query results, and error texts byte for byte.
Schema text is passed explicitly to both Rust and JS APIs; overlays do not
require rebuilding either binary.

Mutation compares the transformed JSON with its original view, resolves writable
scalars to byte spans, rejects overlaps and conflicts, and reparses the result to
verify shape and scalar round trips. The root `sections` lookup and `children`
tree share source locations; edits through either view work, while conflicting
changes fail before a file write.

`scripts/build-bindings.mjs` invokes the locked TypeScript compiler and the shared
`scripts/build-wasm.mjs` producer for the actual `oq-wasm` crate. The runtime
wrapper only handles allocation/JSON transport.
Each invocation owns a fresh Cargo output directory so a shared inherited target
cannot substitute another source preparation's engine. The
[bindings build contract](bindings-build.md) describes artifact provenance,
cleanup, and the deliberate compiled-cache reuse tradeoff.
Node tests compare parsed trees, queries, edited source, modes, and exact
diagnostics with the native CLI. They also test repeated errors, Unicode,
independent response ownership, and steady memory reuse after warmup.

`just package` and `just release-package` build bindings and stage a separate
prebuilt manifest with no installation build hooks. `just test-package` installs
that archive with normal scripts and executes the public exports while Rust is
unavailable. Published release tarballs contain WASM/declarations and require only
a supported JavaScript runtime.

Git dependencies fetch a source-only archive. Checkout `prepare` emits JS/types
and the exact Rust subtree; dependency `postinstall` always builds that subtree
after fetched-source selection/validation, even if a previous WASM survives.
Yarn verifies the archive checksum; npm Git identifies the pinned commit.
Git installation needs enabled scripts, Cargo/Rust, and the WASM standard
library. Normal `npm rebuild org-query` / `yarn rebuild org-query`
build the installed sources again. See the [layout/lifecycle contract](source-packages.md).

`just test-build-provenance` additionally prepares two same-version source
packages with old timestamps and a warm foreign Cargo target, installs them in
isolated consumers, and checks native/WASM behavior, declarations, and cache
preservation. It compiles the historical fixture and each selected preparation
with real Rust, so this part of `just test` takes a few minutes.

`just test-source-packages` uses actual npm Git and the locked public Yarn tool
with real owned Git fixtures and cold caches. Different real optimization inputs
must retain the same archive checksum/lock while producing different correct
installed engines. A historical compiled-archive fixture must reproduce Yarn
`YN0018`. `node scripts/test-source-packages.mjs --toolchains <bin-a> <bin-b>`
runs the same checks with two explicitly provided toolchains for acceptance;
the mandatory suite requires only the pinned compiler. These tests also check LF
checkout rules, strict layouts, phase order, rebuilds, and failure cleanup.

CI tests Linux x64/arm64, macOS arm64, and Windows x64/arm64 on GitHub-hosted
runners (`ubuntu-24.04`, `ubuntu-24.04-arm`, `macos-15`, `windows-2025`,
`windows-11-arm`); the release archives use the same legs and every other job
runs on `ubuntu-24.04`. Nix jobs install Nix with `cachix/install-nix-action`
and substitute only from `cache.nixos.org`, so no job needs cache credentials.
Every third-party action is pinned to a full commit SHA with its version in a
comment.
Native archive builds select musl on Linux and static CRT on MSVC, following the
[Rust linkage contract](https://doc.rust-lang.org/reference/linkage.html#static-and-dynamic-c-runtimes).
The extracted-artifact test checks ELF interpreter absence on Linux and PE import
tables for dynamic CRT dependencies on Windows, then executes the archived CLI.
Nix packages are built on the three Nix-capable legs. Every job preserves logs;
the CI archive job mirrors them to the configured S3-compatible artifact store
for pushes and manual runs. It is the only CI job that reads secrets, so it does
not run for pull requests, whose code may come from forks, or in release runs,
which call CI without secrets. CI never uses `pull_request_target`, both
workflows default to `contents: read`, and no checkout persists the job token.
`just test-workflow-triggers` checks these properties: GitHub-hosted runners per
leg, SHA-pinned actions, no `pull_request_target`, unpersisted checkout
credentials, secrets only in the `release`-environment `publish` job and the
CI archive job, `id-token: write` only on the `publish` job, and no long-lived
registry token anywhere.
Repository onboarding supplies `MCL_S3_ARTIFACTS_*` variables/secrets. The mirror
is advisory and reports absent configuration; test prerequisites always fail if
missing. Do not create tags or publish packages as part of ordinary feature work.

## Releases

A `v<version>` tag triggers `.github/workflows/release.yml`. The tag must equal
the workspace version (`v0.1.0` for version `0.1.0`) and be reachable from
`stable`. After the full CI suite passes, jobs without secrets build the native
archives on every platform leg, build the npm archive (`just release-package`),
and build both crates from their packaged sources (`just release-crates`).

The `publish` job is the only release job that reads secrets, and the only
job of either workflow granted `id-token: write`. It runs on `ubuntu-24.04` in
the `release` GitHub Environment and takes GnuPG, rclone, Node, npm, Cargo, and
`gh` from `nix develop`. `cachix/install-nix-action` always writes the job
token, which here can write repository contents, into `/etc/nix/nix.conf`; the
job fetches the development shell with it and then deletes it before any step
reads a secret. If the environment limits deployments to selected refs, it must
allow `v*` tags.

crates.io and npm are published by
[trusted publishing](https://docs.npmjs.com/trusted-publishers): the job's
GitHub OIDC token is exchanged for short-lived publish tokens, and no registry
token is stored. For crates.io, the SHA-pinned `rust-lang/crates-io-auth-action`
step obtains a token that expires after 30 minutes and is passed as
`CARGO_REGISTRY_TOKEN` to the publish step only; the action's post step revokes
it when the job ends. For npm, `npm publish --provenance` performs the exchange
itself (npm 11.5.1 or later on Node 22.14.0 or later; the development shell
provides both) and attaches a provenance attestation. The job has no
`setup-node` and no `.npmrc` token: npm falls back silently to a configured
token when the OIDC exchange fails, so `scripts/publish.mjs` refuses to run
while `NODE_AUTH_TOKEN` or `NPM_TOKEN` is set, and also when the job's OIDC
request variables, `CARGO_REGISTRY_TOKEN`, or `GH_TOKEN` are missing. The
environment provides:

| Secret                  | Used for                                                                 |
| ----------------------- | ------------------------------------------------------------------------ |
| `GPG_SIGNING_KEY`       | base64 of the armored or binary secret-key export that signs the release |
| `GPG_KEY_ID`            | that key's full fingerprint; it must be the committed release key's      |
| `GPG_PASSPHRASE`        | the key's passphrase (empty for an unprotected key)                      |
| `CLOUDFLARE_ACCOUNT_ID` | the R2 endpoint `https://<account>.r2.cloudflarestorage.com`             |
| `R2_ACCESS_KEY_ID`      | R2 S3 credentials with read/write access to `downloads-agent-harbor`     |
| `R2_SECRET_ACCESS_KEY`  | (as above)                                                               |

Each secret reaches only the step that uses it. The registries trust the
workflow once, by configuration on each package (a maintainer of the package
does this; the settings are case-sensitive and are validated only when a
publish runs):

- npm: npmjs.com → `org-query` → Settings → Trusted publishing → GitHub
  Actions, with organization `agent-harbor`, repository `oq`, workflow
  filename `release.yml`, and environment `release`. Under allowed actions,
  enable `npm publish`: the release publishes directly, and a publisher
  limited to `npm stage publish` (the default for configurations created since
  September 2026) rejects it. A new configuration expires unless a publish
  through it succeeds within two days, so create it shortly before tagging.
- crates.io: for each of `org-query` and `org-query-cli`, crates.io → the
  crate → Settings → Trusted Publishing → GitHub, with repository owner
  `agent-harbor`, repository `oq`, workflow filename `release.yml`, and
  environment `release`.

Once a release has published through them, harden both registries: on npm,
`org-query` → Settings → Publishing access → "Require two-factor
authentication and disallow tokens" (trusted publishing is unaffected); on
crates.io, each crate's Settings → Trusted Publishing restricts publishing to
trusted publishing only, disabling API tokens for it; then
revoke the npm and crates.io tokens that earlier releases used and delete any
`NPM_TOKEN` and `CARGO_REGISTRY_TOKEN` secrets from the `release` environment.

In order, the job:

- checks the tag (`scripts/release-preflight.mjs`);
- signs (`just release-sign`): refuses unless `GPG_KEY_ID` is the fingerprint
  of the public key committed at `keys/agent-harbor-release-signing-key.asc`,
  imports the secret key into a private temporary GnuPG home, writes each
  archive's `.sha256`, and writes detached armored signatures `.asc` of the
  archive and of its checksum file. Each signature must verify in a second
  temporary home that holds only the committed public key, as a user's would.
  Both homes are removed afterwards, and an `if: always()` step removes them
  even when signing is interrupted;
- uploads the committed public key to
  `agent-harbor-release-signing-key.asc` and `oq/agent-harbor-release-signing-key.asc`,
  then the release to `oq/v<version>/` (`just release-upload versioned`);
- obtains the crates.io token (`rust-lang/crates-io-auth-action`);
- publishes (`scripts/publish.mjs`): the crates `org-query` then
  `org-query-cli` in one `cargo publish`, which waits for the library to reach
  the crates.io index before publishing the CLI, then the npm package
  `org-query` with provenance, then the GitHub release with all archives, checksums, and
  signatures, and the release public key;
- points `oq/latest/` at the release (`just release-upload latest`).

Every step can run again after a partial release. Publishing asks crates.io
and npm whether the version exists and skips what is already published (a
yanked crate version fails instead), and an existing GitHub release receives
its assets again. Re-run the failed `publish` job rather than the whole
workflow: it reuses the archives its run already built, which are kept for 30
days. Release logs are kept for 90 days as the build evidence of a published
version.

Downloads are served from the R2 bucket `downloads-agent-harbor` at
`https://downloads.agent-harbor.com`, with rclone from the development shell:

- `agent-harbor-release-signing-key.asc` (at the bucket root) and
  `oq/agent-harbor-release-signing-key.asc` hold the committed release public
  key, served with `Cache-Control: no-cache`. An upload never replaces a key
  object with different bytes; it fails instead. Changing the release key is
  a deliberate act: commit the new public key, update the `release`
  environment's `GPG_*` secrets, and replace both objects by hand.
- `oq/v<version>/` holds every archive under its released name, such as
  `oq-v0.1.0-linux-x64.tar.gz` or `org-query-0.1.0.tgz`, each with `.asc`,
  `.sha256`, and `.sha256.asc`. These objects are cached as immutable. An
  upload never replaces an archive or checksum with different bytes; it fails
  instead. A rerun may replace signatures, which sign the same bytes.
- `oq/latest/` holds exactly the newest release under versionless names:
  `oq-latest-<platform>-<arch>.tar.gz` and `org-query-latest.tgz`, each with
  the same four companions. The archives and signatures are byte-identical to
  the versioned ones, so `gpg --verify oq-latest-linux-x64.tar.gz.asc
oq-latest-linux-x64.tar.gz` verifies the alias. The `.sha256` file is the
  versioned one and names the versioned archive, which tells the version that
  `latest` holds. These objects are served with `Cache-Control: no-cache`.
  Objects of earlier releases are removed from `oq/latest/`; prereleases and
  releases older than its current contents leave it unchanged.

Both upload stages download every object again and compare it byte for byte
with the local file. `just test-release` tests signing with a real disposable
GnuPG key (through a copy of the signing script beside that key's public half;
the committed script refuses it), uploads with real rclone against a local S3 server
(`rclone serve s3`), and the registry checks that make publishing repeatable.
