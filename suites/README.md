# Home CI suites (PIPT-12)

Every home repository's CI comes from here. Our Forgejo build (nelsong6/forgejo, patch
0010) runs, for a repository with `ci-<suite>` topics, the workflows in `suites/<suite>/`
of this repository at `main` (or at the branch its `CI_SUITES_REF` Actions variable names),
always with `default` beside them. A run's first job checks this repository out and every later job
checks out that same commit, which an external release part's build is sent too: nothing merged here
after a run starts reaches it (PIPT-69). No suite calls a workflow or names an action here by
`@main`, which Forgejo would read from main when the job starts. A repository keeps no CI files of its own except a
job no suite covers.

## A repository's topics

A repository's CI is its Forgejo topics: its `ci-<suite>` topics are the suites it takes, and
its setting topics (below) what they do; everything else follows from the repository. What
acts on a repository reads its own topics from Forgejo, never a list (PIPT-78): a suite reads
the running repository's, and a take-up finds the repositories it goes to by theirs among the
owners' live repositories (Forgejo's search, archived ones and mirrors aside). A repository
with no `ci-` topic runs no suite, and an archived one none at all.

## The list of repositories

Which topics each repository carries, and which suites its default branch requires, are
infra-bootstrap's list: `tofu/forgejo-repositories.tf` in romaine-life/infra-bootstrap, applied
by its OpenTofu (PIPT-78). Putting a repository on the suites, changing its suites or settings,
or taking it off is a PR there. Nothing here reads the list.

- A listed repository's topics are exactly its entry's, `ci-<suite>` ones included.
- Its default branch, once it has a commit, requires each suite's pull-request statuses,
  `Suite <suite> / * (pull_request)`, `default` included.

The suites validate what a repository carries when they read it (`config.mjs`): a topic
combination that can't run, such as `web-static` beside `web-image`, fails the suite.

### Suite upkeep

After each push to main here, the `Suite upkeep` workflow (`suites/upkeep.mjs`) goes through the
owners' live repositories on the suites, found by their own topics as a take-up finds them:

- A `CI_SUITES_REF` naming a pipeline-templates branch that no longer exists is removed, so
  the repository's suites come from `main` again.
- A release repository (`ci-release`) with a download that keeps only its newest file
  (`latest`) and has no lock yet gets its first pin: upkeep starts the repository's
  `release/dependencies.yml`.

A PR that changes how it does this shows what it would do.

### The action artifact

Actions reach a runner as a versioned artifact, never a git checkout (FRUN-5). After each push
to main here, the `Publish action` workflow (`suites/publish-action.mjs`) publishes the
repository's tree at that commit, without `.git`, as the OCI artifact
`forgejo.romaine.life/romaine-life/pipeline-templates/action`, tagged with the commit and
`main`: `uses: romaine-life/pipeline-templates/actions/<x>@main` is the `main` tag, path
`actions/<x>` inside it. It is one gzip tar layer titled `action`, of artifact type
`application/vnd.romaine-life.action.v1`, with the commit as its
`org.opencontainers.image.revision`; anyone reads it without signing in.

- oras, which pushes it, is copied out of its image, pinned by digest through Artifact Keeper.
- The run signs in with its own token for the integration `pipeline-templates-action-publish`
  (`write:package`, on a push or dispatch of main only).
- Runs go one at a time, and `main` moves only forward: a run whose commit comes before the
  one `main` holds publishes its commit's tag and leaves `main` alone, so a run finishing late
  never takes it back.
- It then reads what it published back as the runner will, signed in to nothing, and fails
  unless `actions/home-cache/action.yml` and `suites/default/ci.yml` are in it.

A PR that changes how it does this shows what a push would publish, signed in to nothing, and
reads the published `main` back the same way.

### What applies a repository

Two kinds of setting topic name what applies the repository where it runs, when something
other than a release does; the suites read neither, and strip-owner waits for it before a merge
is delivered. `nas` is homesvc on the NAS applying each merge to its default branch there
(AHT-177), and `applier-<service>.<where>` is any other service, by the source
`<service>/<where>` it reports as on ntfy's `activity` topic: avatar-pack's is
`applier-avatars.home`, home's avatars service loading each of its releases (AVATARS-6). A
repository carries at most one of them, and one homesvc applies carries `nas`, which homesvc
reads, never `applier-homesvc.nas`.

### Setting topics

A CI selection is a property of the repository: one of its Forgejo topics. A suite reads the
running repository's topics from Forgejo's API when it runs, never from the pull request's
checkout, so a change can't alter its own gate: the suite action reads them with the job's
token into `CI_TOPICS` (the suites pass it `token: ${{ github.token }}`), and `pull-request check`
reads them with the PC's Forgejo sign-in (`FORGEJO_TOKEN`, else git's credential helper).
A check's fingerprint includes them, so a topic change never reuses an earlier pass.
Without its topic a setting is off. `topics.mjs` lists them.

