import fs from 'node:fs';
import path from 'node:path';
import TOML from '@iarna/toml';
import {capture, run} from '../lib.mjs';
import {config} from '../config.mjs';
import {cargoCache} from './cache.mjs';
import {cargoCompanions} from './companions.mjs';
import {patchIntoConfig} from './group.mjs';
import {runCargo} from './progress.mjs';
import {phases} from '../progress.mjs';
import {goBuildEnvironment, makeTools, rustEnvironment} from './environment.mjs';
import {buildRoms, gbaTarget} from './gba.mjs';
import {mingwRuntimeImports} from '../mingw.mjs';
import {zipDirectory} from '../release/zip.mjs';
import {assetName} from '../release/assets.mjs';
import {compileEnvironment, rustBuildsGo, rustPublishesPdb, rustStampsAtRun} from '../layout.mjs';
import {rustBuilds} from '../topics.mjs';
import {declaresWorld} from '../world.mjs';
import {fetchAccess} from '../go/group.mjs';
import {cloneDir} from './members.mjs';
import {parseWorld} from './world.mjs';
import {releaseChanged, worldSources} from './world-sources.mjs';

// The files a workspace member's program or DLL publishes as, from its target folder: the file,
// and its PDB when the release publishes PDBs (layout.mjs rustPublishesPdb) and it is a Windows
// build. Each {from, to}; to is dist's name, the platform's triple in it when a target is named.
export function outputFiles({name, kind, windows, platformTarget, directory, pdb = false}) {
  const library = kind.includes('cdylib'), stem = library ? name.replaceAll('-', '_') : name;
  const extension = library ? (windows ? '.dll' : '.so') : (windows ? '.exe' : '');
  const prefix = library && !windows ? 'lib' : '', suffix = platformTarget ? `-${platformTarget}` : '';
  const files = [{from: path.join(directory, `${prefix}${stem}${extension}`), to: `${prefix}${stem}${suffix}${extension}`}];
  // MSVC names a program's PDB after it, and a DLL's after its file (ordos_wer.pdb).
  if (pdb && windows) files.push({from: path.join(directory, `${stem}.pdb`), to: `${stem}${suffix}.pdb`});
  return files;
}

if (process.argv[1]?.replaceAll('\\', '/').endsWith('/rust/build.mjs')) await buildRust();

