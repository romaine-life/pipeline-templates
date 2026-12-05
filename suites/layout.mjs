import fs from 'node:fs';
import TOML from '@iarna/toml';
import YAML from 'yaml';
import {safePath, tracked} from './lib.mjs';
import {rustBuilds} from './topics.mjs';

// The settings a repository's files decide (PIPT-30): what its cluster service renders,
// where its image builds, which file pins the image, and which npm packages it tests. Read
// from the checkout the suite runs in; outside one, nothing is filled in.
const readFile = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;

// k8s/ is a Helm chart (rendered with its values.yaml, and once more over each
// values-<case>.yaml beside it), a kustomization, or an Argo CD app of apps (root-app.yaml).
export function renders(files, name) {
  if (files.includes('k8s/Chart.yaml')) return [{kind: 'helm', path: 'k8s', name},
    ...files.filter(file => /^k8s\/values-[\w.-]+\.ya?ml$/.test(file)).sort().map(values => ({kind: 'helm', path: 'k8s', name, values}))];
  if (files.includes('k8s/kustomization.yaml')) return [{kind: 'kustomize', path: 'k8s'}];
  if (files.includes('k8s/root-app.yaml')) return [{kind: 'argocd', path: 'k8s/root-app.yaml'}];
  return [];
}

// The smoke test's scripts (cluster-service/smoke.mjs): each file directly in ci/smoke/, run in
// name order against the service started as k8s/ renders it.
export const smokeScripts = files => files.filter(file => /^ci\/smoke\/[^/]+$/.test(file)).sort();
// What else a smoke script reads in the repository, beside k8s/ and ci/smoke/ (a store's setup
// applied by tofu): its `# reads: <glob> ...` lines, each glob repository-relative.
export function smokeReads(scripts, read = readFile) {
  const globs = [];
  for (const script of scripts) for (const [, list] of (read(script) || '').matchAll(/^[ \t]*(?:#|\/\/)[ \t]*reads:[ \t]*(.+)$/gm)) {
    for (const glob of list.trim().split(/\s+/)) {
      if (glob.startsWith('/') || glob.split('/').includes('..') || glob.includes('\\')) throw new Error(`${script}: reads ${glob}, which isn't a repository-relative path`);
      globs.push(glob);
    }
  }
  return [...new Set(globs)].sort();
}
const smoke = files => { const scripts = smokeScripts(files); return scripts.length ? {smokeScripts: scripts} : {}; };

// An image builds from k8s/image/ when its Dockerfile is there, else from the root.
export const imageContext = files => files.includes('k8s/image/Dockerfile') ? 'k8s/image' : '.';

// A cluster service's other images, beside its own (FORGEJO-68): each k8s/image/<name>/Dockerfile
// builds forgejo.romaine.life/<owner>/<repo>-<name> in that folder (the runner's Docker sidecar,
// nelsong6/forgejo-runner's k8s/image/docker/, is forgejo-runner-docker). Each is checked,
// numbered, published and pinned with the repository's own image, under its version.
export const otherImageNames = files => files.map(file => file.match(/^k8s\/image\/([a-z0-9]+(?:-[a-z0-9]+)*)\/Dockerfile$/)?.[1]).filter(Boolean).sort();
// Every image a cluster section builds: its own first, then each other one, as sections of their
// own (image, context, pinFile) that build as the repository's own does.
export const clusterImages = section => [{...section, images: undefined}, ...(section?.images || [])];

export const pinPattern = image => new RegExp(`${image.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:[\\w.+-]+@sha256:[0-9a-f]{64}`);

// An upstream Helm chart that is vendored, so can't be edited, names its image by separate
// values (OPADMIN-37): a map whose `registry` and `repository` make the image, with its `tag`
// and its digest, either `sha256: <hex>` (OpenProject's chart) or `digest: sha256:<hex>`
// (Bitnami's). Each such map in a parsed YAML document, with its pin as
// `<image>:<tag>@sha256:<hex>` and the key that holds the digest.
export function fieldPins(image, document) {
  const found = [];
  const text = (map, key) => { const value = map.get(key); return typeof value === 'string' ? value : undefined; };
  YAML.visit(document, {Map(_, map) {
    const registry = text(map, 'registry'), repository = text(map, 'repository'), tag = text(map, 'tag');
    if (registry === undefined || repository === undefined || `${registry}/${repository}` !== image || !/^[\w.+-]+$/.test(tag || '')) return;
    const sha256 = text(map, 'sha256'), digest = text(map, 'digest');
    const key = sha256 !== undefined ? 'sha256' : 'digest';
    const hex = key === 'sha256' ? sha256 : digest?.match(/^sha256:([0-9a-f]{64})$/)?.[1];
    if (/^[0-9a-f]{64}$/.test(hex || '')) found.push({map, key, pin: `${image}:${tag}@sha256:${hex}`});
  }});
  return found;
}

// The distinct pins of the image a YAML file's text holds: each `<image>:<tag>@sha256:<digest>`
// string, and each map of separate fields that pins it (fieldPins). A file that isn't YAML
// (a Helm template) has only its strings.
export function imagePins(image, text) {
  const pins = text.match(new RegExp(pinPattern(image).source, 'g')) || [];
  if (text.includes(image.split('/').pop())) {
    for (const document of YAML.parseAllDocuments(text)) {
      if (document.errors?.length === 0) pins.push(...fieldPins(image, document).map(found => found.pin));
    }
  }
  return [...new Set(pins)];
}

// The one tracked YAML file that pins the image by digest; none when no file or several do.
export function pinFile(image, files, read = readFile) {
  const found = files.filter(file => /\.ya?ml$/.test(file) && imagePins(image, read(file) || '').length);
  return found.length === 1 ? found[0] : undefined;
}

// Each package.json at the root or one directory down that has a test script.
export function packages(files, read = readFile) {
  return files.filter(file => /^(?:[^/]+\/)?package\.json$/.test(file)).sort()
    .filter(file => { try { return Boolean(JSON.parse(read(file)).scripts?.test); } catch { return false; } })
    .map(file => file === 'package.json' ? '.' : file.slice(0, -'/package.json'.length));
}

// What a release downloads and packs beside its build (shows' libmpv): the repository's
// release/dependencies.json, a list of {url, sha256 or lock, destination}, each from Artifact
// Keeper or Forgejo; extract takes one file out of a downloaded archive, a `*` in its path
// standing for any one name there (an archive's one top folder) (PIPT-32).
//
// A source that keeps only its newest file under one name (mGBA's development build) is
// `latest`, that fixed address, in place of url: the release reads the copy its lock pins from
// Artifact Keeper's hosted snapshots repository, at `<owner>/<repo>/<tag>/<file>`, which the
// dependency take-up puts there (release/snapshots.mjs). `version`, a pattern on one entry of
// that lock, names the copy: its groups, joined by dots, as they read in the file that entry
// takes, and a release that builds nothing numbers on it (version-from-manifest).
export const downloadsFile = 'release/dependencies.json';
const hosts = ['artifacts.home.romaine.life', 'forgejo.romaine.life'];
export const snapshots = 'https://artifacts.home.romaine.life/general/snapshots';
export const snapshotURL = (repo, latest) => `${snapshots}/${repo}/{tag}/${new URL(latest).pathname.split('/').pop()}`;
export function downloads(text, toolchains = [], repo) {
  const value = JSON.parse(text);
  if (!Array.isArray(value)) throw new Error(`${downloadsFile} must be a list`);
  const sources = new Map(), versions = new Set();
  for (const dependency of value) {
    if(Object.keys(dependency).some(k=>!['toolchain','targets','url','latest','version','sha256','lock','destination','extract'].includes(k)))throw new Error('unknown release dependency field');
    if(dependency.extract!==undefined)safePath(dependency.extract);
    if(dependency.toolchain && !toolchains.includes(dependency.toolchain))throw new Error('dependency toolchain is not declared');
    safePath(dependency.destination);
    if(dependency.targets && (!Array.isArray(dependency.targets) || !dependency.targets.length || new Set(dependency.targets).size!==dependency.targets.length || dependency.targets.some(t=>!/^[-\w]+$/.test(t))))throw new Error('dependency.targets must be unique target names');
    if (dependency.lock) safePath(dependency.lock);
    if (!dependency.lock && !/^[0-9a-f]{64}$/.test(dependency.sha256 || '')) throw new Error('release dependency needs a lock file or sha256');
    if (dependency.latest !== undefined) {
      if (dependency.url !== undefined || !dependency.lock) throw new Error('a latest dependency takes a lock, and its url is its snapshot');
      const latest = new URL(dependency.latest);
      if (latest.protocol!=='https:' || !hosts.includes(latest.hostname) || !latest.pathname.split('/').pop()) throw new Error('a latest dependency is a file on Artifact Keeper or Forgejo');
      if (!repo) throw new Error('a latest dependency is read for a repository');
      dependency.url = snapshotURL(repo, dependency.latest);
    } else if (dependency.version !== undefined) throw new Error('version names the snapshot of a latest dependency');
    if (dependency.lock) {
      if (sources.has(dependency.lock) && sources.get(dependency.lock) !== (dependency.latest ?? dependency.url)) throw new Error(`the entries locked by ${dependency.lock} download different files`);
      sources.set(dependency.lock, dependency.latest ?? dependency.url);
    }
    if (dependency.version !== undefined) {
      if (typeof dependency.version !== 'string' || !new RegExp(dependency.version).source || new RegExp(`${dependency.version}|`).exec('').length < 2) throw new Error('version is a pattern with groups');
      if (versions.has(dependency.lock)) throw new Error(`more than one entry gives ${dependency.lock} its version`);
      versions.add(dependency.lock);
    }
    const url=new URL(dependency.url.replace('{tag}','version'));
    if (url.protocol!=='https:' || !hosts.includes(url.hostname)) throw new Error('release dependencies come from Artifact Keeper or Forgejo');
  }
  return value;
}

// A Rust release target's values, in the root Cargo.toml's
// [workspace.metadata.pipeline-templates.targets.<target>] (a single package's under
// [package.metadata...]): package, features, noDefaultFeatures and glibc, and for WebAssembly the
// file name its module publishes under. Its rust-build- topic builds the target (topics.mjs).
export function rustTargets(targets, text) {
  const manifest = text ? TOML.parse(text) : {};
  const key = 'pipeline-templates';
  const values = (manifest.workspace?.metadata?.[key] ?? manifest.package?.metadata?.[key])?.targets || {};
  for (const target of Object.keys(values)) if (!targets.some(part => part.target === target)) throw new Error(`Cargo.toml has release values for ${target}, which no rust-build- topic builds`);
  return targets.map(({target}) => {
    const part = {target, ...values[target]};
    if (Object.keys(part).some(field => !['target', 'package', 'features', 'noDefaultFeatures', 'glibc', 'file'].includes(field))) throw new Error(`Cargo.toml's ${target} values take package, features, noDefaultFeatures, glibc and file`);
    // A workspace that ships a different program per platform names its package: Cargo builds it
    // alone, with that package's own default features, instead of unifying every member's.
    if (part.package !== undefined && (typeof part.package !== 'string' || !/^[A-Za-z0-9_-]+$/.test(part.package))) throw new Error(`Cargo.toml's ${target} package is a Cargo package name`);
    if (part.features !== undefined && (!Array.isArray(part.features) || part.features.some(feature => typeof feature !== 'string'))) throw new Error(`Cargo.toml's ${target} features are a list of feature names`);
    if (part.noDefaultFeatures !== undefined && typeof part.noDefaultFeatures !== 'boolean') throw new Error(`Cargo.toml's ${target} noDefaultFeatures is true or false`);
    if (part.glibc !== undefined && (!target.endsWith('-unknown-linux-gnu') || !/^2\.\d+$/.test(part.glibc))) throw new Error(`Cargo.toml's ${target} glibc is a 2.N floor, for a -unknown-linux-gnu target`);
    // The Linux runner is x86_64: another architecture links through zig, which a glibc floor selects.
    if (target.endsWith('-unknown-linux-gnu') && !target.startsWith('x86_64-') && part.glibc === undefined) throw new Error(`${target} builds through zig: give it a glibc floor in Cargo.toml`);
    // A WebAssembly module publishes under the name its pages load (fzt-browser's fzt.wasm), in
    // place of its cdylib's own (fzt_browser.wasm).
    if (part.file !== undefined && (target !== rustBuilds.wasm || typeof part.file !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.wasm$/.test(part.file))) throw new Error(`Cargo.toml's file is the name a ${rustBuilds.wasm} module publishes under, such as "fzt.wasm"`);
    return part;
  });
}

// Whether a Rust build runs Go: the root Cargo.toml's [package.metadata.pipeline-templates]
// (or [workspace.metadata...]) `go = true`. ordos's build.rs builds its Go roles as one
// `-buildmode=c-archive` and links it into ordos.exe (ATT-55), so its Rust jobs install the Go its
// root go.mod names, as a Go job does, and cgo's C compiler is the runner's gcc. A repository with
// Go beside its Rust (logline) builds them apart and says nothing.
// Each flag is set when the package's table or the workspace's sets it, read flag by flag, as
// merge-queue reads go (cargo.go workspaceBuildsGo): a workspace table never hides a package's.
const rustFlag = (text, key) => {
  const manifest = text ? TOML.parse(text) : {};
  const values = [manifest.package?.metadata, manifest.workspace?.metadata].map(metadata => metadata?.['pipeline-templates']?.[key]);
  if (values.some(value => value !== undefined && typeof value !== 'boolean')) throw new Error(`Cargo.toml's pipeline-templates ${key} is true or false`);
  return values.includes(true);
};
export function rustBuildsGo(text, read = readFile) {
  if (!rustFlag(text, 'go')) return false;
  if (!read('go.mod')) throw new Error("Cargo.toml says its build runs Go, and Go's version is its root go.mod's: there is no go.mod at the root");
  return true;
}
// Whether a Rust release publishes each Windows program's and DLL's PDB beside it: the same
// table's `pdb = true`. ordos.exe ships with ordos.pdb, which Windows' crash reports are read
// with, as at-tmux's tmux.exe shipped with tmux.pdb (ordos.md 1.2). The release profile has to
// make one: MSVC writes none under `strip = "symbols"`.
export const rustPublishesPdb = text => rustFlag(text, 'pdb');
// Whether a Rust build makes files with programs beyond cargo: the same table's `make = true`.
// ordos's build.rs runs the makes its components declare (music-core's model through uv and
// pwsh; browser-test's Linux file through cargo-zigbuild), so the jobs that build it set up uv
// and put zig and cargo-zigbuild on PATH (rust/environment.mjs makeTools), on Windows as on Linux.
export const rustMakes = text => rustFlag(text, 'make');
// Whether a Rust build holds other repositories' components and hands each its own stamp when
// it runs: the same table's `stamp-at-run = true`. ordos builds every component into one
// program and stamps each role from its record (buildinfo::use_stamp), so its compile gets no
// release stamp: a VERSION, BUILD_TIME or SOURCE_SHA there recompiled every crate reading it on
// every release, and named ordos's release, not the component's (ORD-23).
export const rustStampsAtRun = text => rustFlag(text, 'stamp-at-run');
// The release stamps a build's compile would read, and the one name it gets the tag by instead
// when it stamps at run time (rust/build.mjs compileEnvironment).
export const releaseStamps = ['VERSION', 'BUILD_TIME', 'SOURCE_SHA'];

// The environment the compile runs in: env itself, or for a build that stamps at run time, env
// less the release stamps, with the tag as RELEASE_TAG, which only that build's own script reads.
export function compileEnvironment(env, stampsAtRun) {
  if (!stampsAtRun) return env;
  const out = {...env};
  for (const name of releaseStamps) delete out[name];
  if (env.VERSION) out.RELEASE_TAG = env.VERSION;
  return out;
}

export function layout(cfg, repo, {files, read = readFile} = {}) {
  if (cfg.release?.rustTargets) cfg.release.rustTargets = rustTargets(cfg.release.rustTargets, read('Cargo.toml'));
  if ((cfg.suites?.includes('rust') || cfg.release?.toolchains?.includes('rust')) && rustBuildsGo(read('Cargo.toml'), read)) cfg.rust = {...cfg.rust, go: true};
  if ((cfg.suites?.includes('rust') || cfg.release?.toolchains?.includes('rust')) && rustMakes(read('Cargo.toml'))) cfg.rust = {...cfg.rust, make: true};
  if (cfg.suites?.includes('release')) {
    const text = read(downloadsFile);
    if (text) cfg.release = {...cfg.release, dependencies: downloads(text, cfg.release?.toolchains, repo)};
  }
  const cluster = cfg.suites?.includes('cluster-service'), npm = cfg.suites?.includes('web-app') || cfg.release?.toolchains?.includes('npm');
  if (!cluster && !cfg.cluster?.image && !cfg.web?.image && !npm) return cfg;
  if (!files) {
    try { files = tracked(); } catch { return cfg; }
  }
  const name = repo.split('/')[1];
  if (cluster) cfg.cluster = {...cfg.cluster, renders: renders(files, name), ...smoke(files)};
  if (cfg.cluster?.image) Object.assign(cfg.cluster, {context: imageContext(files), pinFile: pinFile(cfg.cluster.image, files, read)});
  const others = cfg.cluster?.image && cfg.cluster.build !== false ? otherImageNames(files) : [];
  if (others.length) cfg.cluster.images = others.map(other => {
    const image = `${cfg.cluster.image}-${other}`;
    return {name: other, image, context: `k8s/image/${other}`, pinFile: pinFile(image, files, read)};
  });
  if (cfg.web?.image) cfg.web.pinFile = pinFile(cfg.web.image, files, read);
  if (npm) {
    const found = packages(files, read);
    if (found.length) cfg.web = {...cfg.web, packages: found};
  }
  return cfg;
}

// The work package a pin PR links: the one the PR its release merged links.
export const workPackage = text => (text || '').match(/https:\/\/openproject\.home\.romaine\.life\/wp\/[A-Z][A-Z0-9]*-\d+/)?.[0];