| Topic | Selects |
|---|---|
| `go-test-linux`, `go-test-windows`, and the same for `rust`, `cmake`, `dotnet`, `python`, `android` | The platforms the toolchain's tests run on: Linux with neither, Windows with `-test-windows` alone, both with both; Android's on Linux only |
| `go-race` | Every package's tests run again under the race detector, in the Linux test job |
| `go-cargo` | The Go tests run cargo (merge-queue's Cargo bumps): the go suite's test jobs, and a group test holding the repository, set up the pinned Rust toolchain (`actions/rust-toolchain`) first, as `release-tofu-provider`'s set up tofu |
| `rust-typos`, `rust-machete`, `rust-audit` | Rust lints; `audit` checks RustSec's advisories, read fresh through Artifact Keeper, when `Cargo.lock` changes |
| `windows-powershell` | The PowerShell parse check runs in Windows PowerShell too |
| `service-postgres`, `service-manticore`, `service-greenmail`, `service-forgejo` | The tests' services, each the one image every repository's tests use (`suites/conventions.mjs`). GreenMail has two accounts, `alice@example.com` and `bob@example.com`, password `secret`, each signing in with its whole address. The tests get `DATABASE_URL`, `MANTICORE_URL`, or GreenMail's `SMTP_HOST`, `IMAP_HOST` and `POP3_HOST` (one address) with `SMTP_PORT`, `IMAP_PORT`, `POP3_PORT` and, over TLS, `SMTPS_PORT`, `IMAPS_PORT`, `POP3S_PORT`, and `GREENMAIL_CERT`: a file holding the certificate GreenMail presents. Forgejo, on SQLite, has a site administrator, `tfadmin`, whose password and token it makes for the run: the tests get `FORGEJO_HOST` (its address, which is also its `ROOT_URL`), `FORGEJO_USERNAME`, `FORGEJO_PASSWORD` and `FORGEJO_API_TOKEN` |
| `test-tool-bash`, `test-tool-hexdump`, `test-tool-forgejo-runner`, `test-tool-conpty` | Tools the Rust and C tests need beyond the runner's image, each defined once in `suites/conventions.mjs` (`testToolDefs`) and set up before the tests (`suites/rust/tools.mjs`), each on its own platform only, nothing built and nothing kept past the job. On Linux: `hexdump` is apt's `bsdextrautils`, through Artifact Keeper; `bash` is bash 5.3.9, Ubuntu 26.04's prebuilt package pinned by its path in Artifact Keeper's Ubuntu cache and its sha256, unpacked into the job's temporary folder, and the tests get `BASH_PATH`; ordos/shell's bash-comparison suite needs both (ORD-45); `forgejo-runner` is upstream's forgejo-runner 13.2.1 for Linux, from Artifact Keeper's code.forgejo.org cache checked by upstream's sha256, which the tests get as `SOURCE_FORGEJO_RUNNER`: ix/source's runner tests register it with ix/source on loopback and run jobs on it, never against Forgejo (ORD-982). On Windows: `conpty` is the ConPTY NuGet package ix/ix's release pins (1.25.261109001), from Artifact Keeper's NuGet feed checked by its sha256, its `conpty.dll` and `OpenConsole.exe` unpacked into one folder that the tests get as `IX_TEST_CONPTY`: ix/entry's move tests put the pair beside each build, as a move on Windows needs (ORD-854) |
| `cluster-image` | A cluster service builds and smoke-tests its own image; without it the service renders and pins what upstream publishes |
| `web-image` | The web app builds its image |
| `web-static` | The web app deploys to its Static Web App |
| `web-history` | The tests compare with the base branch, so the test job gets full history (`origin/<base>`) |
| `release-source` | A documentation repository cuts a source release |
| `release-module` | A library (Go module or Cargo crate), a data repository its services load (avatar-pack), or this repository's package of the suites ([The package](#the-package)): a merge that changes the code takes the next tag and publishes it with its source, building nothing; merge-queue then writes the bump onto the default branch of each repository whose `go.mod` requires it (MQ-8), unless it is `no-take-up`. No PC installs a library, so it can't be an `app`: a component that joins ordos takes `release-module` and leaves `app`. With a joined cluster image, its `rust-build-linux-` targets are the programs that image's pod stages from the release (spotify-player's session): the `module` job builds them on its Linux runner and publishes them beside the source with `SHA256SUMS` (`release/programs.mjs`); a module builds no other target |
| `release-go`, `release-rust`, `release-npm`, `release-python`, `release-dotnet`, `release-cmake`, `release-powershell`, `release-android` | The toolchains a release builds ([An Android app](#an-android-app) for `android`) |
| `rust-build-windows-amd64`, `rust-build-windows-arm64`, `rust-build-linux-amd64`, `rust-build-linux-arm64`, `rust-build-gba`, `rust-build-wasm` | The Rust release targets (`gba` is a Game Boy Advance ROM, `wasm` a WebAssembly module for a page); with none, Linux x86_64 |
| `version-from-manifest` | The version series comes from the root manifest's version, or a fork's `VERSION` file; for a release that builds nothing, from its pinned download's ([What a release downloads](#what-a-release-downloads)) |
| `version-four-part` | Versions take a fourth part, `.0` |
| `app` | The release is one app's: once published, at-update installs it on every home PC (the suite's [`deliver` job](../README.md#app-delivery), AHT-231) |
| `release-external` | The repository's own `.forgejo/workflows/build.yml` builds a release part: the release dispatches it with the tag it reserved, and publishes the files that build uploads (`release/complete-external.mjs`). On a pull request that changes what the release reads, it builds the part too, stamped with the tag its merge would take, and keeps the files ([below](#a-release-external-part-on-a-pull-request)), which the merge publishes instead of dispatching it |
| `release-tofu-provider` | The repository, `terraform-provider-<type>`, is an OpenTofu provider: its release publishes it to Artifact Keeper ([OpenTofu providers](#opentofu-providers-on-artifact-keeper)), and its Go tests run with OpenTofu on PATH, `TF_ACC=1` and `TF_ACC_TERRAFORM_PATH` naming tofu, so its tests drive it through tofu |
| `release-artifact-keeper` | The release is a toolchain piece its users pin rather than install as the newest (romaine-life/ammon, ORD-926): once published, its programs go to Artifact Keeper, an archive an OS, and the run prints the pin naming them ([Pinned toolchain pieces](#pinned-toolchain-pieces-on-artifact-keeper)) |
| `c-release-linux` | A C release builds a second part on Linux, beside the Windows one (`release/plan.mjs`), for a C program outside the world that CI runs on both |
| `no-take-up` | No take-up reaches the repository when a module or package it requires releases: merge-queue writes it no Go bump, and no npm take-up (`release/dependencies.yml`, `web-app/dependencies.yml`) is dispatched to it; its requirements move only by hand. No repository has it now; at-home-tools had it while it was taken apart (AHT-231, AGT-85), since each take-up cost a full CI run and release for programs that were leaving it |
| `anvil-cargo` | merge-queue reads the repository's Cargo crates as part of its dependency graph: a change to a crate is group-tested with every repository carrying this topic whose Cargo.toml takes it, and lands with a bump of their `tag = "…"` and `cargo update -p` (ATT-55). Without it merge-queue reads only the repository's Go modules, as it did before Cargo support; the suites read nothing from it |
| `anvil-sets` | The repository's pull requests take part in sets (MQ-13): merge-queue reads their Forgejo dependency links, and the go, rust and release suites' scope jobs read each pull request's companions (the open pull requests it depends on in other repositories carrying the topic): the tests and the release's check-build build with them (MQ-31), and their heads are in those checks' fingerprints and the build the pull request attests, so a merge never publishes a build that held one. Without it neither reads a link: each pull request is tested and lands alone, as before sets |

### What the repository's name and files decide

A cluster service or web app is configured by its name and layout, not a topic (PIPT-30):

- Its image is `forgejo.romaine.life/<owner>/<repo>` (`cluster-image`, signing in to the
  registry with the publish job's own short-lived token, which nelson's Forgejo integration
  `ci-image-publish` takes, with no stored token, BAO-15) or
  `romainecr.azurecr.io/<repo>` (`web-image`). It builds from `k8s/image/` when its
  `Dockerfile` is there, else from the root.
- A cluster service's other images, beside its own (FORGEJO-68): each
  `k8s/image/<name>/Dockerfile` builds `forgejo.romaine.life/<owner>/<repo>-<name>` in that
  folder (nelsong6/forgejo-runner's runner image at the root and its Docker sidecar in
  `k8s/image/docker/`, `forgejo-runner-docker`). Each is one of the service's images in
  everything below: its inputs are the service's image check's (rule 2), it is self-tested,
  kept for its merge and published from its PR's build, numbered with the repository's
  version, and pinned in the file that pins it, by the same pin PR as the service's own; a
  joined release builds it again only when its own inputs changed. The release's `image.txt`
  names one pin a line, the repository's own first.
- Its Static Web App is `<repo>-app` in resource group `<repo>-rg` (`web-static`).
- `k8s/` is what the cluster runs, rendered as a Helm chart (`Chart.yaml`, as release
  `<repo>`, with its `values.yaml` and once more over each `values-<case>.yaml` beside it),
  a kustomization (`kustomization.yaml`), or an Argo CD app of apps (`root-app.yaml`).
- The pin file is the one tracked YAML file that pins the image by digest: as one string,
  `<image>:<tag>@sha256:<digest>`, or, for an upstream chart that names its image by separate
  values, a map whose `registry` and `repository` make the image, with its `tag` and its
  digest as `sha256: <hex>` (OpenProject's chart) or `digest: sha256:<hex>` (Bitnami's); a
  release sets that map's tag and digest. Its top-level
  `release` map, if it has one, holds pin fields named for what each takes: `tag`,
  `commit`, `version` (the tag without its v), `date` (when the release was pinned, UTC,
  to the second), or the PR the release's commit merged, `prNumber`, `prTitle`, `prUrl`.
  The pin PR links the work package that PR links.
- A version already published is delivered as it was published: a rerun of the release (its
  scope finds the release on the run's own commit and publishes), or a dispatch on the commit
  it was cut from, takes the image its release's `image.txt` names
  (once the registry still serves that digest) and goes on to the pin PR, building and
  pushing nothing; a pin PR of that release already open is left be. A published release
  from another commit, or one whose `image.txt` differs from what it records, fails before
  anything is built.
- Its npm packages are each `package.json` at the root or one directory down with a `test`
  script. Each package's lint and tests are a check of their own, `check-test (<folder>)`
  (`.` for the root's).

A Rust release builds each target its `rust-build-` topic names, with the values the root
`Cargo.toml` gives it under `[workspace.metadata.pipeline-templates.targets.<target>]` (a single
package's under `[package.metadata...]`): `package` builds that Cargo package alone with its own
default features, for a workspace that ships a different program per platform; `features` and
`noDefaultFeatures` are Cargo's; a Linux target with a `glibc` floor such as `"2.35"` builds
through zig, which another architecture than the runner's x86_64 needs. Windows ARM64 builds
with the Windows runner's LLVM clang. A WebAssembly target also takes `file` (below).

Three more values sit in the same table itself (`[package.metadata.pipeline-templates]` or the
workspace's), for ordos, the world's one executable (ATT-55). `go = true` says the Rust build runs
Go: ordos's `build.rs` builds every Go role as one `-buildmode=c-archive` and links it in. Its
rust test jobs, its group tests and its release builds then set up the Go its root `go.mod`
names, cgo compiles with the runner's gcc (the WinLibs UCRT build on Windows), Go's locks count as
its packaging, its Go reaches our modules from Forgejo as a Go job's does, and each Windows file it
releases fails if it imports a MinGW runtime DLL, as a Go DLL does. In a group test (anvil's graph
gives ordos's crate what its `go.mod` requires), a Go component's change reaches the Rust build
too: the member's `go.work` uses its own module and every Go module of the group its `go.mod`
requires, and every package of its workspace is tested. `pdb = true` publishes each Windows program's and DLL's PDB beside it
(`ordos-windows-amd64.pdb`), which Windows' crash reports are read with; the release profile has to
make one, and MSVC writes none under `strip = "symbols"`. A world's root (ordos, `[package.metadata.anvil]
world = true`) also publishes the files its build stages beside the executable that its
repository's `at-app.toml` names (`rust/build.mjs` publishMade). Its build makes nothing (kb
world-build-makes-nothing, ORD-97): what it ships but doesn't compile is pinned in
`release/dependencies.json`. (`make = true` set up uv for a world build that made music-core's
model through uv and pwsh until ORD-97, and zig and cargo-zigbuild until browser-test's Linux
driver left the world, ORD-84; zig remains only for a Linux target at a glibc floor.) A
repository with Go beside its Rust that builds them apart (logline) sets neither flag.

A Game Boy Advance ROM (`rust-build-gba`, target `thumbv4t-none-eabi`) is an agb crate as agb's
template lays it out: the folder whose `.cargo/config.toml` builds for that target and builds the
standard library there (`[unstable] build-std`), a workspace of its own, since Cargo reads that
file in the folder it runs in and the setting would reach every crate of one workspace
(`rust/gba.mjs`). Cargo builds it in that folder, on the root's toolchain (a nightly with
`rust-src`), and agb-gbafix, at the agb version the crate's `Cargo.lock` holds, makes each
program a ROM titled with its name in capitals (`power-lines` as `POWER LINES`). The rust suite
runs rustfmt in that folder and clippy there for the GBA, as the release builds it; a GBA
program runs only on the console, so it has no host tests.

A WebAssembly module for a page (`rust-build-wasm`, target `wasm32-unknown-unknown`) is the
crate's `cdylib`, built on Linux with the standard library rustup installs for the target. It
publishes with no platform in its name, as Go's `js/wasm` build did: under the `file` its
target's values name (fzt-browser's `file = "fzt.wasm"`, one cdylib), else as Cargo writes it
(`fzt_browser.wasm`). The page's JavaScript, CSS and fonts are its part's
`release/assets/rust-wasm32-unknown-unknown/` files, published beside it, and a root
`package.json` naming a package publishes them as the npm package like any release's
([npm packages](#npm-packages-on-forgejo)). Nothing else ships: a Rust module needs no `wasm_exec.js`, and
the page's loader instantiates it itself. Its tests are the crate's host tests, which the rust
suite runs as for any crate (a `cdylib` beside an `rlib` lets them call it).

A release publishes what its build leaves at the top of `dist/` under its own names (CMake
installs there, `release/assets/<part>/` adds files beside them), a Rust binary under its
platform (`tuimail-x86_64-pc-windows-msvc.exe` as `tuimail-windows-amd64.exe`) and a folder as
`<folder>-windows.zip` or `<folder>-linux.tar.gz`, with `SHA256SUMS` listing every file. A GBA
ROM publishes with its part's `release/assets/rust-thumbv4t-none-eabi/` files as one
`<program>.zip`, since the emulator loads them together (power-lines-gba's `power-lines.zip`:
the ROM and its mGBA script); like every ZIP a release publishes, it is signed by at Terminal's
certificate in `<program>.zip.signature.json`, which home-sync checks. A .NET
release publishes each project that is neither a test project nor referenced by another. A
consumer that wants other names (home-sync) renames on install.

A few other things come from the repository rather than its topics (`suites/conventions.mjs`): its
Rust toolchain is its `rust-toolchain.toml` (channel and components), as rustup reads it, else
the pinned stable; its Node major is its `.nvmrc` or `.node-version`, else 24; its Python is
its `.python-version`, else 3.12, and its Python projects are the root's `pyproject.toml`,
else each directory holding one. A release numbers on from the repository's newest `vX.Y.N`
tag (v0.1 with none; a new series starts with its first tag made by hand, such as `v0.2.0`),
or with `version-from-manifest` on the root `Cargo.toml` (or a workspace's one default
member), `CMakeLists.txt`, `package.json` or `VERSION`: a fork's file holding, alone on its
first line, the upstream release it is built on, so it numbers on that version (nelsong6/forgejo's
`v17.0.1` makes `v17.0.1.N`, its runners' `v13.2.1` makes `v13.2.1.N`), as Nelson's rule for
forks has it (PIPT-7). Some are the same everywhere: OpenTofu 1.11.0,
with each repository's state at `<repo>.tfstate` in the `nelsontofu` account's `tfstate`
container, `README.md` the one document the docs suite requires, and each test service's
image (Postgres 18.6, Manticore 29.9.0, GreenMail 2.1.3, and Forgejo 17.0.1, our server's version). And a Go release builds what its `.goreleaser.yaml` lists, through `goreleaser build` (the
suite keeps versions, upload and home-sync): one Linux job builds the programs, the Windows
runner the `c-shared` DLLs, and each file GoReleaser builds publishes under the name its
`binary` gives it. Every program under `cmd/` must be one of its builds, every program and
DLL must carry the release's `VERSION`, and a Windows
DLL fails if it imports a MinGW runtime DLL (`lib*.dll`), which nothing ships beside it.

A build carries `VERSION` when its ldflags stamp it, `-X <package>.<variable>={{ .Env.VERSION }}`,
into a variable the program links. The linker ignores an `-X` naming anything else without a
word, so the go suite's tests check each one against the source on every Go pull request, and
the release again before it builds: on each of the build's targets, `go list` says the program
links the package (`main` is the program's own) and `go doc` that the package declares the
variable. Every build that fails is listed at once. Whether a program reads its version is its
own business; the check is about the stamp landing.

## A Go PR whose go.mod conflicts with its base

A PR that takes a module's new release itself and the bump merge-queue wrote onto the default
branch for it change the same `go.mod` and `go.sum` lines, so once one lands the other conflicts
and Forgejo can't update it (PIPT-66). merge-queue then dispatches `go/dependencies.yml` on the
default branch with the PR's number and the head it judged (`pr`, `head`), the only thing that
workflow does (`go/conflicts.mjs`): it merges the default branch into the PR's branch, keeps each module at
the newer of the two versions, keeps what only the PR added or dropped, takes the newer `go`
and `toolchain`, unions `go.sum`, runs `go mod tidy`, and pushes the merge, a new head
merge-queue carries on with. It runs on the default branch because `ci-repo-write`, the write
token's integration, is limited to it. A conflict it can't settle (in another file, or a PR
that changes `go.mod`'s `replace` or other directives) is written to the head as a failed
`go.mod merge` status, linking the run, and merge-queue reports it as the conflict. A PR that
moved or closed meanwhile is left to its own events.

## An image joined to a release

A repository that releases and builds an image (its `cluster-image` or `web-image` topic)
releases them together under one version. A CMake, .NET or Python release builds on Windows
when that toolchain's tests run on Windows alone, else on Linux, and a release syncs the
repository's Forgejo push mirrors, when it has any, before it dispatches anything (a sync
that fails, as one racing Forgejo's own push of the tag does, is tried twice more 10 seconds
apart, then fails the release). Once a release is published, the
repository's own `.forgejo/workflows/released.yml`, when it has one, runs on its default
branch (spirelens' Steam Workshop upload). A cluster image's release publishes the
image and proposes its pin.
The image is built again only when its inputs (its `Dockerfile`, `.dockerignore` and what it
copies in) changed since the release that built the image the pin file runs; otherwise the
release keeps that image, and its pin PR moves only the pin fields, so the pod isn't
restarted. On a PR the image's `--self-test` runs with the assembled release at `/ci/dist`,
in a layer only the check runs, for an image that runs a release binary it doesn't hold.
A joined image is built once, on its PR, as a service's own image is ([An image's PR
build](#an-images-pr-build)): the release's `check-package` builds it with the tag its merge
would take and keeps it, the release's scope attests its fingerprint, and the merge's
`finalize`, building it, pushes the PR's image instead, the same digest. A module's joined
image (fzt-frontend) is checked and kept by the `cluster-service` suite's image check, and its
`module` job publishes it.

A joined image is the release's own part even when the release builds nothing else, its only
other part `release-external` (nelsong6/forgejo-runner: the Linux runner image, and the Windows
runner its `build.yml` builds): `check-package` checks and keeps the image with no
`check-build` to wait for, and the merge's `finalize` publishes it and stages its `image.txt`
beside the part `build.yml` uploads; the release is complete once both are in. The plan's
`has-local` says whether the release builds parts of its own, and `local-part` whether it
stages one, those builds' files or its image's `image.txt`.

## An image's PR build

A cluster service's or web app's own image (`cluster-image` or `web-image`) is built once, on
its PR (`cluster-service/prior-image.mjs`), and so is an image [joined to a
release](#an-image-joined-to-a-release), whose check is the release's `check-package`. The
PR's image check builds it with the tag its merge would take as `APP_VERSION`, runs its
self-test, and keeps it as the run's `check-image` artifact (the image as `docker save` writes it, and its ID; each
of a service's other images in a folder of its own there, by its name), for a
week; the scope attests, for each image, a fingerprint of what that build reads: the `Dockerfile`,
`.dockerignore` and what the `Dockerfile` copies, where it builds and the image's name, the
version it stamps, and the pipeline-templates files `image.mjs` runs. The merge, once it has
reserved its tag, looks through the merged PR's runs of the suite for one that attested the
same fingerprint and whose check passed, loads that image and pushes it under the tag. The
runners' Docker keeps images in containerd's store, so an image's ID is the digest a push
gives it, and the merge checks the pushed digest is the one the PR built. With no such run (a
direct push, another release took the tag first, the image expired) the merge builds it, as
it would anyway. An image whose `Dockerfile` declares `ARG SOURCE_SHA` stamps the commit,
which only the merge makes, so it is built on the merge (landing-page, tuimail).

### Our Go modules in an image

An image's `docker build` gets our Go modules (`forgejo.romaine.life/romaine-life/*`, and `github.com/romaine-life/*` for those named before AGT-85) from Forgejo
through git, as every suite Go step does (`go/environment.mjs`), never through the home Go
proxy: a module's new tag is on Forgejo at once, while the proxy (Artifact Keeper, whose
source is proxy.golang.org reading the module's GitHub push mirror) has it only later, so the
image check of a bump to it would otherwise fail (PIPT-61). When the build's `go.mod` requires one,
`image.mjs` passes `GOPRIVATE` and `GONOSUMDB` as build arguments, and the git settings that
fetch them from Forgejo, signed in with the job's short-lived `ci-repo-read` token (`actions/forgejo-token`), as the BuildKit
secret `go-private-git`, a git config file that is never an argument or in a layer. The
Dockerfile declares the arguments in its build stage, installs git there, and mounts the
secret for its `go mod download` alone; every other module still comes through the proxy:

```dockerfile
ENV GOPROXY=https://artifacts.home.romaine.life/go/go,direct
ARG GOPRIVATE GONOSUMDB
RUN sed -i 's#https\?://dl-cdn.alpinelinux.org/alpine#https://artifacts.home.romaine.life/alpine/alpine#' /etc/apk/repositories && apk add --no-cache git
COPY go.mod go.sum ./
RUN --mount=type=secret,id=go-private-git,target=/root/.gitconfig go mod download
```

Built by hand without them, the arguments are empty and the modules come through the proxy, as
before.

### A private repository in an image

A patched upstream is a fork repo on Forgejo whose pinned commit the image builds (kb
`patch-upstream-project`), and that repository is private. Whenever the job has its
`ci-repo-read` token, `image.mjs` passes the BuildKit secret `forgejo-git`, whatever the build
context holds: a git config file that signs in to every repository on Forgejo with that token
(read:repository, for any nelsong6/* or romaine-life/* job), never an argument or in a layer.
The Dockerfile installs git and mounts the secret for the one step that fetches the commit:

```dockerfile
ARG UPSTREAM_VERSION=v1.2.3
ARG SOURCE_COMMIT=0123456789abcdef0123456789abcdef01234567
RUN --mount=type=secret,id=forgejo-git,target=/root/.gitconfig \
      git init -q . && \
      git fetch -q --no-tags https://forgejo.romaine.life/nelsong6/<upstream>-source.git \
        "+refs/heads/ours/$UPSTREAM_VERSION:refs/remotes/source/ours" && \
      git checkout -q "$SOURCE_COMMIT"
```

Built by hand without it, the fetch is refused: give it `--secret id=forgejo-git,src=<file>`.

## A cluster service's smoke test

A cluster service with scripts in `ci/smoke/` (each file directly there, executable, run in
name order) gets `check-smoke` on a pull request that changes `k8s/`, `ci/smoke/`, what its
own images' builds read, or what a script names on a `# reads: <glob> ...` line (openbao's
store test applies `tofu/`) (PIPT-86, `cluster-service/smoke.mjs`). It renders `k8s/` as
`check-manifests` does (the chart with its own `values.yaml`, or every app of an Argo CD app of
apps), builds the repository's own images (`cluster-image`), which run in their pins' place,
and runs each script with `smoke` on its `PATH` and `SMOKE_NETWORK` (the run's Docker network),
`SMOKE_RENDERED` (every rendered document, as a JSON list) and `SMOKE_IMAGES` (each manifest
image and the image the run runs for it, every other one through Artifact Keeper by its digest),
on the runner's Linux image with Artifact Keeper's settings (`home-cache`) and the suites'
OpenTofu.
A script holds only its assertions and what only a test needs (a stand-in source, a client
container on the network); it starts what it tests:

- `smoke start <Kind>/<name> [--instance <name>] [--only <c,...> | --without <c,...>] [--env <container>/<NAME>=<value>] [--no-wait] [--timeout <seconds>]`
  runs a workload's pod (a Deployment, StatefulSet, DaemonSet, ReplicaSet, Job, CronJob or Pod;
  a name ending in `*` takes the one whose name starts so) as Docker containers, translated from
  its pod spec: a network holder in the pod's place, reached by the pod's name and the names of
  the Services that select it; its init containers to completion in order, a sidecar
  (`restartPolicy: Always`) ready by its startup probe before the next; then its containers, with
  their user, groups, read-only root, capabilities, privilege (a privileged container in its
  host's cgroup namespace, as on the cluster), environment, mounts, devices and DNS as rendered.
  It returns once each container's readiness probe (else startup probe) passes, read from
  Docker's health events: an exec probe runs in the container, an HTTP or TCP probe from beside
  it in the pod's network. A container that exits first fails it, as does the deadline (300 s by
  default). A Job's containers run to completion, each exiting 0, and the pod is removed after,
  so it can run again. A field with no Docker form (host networking, a hostPath other than a
  device, a gRPC probe) fails the start, naming it. `--env` sets or replaces a variable, and may
  name the rendered value it replaces as `$(NAME)`. A CloudNativePG `Cluster` starts as the
  suites' Postgres (`conventions.mjs`, which must be its major version), reached as
  `<name>-rw`, with its `<name>-app` Secret as the operator makes it.
- Volumes are folders on the runner's Docker host, laid out as the kubelet lays them out: an
  emptyDir, a claim (one for the run, shared by every pod that names it) and an NFS share start
  empty and writable, given to the pod's `fsGroup`; a ConfigMap's or Secret's keys are files with
  their modes, mounted read-only.
- Secrets: a rendered one as it is; an ExternalSecret's values are made up for the run and fill
  its template; one the render doesn't hold (made outside the chart) is the script's to set.
  `smoke secret <name> <key> [<value>]` reads a value, or sets one before a pod uses it.
- `smoke address <Kind>/<name>` is the pod's address on the network, which the job reaches;
  `smoke container <Kind>/<name> [<container>]` a container's Docker name, or with none the
  pod's holder, which `docker run --network container:<it>` joins; `smoke image <Kind>/<name>
  <container>` the image a container runs; `smoke claim <claim>` a claim's folder on the Docker
  host, for files a pod should find there.

Everything the run made (its containers, those its scripts put on its network or in a pod's
network, the network, the folders, its images) is removed when it ends, failed or not, after
each container's log on a failure; a cancelled run's is removed by `smoke.mjs stop`.

## A landing's release builds, made before it lands (MQ-11)

A library change that lands makes a release of every app that uses it, through the bump
merge-queue (anvil) writes onto each app's default branch (MQ-8). Those builds are made while the
library change is still a pull request, so nothing compiles after it merges. anvil plans the
landing without pushing: the tag the library takes, each app's bump commit, made in its clone with
a fixed author, committer and date, and the tag each app's release will take (`predict.mjs`). Its
module proxy serves the library's not-yet-tagged version to Go (romaine-life/merge-queue README,
Module proxy), so the builds record real versions. Nothing here acts until anvil dispatches the
run and writes the trailer and status below; until then every release runs as it did.

A set of pull requests that land as one (merge-queue README, Sets; MQ-13) is planned by its root
the same way: each other member's commit is its pull request's change merged onto its default
branch with the versions it takes, one commit authored by the pull request's opener and committed
by merge-queue, its message the pull request's title with the trailers `Anvil-Landing:` and
`Anvil-Prebuilt:`. To this run it is a member like any other (a parent, the files the commit writes
over it, and the people and dates), so its plan's shape is the same; anvil lands no member of the
set until this run has passed.

**The prebuild run**, `release/group.yml`, is dispatched by anvil on the library pull request's
head branch, next to the group test (`default/group.yml`, which replaces `go/group.yml`), with
inputs `pr` and `plan` (`{"id","digest"}`); a newer dispatch for the same pull request cancels
the older (`release/group.mjs`):

- `plan`, on Linux, runs no repository's code. It reads the plan from
  `https://anvil.home.romaine.life/prebuild/<id>.json` with the job's read token, checks its
  SHA-256 against `digest`, and checks it is this repository's at this head. For each member anvil
  marks `prebuild`, it fetches the parent commit alone, writes the planned files over its tree
  (`hash-object`, `update-index`), makes the commit with the plan's message, author, committer and
  dates (`commit-tree`, no user configuration), and fails naming the repository when the SHA isn't
  the plan's. In each commit it computes the release's build fingerprint at the planned tag, as the
  release run will (`prior-build.mjs` `buildFingerprint`), and prints
  `CI_PREBUILT_V1 {"repo","commit","tag","fingerprint","parts","plan"}`. When the plan has a
  `library` (below), it makes the library's landing commit again too and fails when it isn't the
  plan's. A member builds after
  landing instead, with the reason in the log, when its release is a module, has external parts,
  joins an image, builds with a toolchain other than Go, Rust or .NET, or needs another Go or Rust
  than the run's (each runner sets up one, the one most members name).
- `build-linux` and `build-windows` each make the commits of the members with parts on that
  runner again, set up their Go, Rust and .NET, and build each part in turn through the release
  suite's own `build.mjs`, with the release build job's environment (`VERSION` the planned tag,
  `RELEASE_*`, the read token as every token, and `GITHUB_REPOSITORY`, `GITHUB_SHA`, `CI_TOPICS`
  and the rest given as the app's). Go reads `GOPROXY` =
  `https://x:<token>@anvil.home.romaine.life/goproxy/<plan>|file://<runner's GOMODCACHE>/cache/download|<home proxy>|direct`
  with `GONOPROXY=anvil.invalid` (so our modules go through the proxies rather than straight to
  git, `GOPRIVATE` still keeping them off the checksum database) and a module cache of the job's
  own, removed after, so a predicted version never enters the runner's shared one. Cargo takes a
  crate at a planned commit (the library's landing commit, or another member's bump) the same
  way: the step before the builds makes each commit a building member's planned `Cargo.lock`
  records again, in a bare repository of the job's own (`_prebuild/.plans/<owner>/<name>.git`)
  holding its parent's whole history and Forgejo's tags (cargo's git takes no ref from a shallow
  repository) with the commit at its predicted tag; each build's git sends every lock's URL for
  that repository there by `insteadOf` (and every other git source to itself, so `fzt-picker`
  never matches a route for `fzt`), with `CARGO_NET_GIT_FETCH_WITH_CLI` and a `CARGO_HOME` of the
  job's own that keeps home-cache's `config.toml`, removed after. Each part's
  `dist/` is kept as the artifact `prebuilt-<owner>.<name>-<part>` for three days the moment it
  is built (`suites/artifacts.mjs`, which speaks the runner's artifact protocol as
  `forgejo/upload-artifact@v4` does, since a job's steps are fixed before it runs: each upload's
  block ids start with a random prefix of its own, so the two build jobs' uploads never share a
  block, and a request that fails in passing is tried again). The builds themselves run without
  the runner's artifact and cache credentials, so no app's build reaches another's files. A
  build that fails fails the job once the others are done.

The plan, version 1:

```json
{"version":1,"id":"<plan>","repo":"<library owner/name>","head":"<library pull request head>",
  "members":[{"repo":"o/app","prebuild":true,"topics":["ci-go","ci-release","release-go","app"],"tag":"v0.3.7",
    "parent":"<sha>","commit":"<sha>","message":"Take ...\n\nAnvil-Prebuilt: o/lib@<head>\n",
    "author":{"name","email","date":"1764590400 +0000"},"committer":{"name","email","date"},
    "files":[{"path":"go.mod","mode":"100644","content":"<base64>"},{"path":"x","deleted":true}]},
    {"repo":"o/mod","prebuild":false}],
  "library":{"repo":"<library owner/name>","parent":"<its default branch's sha>","tree":"<the head's tree>",
    "commit":"<sha>","tag":"v0.1.7","message":"<title> (#<pr>)\n","author":{"name","email","date"},"committer":{"name","email","date"}}}
```

`library` is there when a crate of the library has Rust users: their planned locks record the
commit the library's tag names, so anvil lands the pull request as a commit it makes itself (the
head's tree on `parent`, with the message, author, committer and dates given) rather than a
squash merge, whose commit nobody can predict.

**The release run of a planned commit** (`prior-build.mjs` `findAnvil`). A commit anvil pushes
from a plan carries the trailer `Anvil-Prebuilt: <library owner/name>@<library head>`. When the
merged pull request's own build doesn't match (a bump has none), the reserve job reads the
trailer, gets a read token (the step runs only for a pushed commit whose message names the
trailer), and lists the library repository's `release/group.yml` runs at that head, newest first.
It takes one merge-queue dispatched (`workflow_dispatch`, triggered by `merge-queue`) whose
`plan` job and every build job its parts ran on succeeded, which keeps each part's files for an
hour or more, and whose plan job's log attests this repository, this tag (the one reserve took),
this build's fingerprint and exactly these parts. The plan that line names must be anvil's: read
from `/prebuild/<id>.json` with the read token, it names the trailer's library and head and this
app prebuilt at this tag, so anvil keeps serving a plan until its landing's release runs have
ended. A library whose head holds a workflow of its own that would run as `release/group.yml`
(`.forgejo/`, `.gitea/` or `.github/workflows/release/group.yml`) proves nothing. It probes a
download with the read token. `finalize` then downloads those files from the library's repository with a
read token and publishes them as it publishes a pull request's. With no trailer, or no match,
the release builds as before.

## A release-external part on a pull request

A merge publishes what its pull request built of a `release-external` part, as it does the
suite's own builds (rule 1, PIPT-55). On a pull request that changes what the release reads
(`node _ci/suites/inputs.mjs release`, its `build` output), the repository's `build.yml`
builds the part as the release would:

- It stamps the tag the merge would take: `./_ci/actions/release-version` with
  `publish: 'false'` and the scope's `prefix`, `prefix-from` and `suffix`, its `next` output in
  place of the reserved `release_tag` (at-terminal's MSIX is `at-terminal_1.25.N.0_x64.msix`
  on the pull request too).
- It ends in the step a release ends in, `node _ci/suites/release/complete-external.mjs`,
  with `VERSION` that tag. On a pull request that step packages `dist/` as a release would
  (a folder as `<folder>-windows.zip`) and writes the part's fingerprint to its log: the
  files the release reads (`build.yml` among them), the tag, the repository's settings, and
  the pipeline-templates files the workflow runs (each action it uses from `_ci` and each
  script a step runs from `_ci/suites`, with what they reach).
- It keeps `dist/` as the run's artifact, named by that step's `artifact` output
  (`check-release-build`), with `forgejo/upload-artifact`.

The merge's `reserve` job, once it holds the tag, looks for the newest of the merged pull
request's `build.yml` runs in which a job that succeeded attested that fingerprint and that
still holds the files; when it finds one, the release dispatches nothing and `finalize`
publishes those files, with the log saying whose they are. Any other merge dispatches
`build.yml` as before, as does one whose lookup fails.

## An Android app

An Android app's release (`release-android`) is its one APK, built by Gradle from the app's own
build files with a toolchain every app shares (`android/toolchain.mjs`: a JDK, Gradle, and the
SDK platform and build tools, pinned and read through Artifact Keeper), with four workers and
no daemon. The build sets `APP_VERSION` (the tag without its `v`) and `APP_VERSION_CODE`
(`MAJOR * 1000000 + MINOR * 1000 + PATCH`, so each release installs over the last), which the
app's `build.gradle.kts` makes its `versionName` and `versionCode`. The build is
`assembleRelease`, on the pull request and, with no build of its pull request to publish, on the
merge; the release publishes it as `<repo>.apk`. The `android` suite runs the app's unit tests
and lint (`gradle test lint`) on the same toolchain, on a pull request only, and Gradle's test
folders (`src/test/`, `src/androidTest/`) aren't release inputs, so a merge that changes only
tests cuts no release (PIPT-36).

The app's build signs nothing: its APK is unsigned (a release build type with a
`signingConfig` fails), and the merge's `finalize` signs it (`android/sign.mjs`), the one job
that can read the key. It signs in to OpenBao with the job's own Forgejo identity as the role
`<repo>-release`, which nelsong6/openbao binds to this repository's release suite on its
default branch, reads `secret/ci/<repo>/apk-signing` (the PKCS12 keystore, its passwords, alias
and certificate's SHA-256), gives the token back, and signs with apksigner as Gradle would,
keeping the build's alignment. The repository pins the release certificate's SHA-256 in
`release/apk-certificate.sha256`; a key whose certificate isn't the pinned one fails the release
rather than ship an APK the phone won't take as an update. A new app adds its role, policy and
key in nelsong6/openbao.

A repository on the release suite with no release yet reads its whole tree as changed, so one
holding nothing its release reads (shows-phone's README, before its app) cuts no release.

## What a release downloads

What a release packs beside its build from elsewhere (shows' libmpv) is its repository's
`release/dependencies.json` (`suites/layout.mjs`): a list of `{url, sha256 or lock,
destination}`, each from Artifact Keeper or Forgejo; `extract` takes one file out of a
downloaded archive, a 7z included (Windows' tar reads it, 7-Zip on Linux), and a `*` in its
path stands for any one name there, such as an archive's one top folder named for its build.
A lock file is exactly `<tag> <sha256>`, its tag filling the url's `{tag}`. The release
downloads each once, checks its SHA-256, and fails on a mismatch.

The Rust suite's Windows tests get the same downloads: when the release builds a
`-pc-windows-msvc` target, `cargo test` on Windows runs with that target's downloads fetched and
their folders first on `Path` (`suites/rust/downloads.mjs`), so a test that loads one (shows'
player tests, which drive a real libmpv) runs in CI, and in `pull-request check`, against the
file the release ships. Linux tests get none.

A release that builds nothing (no release toolchain and no `release-external`) is its
downloads: they and its `release/assets/files/` are its one part, on Linux, signed and
published like a build's.

A source that keeps only its newest file under one name (mGBA's development build, which S3
serves only as `mGBA-build-latest-win64.7z`) can't be pinned at its address, which moves. Its
entry names that address as `latest`, with a `lock` and no `url`: the release reads the copy
the lock pins from Artifact Keeper's hosted `snapshots` repository, at
`<owner>/<repo>/<tag>/<file>`. `version`, a pattern with groups on one entry of that lock,
names the copy: the groups joined by dots, as they read everywhere in the file that entry
takes (`(\d+\.\d+)-(\d+)-[0-9a-f]{7,}` reads mGBA.exe's `0.11-9187-e6c1715` as
`0.11.9187`), and the release checks its file still reads so; without one, the copy is named by
the start of its SHA-256. With `version-from-manifest`, a release that builds nothing numbers
on that version, `v0.11.9187.N`.

A pin moves through the dependency take-up, `Suite release dependencies`, run from the
Actions tab, and on a push that changes `release/dependencies.json`, which pins a `latest` entry
it adds (`release/snapshots.mjs`): it downloads each `latest` file, and when it differs
from the pin, copies it to its snapshot address (never replacing a copy already there) and
proposes the lock that pins it as a take-up PR, whose merge releases it. Its job publishes with
its own token, so the repository needs its line in nelsong6/artifact-keeper's
`k8s/publishers.txt`: `snapshots <owner>/<repo> <Forgejo id>`.

## An app's manifest on a pull request

A pull request that changes an app's `at-app.toml`, or its `at-app.json` until every app has moved
to TOML (AU-11), in a repository with the `app` topic, runs
`check-manifest` (`release/manifest.mjs`, PIPT-72): at-update's own read of the manifest, the
decode and validation an install runs, so the suite keeps no copy of its rules. A manifest
at-update refuses fails the pull request with its error, which is the error each PC's install
would give, and never ships. The read is the at-app crate, which at-update parses every
manifest with (a `.json` file as `at-app.json`, any other as `at-app.toml`), built as
`release/manifest-check` (a few small crates, at the runner's job count) once per source
and kept: in CI on the runner, for `pull-request check` on the home PC. It names at-app by git
tag, which stays, where a release's files are pruned after ten releases and left the at-update
release the check once downloaded gone (ORD-44). The tag moves when at-update's at-app does:
until it does, a manifest using a field the PCs' at-update has just learned fails here.
pipeline-templates' own `manifest-check-linux` runs it on the four manifests at-update refused
after their releases published, which must fail with its error, and their fixes. A root holding
two of `package.toml`, `at-app.toml` and `at-app.json` fails: the package manager reads the first
alone (`package.toml` is the name it takes as package-tool, at-update's new name, SES-633).

## A landing's apps, delivered together (MQ-11)

A library change that lands releases every app that uses it (merge-queue writes each one's bump,
MQ-8), and each PC installs them in one at-update pass rather than one per app. A release run
ends at its complete draft, its `publish` and `deliver` jobs skipped, when `finalize`'s `batch`
is `true` (`release/batch.mjs`), which takes all of:

- the run is a push of a commit whose message carries the trailer `Anvil-Prebuilt:`, a bump
  anvil pushed from a landing's plan (a callback or a dispatch never batches);
- the commit's newest `merge-queue / delivery` status is merge-queue's own and pending, which
  anvil posts on each app commit it pushes;
- the release is an app's (`app`), with no joined image, no external part (its `build.yml`
  completes it in a callback run of its own), no `.forgejo/workflows/released.yml`, no npm package
  and no OpenTofu provider, so publishing it is only making the draft public, pruning and syncing
  its push mirrors.

Any other run, or one whose decision fails, publishes and delivers as before. While the
commit's `merge-queue / delivery` status is pending, a rerun of its release ends as a draft again,
by design: the batch delivers it. merge-queue sets that status to success or failure when the
batch's `deliver.yml` run ends, so any run after that publishes and delivers itself as today.

Once every app's run has ended, anvil dispatches pipeline-templates' own
`.forgejo/workflows/deliver.yml` on main with `batch`,
`{"version":1,"landing","releases":[{"repo","tag"}]}` (`release/deliver.mjs batch`). Its job,
on the `cluster` runner as the suite's `deliver` job, publishes each draft that is complete (every
part's receipt in and finalized, as `finalize` decides it), prunes the repository's older
releases' files and syncs its push mirrors, with a write token from pipeline-templates' own
integration. Each release goes apart: one that fails, or a draft still awaiting a part (which the
run that completes it publishes and delivers), leaves the others to go on. Then it asks each PC
once for every release that published,
`release <owner/repo> <tag> release <owner/repo> <tag> ... since <time>`, which at-update installs
in one pass. A PC whose at-update is older answers with the one-release grammar, and is asked for
each release in turn with the same `since`. The log ends with each release's outcome, and the run
fails if any release or PC did. A `prune` job after it prunes each repository again, as the
suite's `deliver-prune` does.

## What a push run delivered (SO-4)

A run of a suite on a push (or dispatch) of the default branch says what it delivered: the job
that did the work, or the job that decided there was none, sets its job output `delivered`
(`suites/delivered.mjs`), and strip-owner decides a merge's delivery from that and each job's
result, never from which jobs ran or were skipped (SO-4, PIPT-94). The values:

- `applied`: a tofu apply ran to completion for this commit, with changes or none.
- `published <tag>`: this run published something at `<tag>`: a release made public, an image
  pushed, a site deployed.
- `drafted <tag>`: this run made release `<tag>` as a draft that another run publishes: a
  landing's batch (`deliver.yml`), or an external part's callback run.
- `none`: this run decided it has nothing to deliver for this commit, said by the job that
  decided it: the suite's `scope`, or the release's `reserve` on a rerun.

Every push run of these suites that succeeds reports exactly one of them, so a run that reports
none at all is a workflow that never delivers (a check, `release/dependencies.yml`), never a
skipped delivery. The deciding step's condition is the negation of the delivering jobs'
conditions, and `suites/tests/delivered.test.mjs` evaluates both over every combination of the
scope's outputs. A pull request's run reports nothing.

It is the job's last step, run only once every step before it succeeded, and a job that fails
reports no outputs at all: the runner (forgejo-runner v13.2.1, `internal/pkg/report`) sends a
job's outputs only when its result is success. A successful job whose `delivered` step was
skipped (a scope that hands the run on, a `finalize` that leaves publishing to `publish`)
reports it empty: that job decided or delivered nothing.

| Suite | How the push run ends | Job that sets `delivered` | Value |
|---|---|---|---|
| `tofu` | The apply ran, changing something or nothing | `apply` | `applied` |
| `tofu` | The push changed nothing the plan reads, so `apply` is skipped | `scope` | `none` |
| `docs` | The source release is published | `release` | `published <tag>` |
| `docs` | Nothing the release reads changed, or the repository has no `release-source` | `scope` | `none` |
| `cluster-service` | The image is pushed (built, or its PR's build), its release published and its pin PR proposed | `publish` | `published <tag>` |
| `cluster-service`, `web-app` | A rerun on the published release's own commit takes its image and proposes the pin again | `publish` | `published <tag>`, the same tag |
| `cluster-service` | Nothing the image reads changed, or the service has no `cluster-image` (it pins upstream's) | `scope` | `none` |
| `cluster-service`, `web-app` | The image joins a release (`joined-image`): the release suite's run delivers it | `scope` | `none` |
| `web-app` | The image is pushed, its release published and its pin PR proposed | `publish` | `published <tag>` |
| `web-app` | The static site is deployed and its release published | `publish-static` | `published <tag>` |
| `web-app` | Nothing the image or site reads changed, or the app has neither | `scope` | `none` |
| `release` | Nothing the release reads changed since the latest release | `scope` | `none` |
| `release` | A module (`release-module`) is published with its source, and a joined cluster image with it | `module` | `published <tag>` |
| `release` | The release is built (or its PR's, prebuild's or external part's files taken), finalized and published | `publish` | `published <tag>` |
| `release` | Beside it, a joined image's pin is proposed, the app is installed on the PCs, old releases pruned | `deploy-image`, `deliver`, `deliver-prune` set nothing; their failure is the run's | |
| `release` | A landing's bump ends at its complete draft (`batch`, [above](#a-landings-apps-delivered-together-mq-11)): `publish` and `deliver` are skipped | `finalize` | `drafted <tag>` |
| `release` | An external part is dispatched and the draft awaits its callback | `finalize` | `drafted <tag>` |
| `release` | The callback run (a dispatch with `release-tag`; its `scope` decides nothing) completes the last part and publishes | `publish` | `published <tag>` |
| `release` | The callback run completes a part with others still missing | `finalize` | `drafted <tag>` |
| `release` | The callback reports a failed part: `finalize` fails | none | the failure |
| `release` | A rerun finds the tag already published, with builds of its own: `build`, `finalize` and `publish` are skipped | `reserve` | `none` |
| `release` | A rerun finds the tag already published, with no builds of its own: `finalize` and `publish` run again | `publish` | `published <tag>` |
| `release` (`dependencies.yml`) | A push changing `release/dependencies.json` proposes a take-up PR; the workflow never delivers | none | nothing reported |

pipeline-templates' own `deliver.yml`, which publishes a landing's drafts, runs in this
repository for several repositories' tags and is no push suite: it sets no `delivered`.

## npm packages on Forgejo

A repository whose root `package.json` names a package in its owner's scope
(`@romaine-life/<name>`, not `private`) publishes it to Forgejo's npm registry with each
release, at the release's version: the files its `files` lists, from the release's commit,
with the release's assets in `dist/` and that commit as the manifest's `gitHead` (`suites/packages.mjs`). Then each live repository on the suites whose
`package.json` uses it gets a take-up PR (`web-app/dependencies.yml`, or
`release/dependencies.yml` for one without the web-app suite), which takes the newest version
of every package it gets from Forgejo, pinned exactly.

A repository that uses one names the registry and the sign-in in an `.npmrc` beside its
`package.json`:

```ini
@romaine-life:registry=https://forgejo.romaine.life/api/packages/romaine-life/npm/
//forgejo.romaine.life/api/packages/romaine-life/npm/:_authToken=${FORGEJO_PACKAGES_TOKEN}
```

The variable is written without npm 11's `?` default: npm 10, which Node 20's and 22's
images carry, sends `${FORGEJO_PACKAGES_TOKEN?}` literally as the token. Unset, it leaves every
other npm command working.

Nothing stores a credential for them (nelsong6/forgejo README, Package sign-in). In CI
the suite action sets `FORGEJO_PACKAGES_TOKEN` to the job's own short-lived token, so its jobs
that read or publish packages set `enable-openid-connect`; `pull-request check` sets it to the token
OpenBao signs for the PC's role `forgejo-packages`. A Docker build gets it as the secret
`FORGEJO_PACKAGES_TOKEN`:

```dockerfile
RUN --mount=type=secret,id=FORGEJO_PACKAGES_TOKEN,env=FORGEJO_PACKAGES_TOKEN npm ci
```

A release that embeds packages in a non-npm build (fzt-desktop's frontend takes
fzt-browser's files) runs `npm ci` in its root before it builds, and the package's own
scripts put the files in place.

## Pinned toolchain pieces on Artifact Keeper

A toolchain piece that one exact release of must build with, such as Ammon (romaine-life/ammon,
ORD-926), is pinned by whoever needs it, not installed as the newest release. Its repository
carries `release-artifact-keeper` and no `app`. A C one also carries `c-release-linux`, so its
release builds on Windows and Linux (`release/pinned.mjs`):

- **Archives.** Once the release is published, each OS's files go into one archive,
  `<repo>-<tag>-<os>-x86_64.zip`:
  - On Windows the archive takes the `.exe`, `.pdb` and `.dll` files. On Linux it takes the files
    without an extension; a name in capitals, such as `SHA256SUMS`, is left out.
  - Each archive holds one folder of the archive's own name.
  - The zip is the same bytes whenever it is made. Its time is fixed and its programs are mode
    0755.
- **Where they go.** The archives are stored in Artifact Keeper's hosted `snapshots` repository at
  `general/snapshots/<owner>/<repo>/<tag>/`, written once, as `release/snapshots.mjs` stores. The
  job signs in as an OpenTofu provider's does (below), so the repository needs its line in
  nelsong6/artifact-keeper's `k8s/publishers.txt` (`snapshots <owner>/<repo> <id>`).
- **The pin.** The run prints the pin naming both archives, in Ammon's `toolchain.pin` format: a
  `name`, `archive`, `url` and `sha256` for `windows` and for `linux`. Moving a user's pin to it,
  such as ix/ix's `release/ammon.pin`, is a change of that user's.
- **No carrying.** A release whose manifest alone changed doesn't reuse the last release's
  files, since a pinned program knows its own version.

## OpenTofu providers on Artifact Keeper

A repository named `terraform-provider-<type>` with the `release-tofu-provider` topic is an
OpenTofu provider, installed from the source address `artifacts.home.romaine.life/<owner>/<type>`
(`romaine-life/terraform-provider-openproject` is `artifacts.home.romaine.life/romaine-life/openproject`).
Its release toolchain builds the provider as programs named
`terraform-provider-<type>-<os>-<arch>`, `.exe` on Windows (a Go provider's `.goreleaser.yaml`
build sets `binary: terraform-provider-<type>-{{ .Os }}-{{ .Arch }}`), for `linux_amd64` and
`windows_amd64` at least. The build publishes each as the package tofu installs,
`terraform-provider-<type>_<version>_<os>_<arch>.zip` holding
`terraform-provider-<type>_v<version>`, and a release missing either platform fails. Versions are
the release's, `X.Y.Z`, so the topic takes no `version-four-part` (`release/tofu-provider.mjs`).

Once the release is published, its packages go to Artifact Keeper's hosted repository
`tofu-providers`. Nothing stores a credential: the job asks Forgejo for its own token with the
audience `https://artifacts.home.romaine.life` and trades it at Artifact Keeper for an hour's
token that may write there and nowhere else. Artifact Keeper takes it only from a repository its
`k8s/publishers.txt` lists (nelsong6/artifact-keeper), on a push or dispatch of `main`, so a new
provider repository adds its line there. A version is published once; a rerun finds its own
packages there, and a package that differs is refused.

The suites' jobs install them through `home-cache`, which adds the mirror
`https://artifacts.home.romaine.life/terraform/tofu-providers/` for
`artifacts.home.romaine.life/*/*`; home-sync writes the same mirror into each home PC's
`%APPDATA%\tofu.rc`, with every other provider installing directly as before.

Every provider a tofu-suite repository uses, ours and the registry's, is pinned once in the
shared set, `suites/tofu/providers/providers.tf`. A repository requires each provider by its
source address alone, with no version, and commits no lock:

```hcl
terraform {
  required_providers {
    openproject = { source = "artifacts.home.romaine.life/romaine-life/openproject" }
  }
}
```

The suite writes `tofu/.terraform.lock.hcl` from the set's lock, cut to the providers the
repository names, before `tofu init -lockfile=readonly` (`tofu/common.mjs`), and fails a
repository that has a lock of its own. Only CI writes the set's lock: a pull request that changes
`providers.tf` has `.forgejo/workflows/tofu-providers.yml` lock it for `linux_amd64` through both
mirrors and commit the result to the branch, which fails that run; the run its push starts checks
it (`tofu/providers.mjs`). A new provider or version is a change to `providers.tf` alone.

## The rules every suite keeps

1. A check runs on the pull request only. A merge builds, publishes and deploys; it checks
   nothing again. A check whose inputs are identical to a passing run's reuses it. A PR's
   release build stamps the tag its merge would take, and the merge that reserves that tag
   with the same inputs (every file a release reads, the pipeline-templates files the build
   runs, the settings and the parts) publishes the PR's files rather than compiling them again
   (`release/prior-build.mjs`); kept a week, they're built again after that. A bump anvil
   pushes from a landing's plan publishes its prebuild run's files the same way ([A landing's
   release builds](#a-landings-release-builds-made-before-it-lands-mq-11)). A
   `release-external` part's PR build does the same, and its merge dispatches no `build.yml`
   ([A release-external part on a pull request](#a-release-external-part-on-a-pull-request)).
   A cluster or web app's image check does the same, a release's joined image included: the
   merge pushes the PR's image, the same digest, under its tag ([An image's PR
   build](#an-images-pr-build)).
2. A check runs only when files it reads changed (`input-patterns.mjs`). The Rust, Go, .NET and
   CMake tests, and whether a merge of a release built with those (or PowerShell) cuts one,
   read what the toolchain's build reads (`build-inputs.mjs`, PIPT-109): the files its rules
   build from (`toolchainInputs`: Cargo's sources, manifests, lock and configuration; Go's
   sources, module files and `testdata/`; a project's items; CMake's lists and C sources) and
   every file or folder the repository's sources, build scripts, project files and CMake lists
   name in a string (an `include_str!`, a `go:embed`, a build script's `rerun-if-changed`, the
   fixtures a test reads); a package whose build script reruns on any change counts whole. So a
   change to anything else (Markdown, the app's manifest, scripts, workflows) builds and tests
   nothing. After the Rust tests, Cargo's records of what the run compiled (its dep-info and its
   build scripts' `rerun-if-changed` lines) must name no file of the repository these miss
   (`rust/inputs-proof.mjs`): one that does fails the job, naming it. The app's manifest is
   built into nothing: a merge that changed only it since the last release publishes that
   release's files again under the new tag, each archive signed for it, and compiles nothing
   (`release/carry.mjs`). The other toolchains' tests, and
   whether a merge cuts their release, read every file but documentation (Markdown, `docs/`,
   `LICENSE`, `COPYING`, `NOTICE`), the app's manifest, `k8s/` (an image-pin PR changes it, and
   a pin must never cut a release) and `tofu/`; a release (a static app's deploy included) also ignores the
   tests (`*_test.go`, `testdata/`, `tests/`, `test/`, `Tests/`, `benches/`, `*.test.*`,
   `*.spec.*`, Gradle's `src/test/` and `src/androidTest/`), `.gitignore` and `.forgejo/workflows/`, which can't change what it ships (a
   workflow an external release part builds with counts).
   A source whose change only edited its comments is no change to any check but those whose
   tools read comments: the formatters, typos, the default suite's three checks, docs and the
   PowerShell parse check (`readsComments`). So a pull request or merge that changes only
   comments and documentation builds, tests and releases nothing (`comments.mjs`, SES-359).
   Each version of the file is read by its language's lexer, keeping strings exactly and
   dropping comments; the two must give the same code. JavaScript and TypeScript, JSX included,
   are read by TypeScript's own parser (6.0, the last whose parser is a stable JavaScript API),
   whose syntax tree is their code. A comment a tool reads is code: Go's
   directives, TypeScript's, ESLint's and bundlers' comments, `@deprecated`, JSDoc types in JavaScript, Python's
   type and noqa comments, PowerShell's `#requires`, a Dockerfile's parser directives, a C
   fall-through comment. Rust and C# doc comments count by their presence (a lint can require
   one), and their words when they hold a code fence (a doc test). Go, Rust, JavaScript and
   TypeScript, C#, C and C++, CSS, Python, shell, PowerShell, CMake, TOML, Lua, YAML and
   Dockerfiles are read; any other file, and any file read with doubt (a lexing surprise, a syntax error,
   cgo, a Go example's expected output, uv's inline script metadata, non-UTF-8, a PowerShell
   file with non-ASCII letters and no byte-order mark, or a signed script), counts as changed.
   An app's manifest, the root's `at-app.toml` (or `at-app.json`, its form before), cuts a release whatever the release reads (a
   PowerShell release reads only `commands/`, an image only its Dockerfile's inputs): at-update
   reads the manifest at the release's tag.
   A web app's npm package in a folder of its own is tested when that folder changed, or the
   root's `.nvmrc` or `.node-version`, or what the package references outside it: a relative
   module its sources import (`import`, `export ... from`, `import()`, `require()`, `new
   URL(..., import.meta.url)`), a path they join onto their own folder (`__dirname`,
   `import.meta.dirname`, or a name given `dirname(fileURLToPath(import.meta.url))`), a `../`
   path in a script `npm run lint` or `npm test` runs, a `file:` dependency or its tsconfig's
   `extends` (`dependencies.mjs`); crenellation's frontend reads `romlab/names.curated.json`,
   and its backend's tests build the frontend.
   The other checks, the PR's release packaging among them, read their tool's files. Go
   embeds, Rust includes, Dockerfile `COPY` sources and linked docs count wherever they
   are. No repository adds patterns of its own.
3. Builds keep their caches on the runners (Go, Cargo per repository and toolchain,
   tools, OpenTofu providers).
4. No job holds a runner while it waits on something else; test services start on the
   job's own Docker network and are ready on Docker's health events. The one exception
   is a delivery to the home PCs (the release suite's `deliver` job for a repository with the
   `app` topic, `deliver.yml`'s for a landing's batch, MQ-11, and `home-sync.yml`'s runs after a
   configuration merge, AHT-183), whose job is to wait for each PC's result: its step says so
   on a line of its own, `// waits: <why>`,
   which the rules check accepts in place of the loop it would otherwise refuse.
5. A new push cancels the out-of-date PR run; a run on the default branch is never
   cancelled. Instead a release only moves forward (kb release-forward-only-nothing-twice,
   ORD-1105): a push run whose commit is older than the newest release, or that the default
   branch has moved past once the branch's head has a run of its own, builds nothing
   (`release.mjs` releaseScope); release-version tags no commit older than the newest tag's,
   and a pin never moves back (`cluster-service/pin.mjs`). A push to any other branch makes no
   run of the release, cluster-service, web-app, docs or tofu suites, whose jobs run on the
   default branch alone.
6. `default` runs three checks. `check-fetches`; the rules check over a repository's own
   remaining workflows: these rules, and actionlint, so a workflow Forgejo would refuse (a
   context used where it isn't available, an unknown key) fails on the pull request rather
   than when Forgejo first runs it; and `check-logs` (`default/logs.mjs`, AHT-204), which
   fails code that writes a log another way than the estate's one line, logline
   (log-ship's `docs/app-logs.md`): Go's `log`, `log/slog`, logrus, zap or zerolog; Rust's
   tracing-subscriber, env_logger and the like, or a `log` backend of its own; `console.*`,
   morgan, winston or pino in what a Node image runs (its Dockerfile's `node` entry and
   everything that reaches); `Console.Error` in a C# library; `Start-Transcript`; and any
   language appending to a `.log` file (or a variable named for one) by hand, unless the
   file writes through logline. Tests aren't scanned. What it doesn't hold is listed in
   `default/log-exemptions.json`, the one list, each entry with its reason; an entry
   without paths exempts its repository whole, and homesvc then doesn't check its images'
   lines either.
7. A Go repository (a root `go.mod`) builds its Go only through the suites: it takes the `go`
   suite, none of its own workflows runs `go build` or `go install` of its own packages, and on
   the release suite each program (under `cmd/`, or a root `package main`) ships through
   `release-go`, so every one carries its version. A repository that builds its Go with its own
   workflows is listed, with its reason, in `default/go-exemptions.json`.
8. Every release goes through the release suite, whatever the repository's language (PIPT-54):
   none of a repository's own workflows reserves a version (`release-version` publishing; with
   `publish: 'false'` it only names the version a build would take), uses a release action,
   runs a release tool's create, edit, upload or delete, or writes to a release through the
   API, in a step or a script it runs. A part the release suite can't build is the
   repository's `build.yml` under `release-external`, which the suite dispatches and completes.

## Suites

`default`, `go`, `rust`, `c`, `cmake`, `dotnet`, `python`, `android`, `release`, `cluster-service`,
`web-app`, `tofu`, `docs`, `powershell`. Each `suites/<suite>/ci.yml` has a `scope` job that
decides from the PR's diff which checks run, and runs the scripts beside it. The Rust test jobs
have uv on PATH, for tests that compare a port with the Python it replaces.

`cmake` configures a repository's `ci` preset with Ninja and sccache. One with a
`vcpkg.json` gets its dependencies from Visual Studio's vcpkg in manifest mode (the preset
names `$env{VCPKG_ROOT}`'s toolchain file): built packages are kept on the runner, every
download goes through Artifact Keeper (`cmake/vcpkg-fetch.mjs`), and the registry and any
private port come from Forgejo.

### A C component (ORD-132)

`c` is what a C component's pull request runs before it lands (ORD-129; kb c-world-verification).
Before the C world is born there is no world build: each component's own tests are its bar (kb
c-world-birth-playbook). Its topic is `ci-c`, with no platform topics: a C component is tested on
Windows and Linux alike, always (kb c-world-platforms). Each platform's `check-test-<platform>`
job runs `c/test.mjs`. With a `service-` topic, the Linux tests run in `check-services` in
`check-test-linux`'s place, as the go and rust suites' do: the services start on the job's own
network and the tests get their addresses (`services.mjs`). Its Ammon home is its own
(`ammon-services`): Ammon keys a test run by its inputs, not the environment, so a pass cached
without the services never stands in for a run with them. tuimail's live tests are the first
(ORD-550):

- **Ammon and the pinned toolchain** (`c/ammon.mjs`). Ammon, the C build engine
  (romaine-life/ammon, ORD-130), is the released one ix/ix's `release/ammon.pin` names (ORD-926;
  Ammon's README, "Which Ammon"):
  - **The pin.** It is read from ix/ix's `main`, as the outside list is (`c/list.mjs`): the pin
    its pull requests and anvil's batches move, so a component's check builds with the Ammon
    the world builds with (ORD-1126).
    A checkout that holds its own `release/ammon.pin`, the world's root, uses that one, as
    Ammon's own guard requires. The suite carries no Ammon version of its own and never builds
    Ammon from source: a new Ammon is a new pin in ix/ix.
  - **Fetching it.** The pin names a zip for each OS in Artifact Keeper and its SHA-256 (the
    `release-artifact-keeper` release, [Pinned toolchain pieces](#pinned-toolchain-pieces-on-artifact-keeper)).
    The job fetches this OS's zip once per runner, checks it and keeps it under its release name.
  - **Fingerprints.** The pin is in the C checks' fingerprints and a C release's, so a pass is
    never reused once it moves.
  - **The toolchain** is the one that Ammon pins in its `toolchain.pin` and prints for
    `ammon toolchain --pin`: llvm-mingw on Windows, LLVM on Linux (kb c-world-compiler-clang,
    c-world-windows-abi-mingw). The suite fetches it through Artifact Keeper once per runner and
    checks its SHA-256.
  - **The cache.** Ammon's step cache (`AMMON_HOME`) stays warm between jobs, with no size cap
    (`AMMON_CACHE_CAP=none`, `runnerCacheCap`; kb warm-build-caches-not-size-limited). A 20G cap
    was smaller than one world pass, so every batch rebuilt nearly everything (ORD-1072). What
    bounds the disk is removing only what no build uses again: once an hour, after a build, the
    home is pruned of entries no build used in the last day of activity (`ammon cache prune
    --older-than`, `tendHome`), where an idle spell of more than an hour doesn't count, so a quiet
    weekend never empties it. Each home keeps that clock in `ci-prune.json`.
  - **The house store** (ORD-1075; romaine-life/ammon's README, The house store). Every build
    reads upstairspc's `ammon cache serve` after its own home, at the address its machine names:
    `/etc/ammon/store` on the cluster runner, `%ProgramData%\ammon\store` on a home PC. Only the
    checks (`ci.yml`) and a world's batch (`world.yml`) write to it. Before each build (not a
    pull), the job signs in to OpenBao with its own Forgejo identity: a pull request's job as
    `ammon-store-pr` (ix/* only), any other as `ammon-store`. It reads the hour's token
    `identity/oidc/token/ammon-store` into a file and gives Ammon `--store-token` (`storeWriter`).
    The token is renewed in that file every half hour while Ammon runs, and Ammon reads the file
    before each entry it writes. A job OpenBao refuses, or an Ammon older than `storeTokenRelease`,
    builds as before: it reads the store and writes nothing.
  - **A cold build is refused** by Ammon's cold guard (ORD-1082, kb run-build), which no input
    or variable turns off. A miss passes only when its inputs changed, Ammon or the toolchain
    moved, or its name was never built anywhere, and the job's log says the counts on each Ammon
    run's line. A refused run built nothing of the round it stopped. The job fails with each refused
    step and its reason, and a `Cold cache` error annotation. A `First-fill: <reason>` line in the
    pull request's body (a component's check), the body of a root pull request that a batch
    commit names, or the batch's `first_fill` dispatch input is logged beside the outcome and
    changes nothing (`firstFillReasons`, `guardLines`).
  - **A release** is built only by the pinned Ammon. Ammon's report names the Ammon that ran, and
    a C release whose report names another, or `development` (built from source), is refused
    (`c/build.mjs`).
- **The build and the tests**, `ammon . --name <repository>`:
  - The program is built with `-std=c23 -Wall -Wextra -Werror -Wswitch-enum -pedantic-errors`.
  - Each `test/*.c` runs under AddressSanitizer and UndefinedBehaviorSanitizer, which stops at
    its first finding.
  - On Linux, LeakSanitizer is on as well. Windows has no LeakSanitizer.
  - Leaks fail a test on both platforms through the world's allocator interface. Test builds
    define `AMMON_TEST`; the allocator then lists what is still live at exit and the test exits
    non-zero.
  - A run that builds nothing, or runs no test, fails.
- **clang-tidy** on every source file in Ammon's `out/compile_commands.json`, with the suite's
  checks (`c/.clang-tidy`, every warning an error). A repository carries no `.clang-tidy`
  of its own.
- **The house checks** (kb c-world-zones-and-rules, c-checks-are-part-of-ammons-build) are
  Ammon's own build steps: the build above checks every world component with a `prefix` file.
  The suite runs no checker of its own (c-checker retired, ORD-1143).
- **On Linux**, the tests again under ThreadSanitizer (`--sanitize thread`).
- **A change's pull requests build together** (`c/change.mjs`, ORD-1064; kb pr-sets-every-layer).
  A world member's pull request is one of an anvil change's, and the change is its set. The scope
  job asks anvil which change holds the pull request (`GET /changes?pr=`, with the job's read
  token). Each of that change's other component pull requests is a companion at its head, beside
  any the pull request's Forgejo dependencies name. A use that is a companion is cloned at that
  head and built in place of its artifact on the world's list (`c/uses.mjs`, Ammon's `--with`),
  and its head is in the test's fingerprint. anvil records a change only once every one of its
  pull requests is open, so for a pull request anvil opened the job asks again for up to two
  minutes, then fails. A pull request anvil didn't open fails at once unless a change holds it,
  naming anvil's route (`pull-request create --change`): a world change lands only through anvil,
  so a pull request opened by hand would be built and tested for nothing (ORD-1105).
- **Each check job stops after an hour** (`timeout-minutes: 60`, twice the longest passing one),
  so a check that runs on without finishing doesn't hold its runner for hours (ORD-1105).

The job ends with where its time went: each phase, each Ammon run with its steps by kind
(ran, cached, failed), its slowest steps and its tests, and the machine. The same numbers are
printed as a `C_COST_V1 <json>` line and written to the step's `cost` output (ORD-125's bar,
as `rust/measure.mjs` does for a world batch).

#### Ammon's pull request: the world gate (ORD-1154)

No change to Ammon's rules lands unless the whole world passes it (ORD-1143, Q-15 B). On
romaine-life/ammon's pull requests alone (`c/list.mjs` `gatesWorld`), `world-gate-linux` and
`world-gate-windows` run `c/gate.mjs` on each platform its tests run on, whenever its tests'
inputs changed; a recorded pass of the tests doesn't skip them, since it never said the world
passes the change's rules:

1. The pinned Ammon builds the pull request's Ammon, its program alone
   (`ammon . --name romaine-life/ammon --no-tests`, `out/debug/bin`), and that Ammon's toolchain
   pin is installed in the machine's home.
2. ix/ix at main is checked out with the read token, and the pinned Ammon pulls every component
   its `release/components` lists with it (a job's own token gets 401 from the package registry).
3. The pull request's Ammon builds the world as Ammon's README says a rules change is tried:
   `ammon . --name ix --components <folder> --outside release/outside.pin --check-all`. A file
   that doesn't parse, or a finding, fails the job.

It reads the house store and never writes it: no run gets `--store-token`, since the Ammon under
change made the steps. The job's `C_COST_V1` report carries a `world gate` line: the check steps
that ran and anything else that ran. A rules-only change should rerun checks alone (a check's key
holds the rules' version and nothing else of Ammon), so anything beyond is a finding on ORD-1143.

### A C world's batch and release (ORD-136)

`c/world.yml` is a C world's batch: the C counterpart of `default/group.yml`'s world part and
`release/world-release.mjs`. anvil (ORD-135) makes the root's batch commit, moves its lines in
`release/components` (one per component: `<owner/repo> <version> sha256:<build-layer digest>`),
pushes it to `anvil/world` and dispatches the workflow there with two inputs:

- `batch`: the batch's number.
- `list`: the batch as JSON, `{"version":1,"root","commit","parent","tag","moved":[...]}`, each
  move `{"repo","from","to"}`, where `from` and `to` are `{"version","digest"}` and a new
  component's `from` is null.

The run passing lands the batch as one event; anything else evicts it whole. `c/world.mjs` runs
each job:

- **plan** checks the input against the commit (this root, this commit, every move on the
  commit's list). It then attests the release it builds in a `CI_WORLD_RELEASE_V1` line, as the
  Rust world's plan does, when the root releases with `release-c`.
- **test-linux** and **test-windows**:
  - Ammon pulls each listed digest into a warm folder kept on the runner, writing only the
    files whose content changed. The folder is the job's alone while it builds (`takeWorldFolder`:
    a slot taken by one rename, given back at the job's end, removed if its pull failed): the
    world's release job and an ix/ix pull request's check-build once pulled different lists into
    one folder at once and built against the wrong header (ORD-1072).
  - It builds every component, and runs the tests of those whose compiled inputs changed under
    ASan and UBSan, plus LeakSanitizer on Linux, then TSan on Linux.
  - The tests run with every tool a listed member's `test-tool-` topics select, set up for the
    job's platform as a member's own pull request sets up its own (ORD-1066). Ammon's home is
    named by those tools, so a pass cached without one never stands in for a run with it.
  - A test whose program didn't change is a hit in Ammon's step cache. A program's key covers
    its component's unit and every unit it includes, so exactly the moved components and their
    users are tested.
  - The job's cost line adds what moved, what that reaches, what was tested, and any test
    beyond it, which is named as a defect.
- **release** (Windows) builds the root's release once: `release/build.mjs` with the `c`
  toolchain (`c/build.mjs`).
  - It is stamped with the batch's tag. VERSION, BUILD_TIME and SOURCE_SHA go in through
    Ammon's `--stamp`, one generated unit, so only that unit and the link rebuild.
  - It carries the PDB, the pinned files and the role record (`record.json`: each component's
    key from Ammon's step hashes, and the program's link inputs).
  - The pinned files are the `ship` lines of the world's outside list (`release/outside.pin`;
    kb c-world-outside-code, world-ships-pinned-files): the ConPTY pair, ONNX Runtime's DLL and
    the beat model. Ammon puts each beside the program. `c/shipped.mjs` then checks that every
    file the list ships on Windows is in dist with the bytes its pin gives (the archive's member,
    fetched and checked by its sha256). A file that is missing or different fails the release.
  - Its files are kept as `prebuilt-<owner>.<repo>-c`.
  - When the program's link inputs are the root's last release's, nothing compiled changed:
    the files are `world-unchanged.json` alone, kept as `world-unchanged`, and anvil lands the
    batch untagged with no release.

The root's release, which the landed commit's push starts, finds that run as it finds a Rust
world's (`findWorldRelease`, through the commit's `Anvil-World` trailer and the plan's
attestation). It publishes those files with no new build, signs them with the release's own
signing (`release/sign-linux.mjs`), and delivers through at-update as every app release does.

Every job ends with its `C_COST_V1` line.

### The C world's nightly (ORD-133)

`.forgejo/workflows/c-nightly.yml` runs `c/nightly.mjs` each night at 03:00 Pacific, on Linux and
on Windows. It covers every repository carrying `ci-c`, at its main (kb c-world-verification,
c-world-build). A dispatch can name repositories, `owner/name` or `owner/name@branch`, and set
the fuzzing budget. Ammon, its toolchain and Ammon's step cache are the C suite's, kept on the
runner. For each component it runs:

- **The everyday build and the sped-up build.** The everyday build is one unity per component
  at -O2 (`--profile release`). The sped-up build is the same with ThinLTO (`--lto thin`). Both
  build the full tests and run them. The run compares build time and each test's time. A test
  that passes in the everyday build and fails in the sped-up one is a finding: likely undefined
  behaviour that heavier optimisation exposed. A test that was a cache hit keeps the time it
  took when it last ran.
- **The sped-up build's tests under ASan and UBSan**, with LeakSanitizer as well on Linux.
- **libFuzzer, on Linux.** Each `fuzz/<target>.c` is built by `ammon --fuzz`. `fuzz/<target>/`
  holds that target's seeds. Each target's corpus is kept on the runner (`c/fuzz/<repository>/<target>`)
  and grows every night, then `-merge` minimises it. A crash's input is kept beside the corpus.
- **clang's static analyzer across translation units.** It uses an external definition map of
  every file in Ammon's `out/compile_commands.json`, with each file parsed on demand. Where the
  toolchain has no `clang-extdef-mapping`, it analyses one file at a time.
- **GCC 15 with `-fanalyzer`**, the second opinion that ships nothing (kb c-world-compiler-clang).
  It is xPack's build on Linux and WinLibs' UCRT build on Windows, pinned in `tools.mjs`. A
  file GCC can't compile is a failure: a construct only clang accepts. GCC's warnings are
  findings. It is GCC 15 because Ammon's code uses `#embed`; GCC 13 lacks `<stdckdint.h>`.
  The two analyzers rerun only when the commit, Ammon, the toolchain, GCC or the script
  changed. Otherwise the last night's results stand (kb ci-suite-rules: no scheduled re-runs of
  unchanged code; `default/rules.mjs` allows this one schedule, by name).

Until the pinned Ammon takes `--lto` and `--fuzz`, the summary says what it skipped. The
`report` job posts one summary a night on OpenProject's ORD-137. It files each new finding
(sanitizer and fuzz reports, sped-up divergences, analyzer warnings) as its own work package
under ORD-137, with its reproducer and report, to be written up with its cause and fix. A
finding is known by a signature that leaves out line numbers. The job signs in through
OpenBao's `c-nightly` role (nelsong6/openbao, BAO-17). Until that role and its client exist,
the summary stays in the run's log. The run fails when a step failed or a finding is new.

## What a change needs, decided in one pass

`suites/decide.mjs` decides, for a checkout with a change's head checked out, its base and the
repository's topics, what every suite the topics name (and `default`) would decide on the
pull request: each suite's scope job outputs, the check jobs its run starts (`jobs`, from each
`check-*` job's condition, `plan-jobs.mjs`), and each check it runs with its fingerprint, the
key a pass of it is recorded under, the job and commit status that produce it, whether the
change touched its inputs, and whether a recorded pass of the same inputs is reused. It reads no
network and needs no token: the topics, the recorded passes (`--passes`) and the repository's
tags (`--tags`) are given, not read from Forgejo. A changed check whose fingerprint has a pass is
`reused`, and its output reads as passed (`false`), so its job isn't started. With the tags, a
suite whose scope stamps the tag its merge would take gets it as `check-version`, numbered as
`actions/release-version` numbers it (`nextTag`), and `attest` names the fingerprints that
suite's scope job would attest for its release build and images; without them both are empty.

```sh
node suites/decide.mjs --dir <checkout> --base <sha> --head <sha> --repo <owner/name> --topics ci-go,go-test-windows \
  [--passes <file>] [--tags <file>] [--pr <number>]
```

`--passes` holds `{"<fingerprint>":{"sha","url","covered":[...]}}`, `--tags` `[{"name","sha"}]`.

```json
{"version":2,"suitesSHA":"<sha>","pr":12,
  "attest":{"release":{"version":"v0.3.11","fingerprint":"<sha256>"},"cluster-image":null,
    "web-image":{"version":"v0.3.11","fingerprint":"<sha256>","fingerprints":["<sha256>"]}},
  "suites":{"go":{"workflow":"go/ci.yml","outputs":{"format":"true","test-windows":"true","suite-sha":"...",...},
  "jobs":{"check-format":true,"check-test-linux":false,"check-test-windows":true,"check-services":false},
  "checks":{"go.test/windows-latest":{"check":"go.test","variant":"windows-latest","key":"go.test/windows-latest",
  "fingerprint":"<sha256>","cacheKey":"ci-pass-v1-go-test-windows-latest-<sha256>",
  "producer":{"workflow":"go/ci.yml","job":"check-test-windows","context":"Suite go / check-test-windows (pull_request)"},
  "changed":true,"reused":false}}}}}
```

### Runs anvil starts (MQ-12)

anvil is to start a suite's pull_request run itself, through our Forgejo's suite-runs route
(nelsong6/forgejo patch 0015), with only the check jobs decide names and its decision as
`github.event.plan`: `{"suites_sha", "outputs"}`. Until every repository's runs start that
way, each suite's PR check jobs read either run: a term of a job's condition is
`(github.event.plan.outputs.X == 'v' || needs.scope.outputs.X == 'v')`, a value
`github.event.plan.outputs.X || needs.scope.outputs.X`, and the suites are checked out at
`github.event.plan.suites_sha || needs.scope.outputs.suite-sha`. A comparison with an empty value
reads `(github.event.plan.outputs.X || needs.scope.outputs.X) == ''`: Actions reads a missing
plan, or a skipped scope's output, as null, which equals `''`, so either side alone would hold in
the other run. Each check job carries `!cancelled()`, so it is decided by its condition after a
scope job the started run skips, and `(github.event.plan || needs.scope.result == 'success')` in
place of the implicit `success()` that drops, so a native run whose scope failed after setting
its outputs starts nothing (`scope` and `reused-checks` carry `!github.event.plan`). A
native run reads each job as before. A started run has no scope log, so merge-queue attests its
builds as a commit status on its head, `anvil / release build` or `anvil / image build`, success,
described `CI_BUILD_V1 {"fingerprint","version","run"}` (`CI_IMAGE_V1`, with every image's in
`fingerprints`), which a merge takes only from merge-queue (`release/prior-build.mjs`).

### What a merge would release (MQ-11)

`suites/release/predict.mjs` answers, for a checkout at a commit and the repository's tags,
what a merge there would release, with no network and no token: whether the release suite's
scope would release (`release.mjs`'s `releaseScope`: what the release reads changed since its
latest release), the tag its reserve would take (`nextTag`), whether it is a module, an app or
joins an image, and its release plan's parts and external parts (`plan.mjs`). Tags alone don't
name Forgejo's latest release, so `--latest` does; without it the series' newest numbered tag
stands in, the same unless a release reserved a tag and failed before publishing.

```sh
node suites/release/predict.mjs --dir <checkout> --repo <owner/name> --topics ci-go,ci-release,release-go,app \
  --tags <file> [--latest <tag>]
```

```json
{"version":1,"repository":"o/app","commit":"<sha>","releases":true,"why":"...","base":{"tag":"v0.2.4","sha":"<sha>"},
  "tag":"v0.2.5","module":false,"app":true,"image":"","local":true,
  "parts":[{"id":"go","toolchain":"go","runner":"ubuntu-latest",...}],"external":[]}
```

Each suite's scope job decides through the same code (`inputs.mjs`, `suiteScope`), with the
passes it found, and `pull-request check` runs the checks it decides (below). The suites read
the checkout's files from disk, so a decision runs in the checkout's own directory, one at a
time in a process.

### The package

The decision and the scripts it names are released as one versioned npm package,
`@romaine-life/ci-suites`, on Forgejo's registry, which `pull-request check` and anvil
(romaine-life/merge-queue, MQ-5) each pin by version; a commit is not a version.
pipeline-templates releases it as a module (its topics `ci-release` and `release-module`, in
infra-bootstrap's list): a merge that changes what it ships takes the next tag, `vX.Y.N`, and
the release suite publishes the package the root `package.json` names at that version
([npm packages on Forgejo](#npm-packages-on-forgejo)). The package keeps this repository's
layout: `suites/` without its tests, `actions/` without theirs, and `.github/actionlint.yaml`,
which the checks read, with the release's commit as its `gitHead`, which the suites name as
their commit (`suite-sha`, and every fingerprint's). A consumer unpacks it and runs `npm ci`
in `suites/`, from the lock it carries.

## Before a push

`pull-request check` (romaine-life/pull-request) runs `suites/check.mjs` in a repository's worktree: for the
commits since the default branch, the check jobs its suites' pull-request run would start,
through the same scripts, decided by `decide.mjs`, from the version of the package it pins. It reads each suite's `ci.yml` for the jobs, their conditions
and their commands, so a suite change reaches it with no edit there. A test job runs only on
its own platform, and a few jobs run on the pull request only, each with the reason
`check.mjs` gives (`ciOnly`): image builds, release builds and packaging, OpenTofu plans,
a cluster service's smoke test, and tests that need services on the runner's Docker network.

The repository's own workflows (`.forgejo/workflows`, else `.github/workflows`) count too
(`own-workflows.mjs`, AHT-168): every job a pull request would start there runs through its
own steps and shells, after the jobs it needs, whose outputs decide its condition, or is
named with why the pull request runs it instead. Secrets and variables, a matrix,
containers, system package installs, reusable workflows, actions that aren't a composite
action pull-request check holds, and setting up the runner's machine leave a job to the pull request;
pipeline-templates' toolchain setup actions and `actions/setup-*` are skipped, the PC's own
tools standing in as they do for the suites' checks. A job for the other system runs too,
but its failing is reported as the pull request's to decide, and one whose twin for this
system runs the same steps (`suite-tests-linux` and `suite-tests-windows`) is that twin's
run.