export async function buildRust() {
const wasmTarget=rustBuilds.wasm;
const manifest = fs.existsSync('Cargo.toml') ? fs.readFileSync('Cargo.toml', 'utf8') : '';
const pdb = rustPublishesPdb(manifest), go = rustBuildsGo(manifest);
// On Linux the cache runs this script again under its lock and exits with it, so it comes
// before anything the log reports: the phases below are said once.
// Every release-style build of a repository (a pull request's check-build, the release's build, a
// world batch's release, the prebuild) is the same optimized build of its tree, so they share one
// kept copy, named here rather than by the job: keyed by the job, check-build-win32 and
// build-win32 each compiled the same crates (ordos#21's check, then batch 28's release, 87 heavy
// crates twice; PIPT-121). A target and a profile sit in folders of their own inside it, and an
// overlapping run takes the next copy. It is the release build's own job's name, so its folder
// was the warm one.
const held = cargoCache(`release-${process.platform}`, undefined, `build-${process.platform}`);
const target=process.env.RELEASE_TARGET;
const features=(process.env.RELEASE_FEATURES || '').split(',').filter(Boolean);
const noDefault=process.env.RELEASE_NO_DEFAULT==='true';
const part=(config().release?.rustTargets || []).find(item=>item.target===target);
let build='build',buildTarget=target;
async function setup() {
  // A build that runs Go (ordos) reaches our Go modules first; the Cargo sign-in is added after it.
  if (go) Object.assign(process.env, goBuildEnvironment(fs.readFileSync('go.mod', 'utf8')));
  rustEnvironment();
  if(part?.glibc) {
    // cargo-zigbuild with zig as C toolchain and linker: it links another architecture, and holds
    // the binary to the declared glibc (target.2.35), which a build on the runner's own glibc can't.
    await makeTools();
    build='zigbuild';buildTarget=`${target}.${part.glibc}`;
  }
  if(target==='aarch64-pc-windows-msvc' && !process.env.CC_aarch64_pc_windows_msvc) {
    // ring compiles its C with clang on Windows ARM64; home-sync installs LLVM on the Windows runner.
    const clang=path.join(process.env.ProgramFiles || 'C:\\Program Files','LLVM','bin','clang.exe');
    if(!fs.existsSync(clang))throw new Error(`Windows ARM64 needs LLVM's clang on the runner, at ${clang}`);
    process.env.CC_aarch64_pc_windows_msvc=clang;
  }
}
// A GBA ROM builds in its agb crate's own folder and becomes a ROM there (gba.mjs).
if(target===gbaTarget) {
  await phases('rust build', [{name: 'setup', run: setup}, {name: 'ROMs', run: () => buildRoms({part,features,noDefault})}]);
  return;
}
// A world batch's release (release/world-release.mjs, which gives the plan's world as WORLD) builds
// every member from a kept clone at the lock's commit, not as a git dependency (rust/world-sources.mjs,
// ORD-127), and builds nothing when the batch changes nothing it reads: it leaves
// world-unchanged.json in dist, naming why, for world-release.mjs to keep in its place.
const worldBatch = declaresWorld(manifest) && process.env.WORLD !== undefined;
let unchanged = null;
async function worldPatch() {
  const access = fetchAccess({...process.env, TOKEN: process.env.TOKEN || process.env.PRIVATE_GIT_TOKEN});
  const clones = held?.members ?? path.join(process.env.RUNNER_TEMP || 'target', 'world-members');
  const {text} = await worldSources(fs.readFileSync('Cargo.lock', 'utf8'), {root: clones, url: access.url, env: access.env});
  const buildDir = process.env.CARGO_BUILD_BUILD_DIR || process.env.CARGO_TARGET_DIR;
  const profiles = [path.join(buildDir, 'release', 'build'), ...(target ? [path.join(buildDir, buildTarget, 'release', 'build')] : [])];
  const verdict = await releaseChanged(parseWorld(process.env.WORLD), {profiles, url: access.url, env: access.env, dirOf: repo => cloneDir(clones, repo.toLowerCase())});
  console.log(`world release: ${verdict.changed ? 'builds' : 'builds nothing'}: ${verdict.why}`);
  if (!verdict.changed) unchanged = verdict;
  const file = path.join(process.env.RUNNER_TEMP || '.', 'world-sources.toml');
  fs.writeFileSync(file, text);
  return file;
}
async function compile() {
  // A pull request's check-build builds with its upstream companions (companions.mjs) patched in
  // where its Cargo.lock names them, as rust/test.mjs tests with them, so a pull request using its
  // library's new code builds as the set would land (MQ-31). A merge's release has none.
  const patches=worldBatch ? new Map([['.', await worldPatch()]]) : await cargoCompanions(['.']);
  if (unchanged) {
    fs.mkdirSync('dist', {recursive: true});
    fs.writeFileSync(path.join('dist', 'world-unchanged.json'), `${JSON.stringify(unchanged)}
`);
    return;
  }
  const patch=patches.has('.') ? ['--config',patches.get('.')] : [];
  // In the workspace's own .cargo/config.toml too, so a cargo the build starts (ordos's build script)
  // builds with the same companions (rust/group.mjs patchIntoConfig, as rust/test.mjs does).
  if(patch.length){patchIntoConfig('.',fs.readFileSync(patches.get('.'),'utf8'));run('cargo',['fetch',...patch]);}
  // A build that stamps its components at run time (ordos) compiles without the release stamps.
  const compiled = process.env;
  if (rustStampsAtRun(manifest)) process.env = compileEnvironment(compiled, true);
  try {
    await runCargo([build, '--locked', '--release', ...patch, ...(part?.package ? ['-p', part.package] : ['--workspace']), ...(target ? ['--target',buildTarget] : []),
      ...(noDefault ? ['--no-default-features'] : []), ...(features?.length ? ['--features', features.join(',')] : [])]);
  } finally { process.env = compiled; }
}
await phases(`rust build${target ? ` (${target})` : ''}`, [
  {name: 'setup', run: setup},
  {name: `cargo ${build}`, run: compile},
  {name: 'outputs', run: outputs},
  // A world's root (ordos) also publishes what its repository's at-app.toml names. Its build checks
  // that manifest against what it stages, by at-update's own rules (the at-app crate, ORD-43,
  // ORD-57), so nothing here downloads at-update to check it again. Its build makes nothing (kb
  // world-build-makes-nothing): what it ships but doesn't compile is release/dependencies.json's.
  ...(declaresWorld(manifest) && target !== wasmTarget ? [{name: 'made files', run: () => unchanged || publishMade({target, dist: 'dist', repoManifest: 'at-app.toml', folders: [process.env.CARGO_TARGET_DIR, process.env.CARGO_BUILD_BUILD_DIR]})}] : []),
]);
function outputs() {
if (unchanged) return;
const metadata = JSON.parse(capture('cargo', ['metadata', '--no-deps', '--format-version', '1']));
fs.mkdirSync('dist', {recursive: true});
const packages = metadata.packages.filter(p => metadata.workspace_members.includes(p.id) && (!part?.package || p.name === part.package));
if (target === wasmTarget) {
  // WebAssembly for a page is the crate's cdylib, one .wasm module with no platform in its name
  // (as Go's js/wasm build leaves fzt.wasm), published under the file Cargo.toml names, else its own.
  const modules = packages.flatMap(pkg => pkg.targets.filter(t => t.kind.includes('cdylib')));
  if (!modules.length) throw new Error(`a ${wasmTarget} release builds a cdylib, its .wasm module; this crate has none`);
  if (part?.file && modules.length > 1) throw new Error(`Cargo.toml's file names one module, and this build makes ${modules.length}: give the target a package`);
  for (const output of modules) {
    const name = `${output.name.replaceAll('-', '_')}.wasm`;
    fs.copyFileSync(path.join(process.env.CARGO_TARGET_DIR, wasmTarget, 'release', name), path.join('dist', part?.file || name));
  }
  return;
}
for (const pkg of packages) {
  for (const output of pkg.targets.filter(t => t.kind.includes('bin') || t.kind.includes('cdylib'))) {
    const platformTarget=process.env.RELEASE_TARGET,windows=platformTarget?platformTarget.includes('windows'):process.platform==='win32';
    const directory=path.join(process.env.CARGO_TARGET_DIR,...(platformTarget?[platformTarget]:[]),'release');
    for (const file of outputFiles({name: output.name, kind: output.kind, windows, platformTarget, directory, pdb})) {
      if (!fs.existsSync(file.from)) throw new Error(`${pkg.name}: the build left no ${path.basename(file.from)}${file.from.endsWith('.pdb') ? ': Cargo.toml publishes PDBs, and MSVC writes none under strip = "symbols"' : ''}`);
      fs.copyFileSync(file.from, path.join('dist', file.to));
      // cgo's C glue (a Go archive linked in, layout.mjs rustBuildsGo) comes from MinGW's gcc,
      // which can leave the file importing a MinGW runtime DLL nothing ships beside it, as a
      // Go DLL can (go/build.mjs).
      if (go && windows && /\.(?:exe|dll)$/.test(file.to)) {
        const runtime = mingwRuntimeImports(capture('objdump', ['-p', file.from], {maxBuffer: 1 << 28}));
        if (runtime.length) throw new Error(`${file.to} needs ${runtime.join(', ')}, which nothing ships beside it`);
      }
    }
  }
}
}
}

