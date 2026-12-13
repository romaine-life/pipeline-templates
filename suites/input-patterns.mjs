// A toolchain's tests read the files its build reads (toolchainInputs, and what the
// repository's files name, build-inputs.mjs, PIPT-109). A broad check (the tests of a toolchain
// with no such rules, whether a merge cuts a release of one) reads the whole repository except
// `ignored`: documentation, the cluster manifests an image-pin PR changes (a pin must never
// cut a release, or releases loop) and infrastructure. The other checks read only the files
// their tool reads.
export const ignored = ['**/*.md', 'docs/**', 'LICENSE', 'LICENSE.*', 'LICENSE-*', 'COPYING', 'COPYING.*', 'NOTICE', 'NOTICE.*', 'k8s/**', 'tofu/**'];
// An app's manifest, at the repository's root: the package manager reads it at the release's
// tag, and no build reads it, so a change to it alone builds and tests nothing: the release
// publishes the previous release's files again beside it (release.mjs releaseScope, PIPT-109).
// An image's checks still read it (fingerprints.mjs, found). It is package.toml, the name it
// takes with package-tool, at-update's new name (SES-633); before, at-app.toml (AU-11), and
// at-app.json before that, which the package manager reads where a release has neither, until
// every app has moved. The first present is the one read.
export const appManifests = ['package.toml', 'at-app.toml', 'at-app.json'];
const everything = ['**'];
// The files each toolchain's own rules make part of its build and tests, wherever they are:
// Cargo's sources, manifests, lock and configuration, and clippy's, which the test job runs;
// Go's sources, module files, vendored modules, test data and .syso objects, and the
// .goreleaser.yaml its tests check (go/test.mjs); a .NET build's project, solution and MSBuild
// files, its locks and its analyzers' settings; CMake's lists, presets and vcpkg manifest and
// the C and C++ sources and headers. What else a build reads, the repository's files name
// (build-inputs.mjs).
export const toolchainInputs = {
  rust: ['**/*.rs', '**/Cargo.toml', '**/Cargo.lock', 'rust-toolchain', 'rust-toolchain.toml', '.cargo/**', '**/.cargo/**', '**/clippy.toml', '**/.clippy.toml'],
  go: ['**/*.go', '**/go.mod', '**/go.sum', 'go.work', 'go.work.sum', 'vendor/**', '**/testdata/**', '**/*.syso', '.goreleaser.yaml'],
  dotnet: ['**/*.csproj', '**/*.fsproj', '**/*.vbproj', '**/*.sln', '**/*.slnx', '**/*.props', '**/*.targets', 'global.json', '**/NuGet.Config', '**/NuGet.config', '**/nuget.config', '**/packages.lock.json', '**/.editorconfig', '**/*.ruleset', '**/*.runsettings'],
  cmake: ['**/CMakeLists.txt', '**/*.cmake', 'CMakePresets.json', 'CMakeUserPresets.json', 'vcpkg.json', 'vcpkg-configuration.json', '**/*.c', '**/*.cc', '**/*.cpp', '**/*.cxx', '**/*.h', '**/*.hh', '**/*.hpp', '**/*.hxx', '**/*.inl', '**/*.ipp'],
  // A C component as Ammon reads it (suites/c, romaine-life/ammon's default description): its
  // sources and headers, its tests and its generators with what they read (gen/<name>/), and
  // everything else its sources name in a string (#embed, a test's fixtures; build-inputs.mjs).
  // A C component's build also reads the components it uses (uses) and its outside code (outside.pin),
  // and its checks the names' prefix (prefix). A checkout's top (`top`, Ammon's README "A
  // checkout's top"; ORD-1155) names a folder built as a component, with its own uses.
  c: ['**/*.c', '**/*.h', 'src/**', 'include/**', 'test/**', 'gen/**', 'uses', 'outside.pin', 'prefix', 'top', '*/uses'],
  // A PowerShell release zips commands/ (powershell/build.mjs).
  powershell: ['commands/**']
};
export const inputs = {
  'default.fetches': ['.forgejo/workflows/**', '**/action.yml', '**/action.yaml', '**/Dockerfile*', '**/Containerfile*', '**/*.Dockerfile', '**/Cargo.toml', '**/Cargo.lock'],
  // The logging standard's check (default/logs.mjs) reads the sources its languages write logs from.
  'default.logs': ['**/*.go', '**/*.rs', '**/Cargo.toml', '**/*.js', '**/*.mjs', '**/*.cjs', '**/*.ts', '**/*.cs', '**/*.csproj', '**/*.ps1', '**/*.psm1', '**/*.sh', '**/*.bash', '**/Dockerfile*', '**/*.Dockerfile'],
  'default.rules': ['.forgejo/workflows/**', '.forgejo/actions/**', 'go.mod', '*.go', 'cmd/*/*.go'],
  'go.format': ['**/*.go', 'go.mod'],
  'go.test': toolchainInputs.go,
  'rust.format': ['**/*.rs', '**/Cargo.toml', 'rustfmt.toml', '.rustfmt.toml', 'rust-toolchain*'],
  'rust.typos': ['**/*.rs','**/*.md','**/*.toml','.typos.toml','rust-toolchain*'],
  'rust.machete': ['**/*.rs','**/Cargo.toml','**/Cargo.lock','rust-toolchain*','.cargo/**','**/.cargo/**'],
  'rust.audit': ['**/Cargo.lock','audit.toml','.cargo/audit.toml'],
  'cmake.test': toolchainInputs.cmake,
  'c.test': toolchainInputs.c,
  'dotnet.test': toolchainInputs.dotnet,
  'python.test': everything,
  'android.test': everything,
  'rust.test': toolchainInputs.rust,
  'cluster-service.manifests': ['k8s/**'],
  'cluster-service.image': ['Dockerfile', '.dockerignore'],
  // The smoke test reads what the cluster runs and its scripts; with an image of its own, what
  // that image's build reads too (fingerprints.mjs, found).
  'cluster-service.smoke': ['k8s/**', 'ci/smoke/**'],
  'web-app.test': everything,
  'web-app.image': ['Dockerfile', '.dockerignore'],
  'tofu.plan': ['tofu/**'],
  'docs.validate': ['**/*.md'],
  'powershell.parse': ['**/*.ps1', '**/*.psm1', '**/*.psd1'],
  'powershell.files': ['**/*.json'],
  'release.build': everything,
  // What packages a release. On a PR the release builds when these change and whenever the
  // merge would release (release.build's inputs, inputs.mjs), and its fingerprint covers both.
  'release.package': ['.goreleaser.yaml','release/assets/**','ci/build/**','ci/package/**','scripts/build*','scripts/package*','packaging/**','installer/**','**/*.manifest','**/*.appxmanifest','**/*.syso','**/*.rc','**/*.ico','**/*.wxs','**/*.wxi','**/*.nsi','**/*.iss'],
  // The app's manifest alone, read by at-update's own parser as an install reads it
  // (release/manifest.mjs, PIPT-72).
  'release.manifest': appManifests
};
export const broad = Object.keys(inputs).filter(check => inputs[check] === everything);
// The checks that build and test a toolchain by its rules (build-inputs.mjs): their own
// patterns, like a broad check's, leave out documentation and the app's manifest, which only
// what the repository's files name brings back.
export const built = {'rust.test': 'rust', 'go.test': 'go', 'dotnet.test': 'dotnet', 'cmake.test': 'cmake', 'c.test': 'c'};
// The checks whose tools read comments: a formatter lays them out, typos spells them, the
// fetches and rules checks read their `# internet:` and `// waits:` lines, the smoke test its
// scripts' `# reads:` lines, the logs check
// strips only whole-line ones, and Windows PowerShell can misread a comment's letters. A change
// that only edits a source's comments (comments.mjs) is a change to these and no other: it
// builds, tests and releases nothing (SES-359).
export const readsComments = ['default.fetches', 'default.logs', 'default.rules', 'cluster-service.smoke', 'go.format', 'rust.format', 'rust.typos', 'docs.validate', 'powershell.parse'];
// The web app's tests are a check per npm package (layout.mjs): one at the root reads the whole
// repository, one in a folder of its own reads that folder, the root's Node version
// (conventions.mjs) and the folders it references elsewhere (dependencies.mjs,
// packageReferences), all but their documentation, as the root's would.
export const packageInputs = (dir, references = []) => dir === '.' ? everything : [`${dir}/**`, '.nvmrc', '.node-version', ...references.map(name => `${name}/**`)];
// Tests, .gitignore and the repository's workflows (which call the suites, which build it)
// can't change a shipped binary, so a merge that changes only those cuts no release. A
// workflow that builds a release part itself counts (releaseInputs).
export const unshipped = ['**/*_test.go', '**/testdata/**', 'tests/**', 'test/**', '**/tests/**', 'Tests/**', '**/Tests/**', 'benches/**', '**/*.test.*', '**/*.spec.*', '**/src/test/**', '**/src/androidTest/**', '**/.gitignore', '.forgejo/workflows/**'];
// What a check's own patterns leave out: for a broad or built check, documentation,
// infrastructure and the app's manifest, and for a release, the tests too.
export const ignoredBy = job => !broad.includes(job) && !built[job] ? [] : job === 'release.build' ? [...ignored, ...appManifests, ...unshipped] : [...ignored, ...appManifests];
const globs = new Map();
// A glob as the regular expression matches tests it with, made once.
export function globPattern(glob) {
  if (globs.has(glob)) return globs.get(glob);
  let pattern = '';
  for (let i = 0; i < glob.length; i++) {
    if (glob.slice(i, i + 3) === '**/') { pattern += '(?:.*/)?'; i += 2; }
    else if (glob.slice(i, i + 2) === '**') { pattern += '.*'; i++; }
    else if (glob[i] === '*') pattern += '[^/]*';
    else if (glob[i] === '?') pattern += '[^/]';
    else pattern += glob[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  const result = new RegExp(`^${pattern}$`);
  globs.set(glob, result);
  return result;
}
export function matches(file, glob) {
  return globPattern(glob).test(file);
}
// Whether a file is an input to a check: one its patterns name, outside `ignored` for a broad
// or built check, or one of `found`, the inputs read from the repository (a Go embed, a linked
// doc, a Dockerfile's COPY source, a render path, a file a source names), which count wherever
// they are. `own` stands for the check's patterns where they are worked out per repository (a
// built check's, build-inputs.mjs; an npm package's folder, packageInputs).
export function input(file, job, found = [], own = inputs[job]) {
  if (!inputs[job]) throw new Error(`unknown check: ${job}`);
  if (found.some(p => matches(file, p))) return true;
  return own.some(p => matches(file, p)) && !ignoredBy(job).some(p => matches(file, p));
}
export function relevant(files, job, found = [], own = inputs[job]) {
  if (!inputs[job]) throw new Error(`unknown check: ${job}`);
  return files.some(file => input(file, job, found, own));
}
