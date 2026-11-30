// A broad check (a toolchain's tests, whether a merge cuts a release) reads the whole
// repository except `ignored`: documentation, the cluster manifests an image-pin PR changes
// (a pin must never cut a release, or releases loop) and infrastructure. The other checks
// read only the files their tool reads.
export const ignored = ['**/*.md', 'docs/**', 'LICENSE', 'LICENSE.*', 'LICENSE-*', 'COPYING', 'COPYING.*', 'NOTICE', 'NOTICE.*', 'k8s/**', 'tofu/**'];
// An app's manifest, at the repository's root: at-update reads it at the release's tag, so a
// change to it cuts a release whatever the toolchain builds from (at's PowerShell release reads
// only commands/, and an image only what its Dockerfile copies). It is an input to every check
// that decides a release (fingerprints.mjs, found).
export const appManifest = 'at-app.json';
const everything = ['**'];
export const inputs = {
  'default.fetches': ['.forgejo/workflows/**', '**/action.yml', '**/action.yaml', '**/Dockerfile*', '**/Containerfile*', '**/*.Dockerfile', '**/Cargo.toml', '**/Cargo.lock'],
  // The logging standard's check (default/logs.mjs) reads the sources its languages write logs from.
  'default.logs': ['**/*.go', '**/*.rs', '**/Cargo.toml', '**/*.js', '**/*.mjs', '**/*.cjs', '**/*.ts', '**/*.cs', '**/*.csproj', '**/*.ps1', '**/*.psm1', '**/*.sh', '**/*.bash', '**/Dockerfile*', '**/*.Dockerfile'],
  'default.rules': ['.forgejo/workflows/**', '.forgejo/actions/**', 'go.mod', '*.go', 'cmd/*/*.go'],
  // A repository's declared checks (default/checks.mjs) run commands this suite can't read, so
  // every file is theirs, documentation and manifests included: a fresh copy of the list, not
  // `everything`, which would leave those out (ignoredBy). A rerun with the same files reuses its pass.
  'default.extra': ['**'],
  'go.format': ['**/*.go', 'go.mod'],
  'go.test': everything,
  'rust.format': ['**/*.rs', '**/Cargo.toml', 'rustfmt.toml', '.rustfmt.toml', 'rust-toolchain*'],
  'rust.typos': ['**/*.rs','**/*.md','**/*.toml','.typos.toml','rust-toolchain*'],
  'rust.machete': ['**/*.rs','**/Cargo.toml','**/Cargo.lock','rust-toolchain*','.cargo/**','**/.cargo/**'],
  'rust.audit': ['**/Cargo.lock','audit.toml','.cargo/audit.toml'],
  'cmake.test': everything,
  'dotnet.test': everything,
  'python.test': everything,
  'rust.test': everything,
  'cluster-service.manifests': ['k8s/**'],
  'cluster-service.image': ['Dockerfile', '.dockerignore', 'ci/smoke/**'],
  'web-app.test': everything,
  'web-app.image': ['Dockerfile', '.dockerignore', 'ci/smoke/**'],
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
  'release.manifest': [appManifest]
};
export const broad = Object.keys(inputs).filter(check => inputs[check] === everything);
// The checks whose tools read comments: a formatter lays them out, typos spells them, the
// fetches and rules checks read their `# internet:` and `// waits:` lines, the logs check
// strips only whole-line ones, a declared check's command may read anything, and Windows PowerShell can misread a comment's letters. A change
// that only edits a source's comments (comments.mjs) is a change to these and no other: it
// builds, tests and releases nothing (SES-359).
export const readsComments = ['default.fetches', 'default.logs', 'default.rules', 'default.extra', 'go.format', 'rust.format', 'rust.typos', 'docs.validate', 'powershell.parse'];
// The web app's tests are a check per npm package (layout.mjs): one at the root reads the whole
// repository, one in a folder of its own reads that folder, the root's Node version
// (conventions.mjs) and the folders it references elsewhere (dependencies.mjs,
// packageReferences), all but their documentation, as the root's would.
export const packageInputs = (dir, references = []) => dir === '.' ? everything : [`${dir}/**`, '.nvmrc', '.node-version', ...references.map(name => `${name}/**`)];
// Tests, .gitignore and the repository's workflows (which call the suites, which build it)
// can't change a shipped binary, so a merge that changes only those cuts no release. A
// workflow that builds a release part itself counts (releaseInputs).
export const unshipped = ['**/*_test.go', '**/testdata/**', 'tests/**', 'test/**', '**/tests/**', 'Tests/**', '**/Tests/**', 'benches/**', '**/*.test.*', '**/*.spec.*', '**/.gitignore', '.forgejo/workflows/**'];
export const ignoredBy = job => !broad.includes(job) ? [] : job === 'release.build' ? [...ignored, ...unshipped] : ignored;
export function matches(file, glob) {
  let pattern = '';
  for (let i = 0; i < glob.length; i++) {
    if (glob.slice(i, i + 3) === '**/') { pattern += '(?:.*/)?'; i += 2; }
    else if (glob.slice(i, i + 2) === '**') { pattern += '.*'; i++; }
    else if (glob[i] === '*') pattern += '[^/]*';
    else if (glob[i] === '?') pattern += '[^/]';
    else pattern += glob[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${pattern}$`).test(file);
}
// Whether a file is an input to a check: one its patterns name, outside `ignored` for a broad
// check, or one of `found`, the inputs read from the repository (a Go embed, a linked doc, a
// Dockerfile's COPY source, a render path), which count wherever they are. `own` stands for the
// check's patterns where its variant reads less (an npm package's folder, packageInputs).
export function input(file, job, found = [], own = inputs[job]) {
  if (!inputs[job]) throw new Error(`unknown check: ${job}`);
  if (found.some(p => matches(file, p))) return true;
  return own.some(p => matches(file, p)) && !ignoredBy(job).some(p => matches(file, p));
}
export function relevant(files, job, found = [], own = inputs[job]) {
  if (!inputs[job]) throw new Error(`unknown check: ${job}`);
  return files.some(file => input(file, job, found, own));
}