// A world's root (ordos, kb world-root-holds-no-code) leaves the files its repository's at-app.toml
// names in its executable's folder (the data its components declare): beside the executable this
// build made, in the target dir (ix/assemble's beside_executables), looked in before Cargo's
// build-dir. In CI the target dir is the job's own folder and the build-dir the kept copy
// (cache.mjs), which a local build with its outputs in the copy leaves files in: read first, its
// stale data folder was published as ordos-data.zip from 2026-12-06 23:47 until ORD-97. Each asset the manifest names that the build
// left there is published under the name the manifest gives it, a folder as a .zip of its
// contents (at-update installs a .zip asset as a folder); the executables published under their
// platform (assetName) and files the release adds itself (release/assets,
// release/dependencies.json) are left to those steps. The manifest is the repository's own,
// written by hand like every app's (ORD-57, kb at-update-no-special-ordos); a .json one is read
// as JSON. A build from before ordos committed one leaves the manifest it generated, at-app.json,
// in that folder instead, and that is read; this goes once ordos's main commits at-app.toml.
export function publishMade({target = '', dist, repoManifest, folders}) {
  const dirs = folders.filter(Boolean).map(folder => path.join(folder, ...(target ? [target] : []), 'release'));
  let file = repoManifest;
  if (!fs.existsSync(file)) {
    const generated = dirs.find(candidate => fs.existsSync(path.join(candidate, 'at-app.json')));
    if (!generated) throw new Error(`${repoManifest} isn't in the repository, and the build generated no at-app.json: nothing names the assets a world's root publishes`);
    file = path.join(generated, 'at-app.json');
  }
  const text = fs.readFileSync(file, 'utf8');
  const apps = (file.endsWith('.json') ? JSON.parse(text) : TOML.parse(text)).apps || {};
  const named = Object.values(apps).flatMap(app => Object.values(app.assets || {}));
  const dir = dirs.find(candidate => named.some(installed => fs.existsSync(path.join(candidate, installed))));
  if (!dir) throw new Error(`the build left none of the files ${file} names (looked in ${dirs.join(', ')})`);
  const published = new Set(fs.readdirSync(dist).map(name => assetName(name, {kind: 'rust', target}) || name));
  for (const app of Object.values(apps)) {
    for (const [name, installed] of Object.entries(app.assets || {})) {
      if (published.has(name)) continue;
      const from = path.join(dir, installed);
      if (!fs.existsSync(from)) continue;
      if (fs.statSync(from).isDirectory()) {
        if (!name.endsWith('.zip')) throw new Error(`${installed} is a folder, so its asset ${name} must be a .zip`);
        fs.writeFileSync(path.join(dist, name), zipDirectory(from));
      } else fs.copyFileSync(from, path.join(dist, name));
      published.add(name);
    }
  }
}
