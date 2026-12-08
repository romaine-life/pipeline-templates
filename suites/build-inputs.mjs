// What a toolchain's build and tests read (rule 2, PIPT-109): a check runs only when a file its
// build reads changed, so a change to anything else (Markdown, the app's manifest, docs, the
// repository's own scripts) builds and tests nothing. Nelson, 2026-12-05 (kb
// ci-builds-only-for-build-inputs): "build time is not cheap, and we can't be wasting time on
// pointless builds for files that aren't even build inputs."
//
// The inputs are the toolchain's own: the files its rules make part of a build (toolchainInputs in
// input-patterns.mjs: Cargo's sources, manifests, lock and config; Go's package files; a .NET
// project's items; CMake's lists and C sources), and what the repository's files name, read here
// by those same rules: the files a build script reruns on, or its whole package where Cargo
// would rerun it on any change; the items a project file includes; and every file or folder a
// source or CMake list names in a string, which is how a build includes a file (include_str!,
// go:embed, configure_file) and how a test reads its fixtures at run time (probes/, Fixtures/,
// regress/), which no compiler records. No repository lists patterns of its own (Nelson,
// 2026-11-17). The build then proves the list (rust/inputs-proof.mjs): Cargo's dep-info and its
// build scripts' rerun-if lines name every local file a build read, and a file the list misses
// fails the check that read it.
import fs from 'node:fs';
import path from 'node:path';
import TOML from '@iarna/toml';
import {tracked} from './lib.mjs';
import {globPattern, matches, toolchainInputs, unshipped} from './input-patterns.mjs';

const readFile = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };
const posix = file => file.replaceAll('\\', '/');

// The folders holding tracked files, each with every parent but the root.
export function folders(files) {
  const result = new Set();
  for (const file of files) for (let dir = path.posix.dirname(file); dir !== '.' && !result.has(dir); dir = path.posix.dirname(dir)) result.add(dir);
  return result;
}

// The string literals of a source, as its language writes them: Rust's "…", r#"…"# and b"…";
// Go's "…" and `…`; C#'s and C's "…". Character literals go first, so a '"' opens no string.
const literalPatterns = {
  rust: /\br(#*)"([\s\S]*?)"\1|b?"((?:[^"\\]|\\[\s\S])*)"/g,
  go: /`([^`]*)`|"((?:[^"\\\n]|\\.)*)"/g,
  c: /"((?:[^"\\\n]|\\.)*)"/g
};
export function literals(text, language) {
  const source = text.replace(/'(?:\\.|[^'\\\n])'/g, "''");
  return [...source.matchAll(literalPatterns[language])].map(match => match.slice(1).filter(part => part !== undefined).at(-1) ?? '');
}

// The tracked files and folders a string names, from any of bases (the source's folder, its
// package's, the repository's root): a file as itself, a folder as everything in it, and a glob
// (CMake's file(GLOB), a project file's Include) as itself when it matches a tracked file.
// Cargo's `cargo:rerun-if-changed=` and `${CMAKE_CURRENT_SOURCE_DIR}/` lead-ins are dropped, and
// so is a leading `/`, as `concat!(env!("CARGO_MANIFEST_DIR"), "/probes")` writes a package path.
export function namedPaths(strings, bases, {files, dirs}, {globs = false} = {}) {
  const result = new Set();
  for (const raw of strings) {
    if (!raw || raw.length > 300 || /[\n\r]|:\/\/|^\w+:$|[<>|]/.test(raw)) continue;
    let name = posix(raw.replaceAll('\\\\', '/')).replace(/^cargo::?rerun-if-changed=/, '').replace(/^\$\{(?:CMAKE_CURRENT_SOURCE_DIR|CMAKE_CURRENT_LIST_DIR|PROJECT_SOURCE_DIR|CMAKE_SOURCE_DIR)\}\//, '').replace(/^\$\(MSBuildThisFileDirectory\)\/?/, '');
    name = name.replace(/^(?:\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '');
    if (!name || name === '.' || name === '..' || name.includes('${') || name.includes('$(')) continue;
    for (const base of bases) {
      const candidate = path.posix.normalize(base === '.' ? name : `${base}/${name}`);
      if (candidate === '.' || candidate === '..' || candidate.startsWith('../')) continue;
      if (candidate.includes('*')) { if (globs && /[^*/]/.test(candidate)) { const pattern = globPattern(candidate); if ([...files].some(file => pattern.test(file))) result.add(candidate); } continue; }
      if (files.has(candidate)) result.add(candidate);
      else if (dirs.has(candidate)) result.add(`${candidate}/**`);
    }
  }
  return [...result];
}

const within = (file, dir) => dir === '.' || file.startsWith(`${dir}/`);
// The package a file belongs to: the deepest of packages holding it.
const ownerOf = (file, packages) => packages.filter(dir => within(file, dir)).sort((a, b) => b.length - a.length)[0];

// Cargo's packages: each tracked Cargo.toml with a [package] table, its folder, and its build
// script (`package.build`, else build.rs beside the manifest), as Cargo finds them.
export function cargoPackages(files, read = readFile) {
  const result = [];
  for (const manifest of files.filter(file => path.posix.basename(file) === 'Cargo.toml')) {
    let parsed;
    try { parsed = TOML.parse(read(manifest) || ''); } catch { continue; }
    if (!parsed.package) continue;
    const dir = path.posix.dirname(manifest), at = name => path.posix.normalize(dir === '.' ? name : `${dir}/${name}`);
    const build = parsed.package.build === false ? null : typeof parsed.package.build === 'string' ? at(parsed.package.build) : files.includes(at('build.rs')) ? at('build.rs') : null;
    // Targets a manifest places by path (Cargo finds the rest under the package's folder).
    const targets = [parsed.lib, ...['bin', 'test', 'bench', 'example'].flatMap(kind => parsed[kind] || [])].filter(target => typeof target?.path === 'string').map(target => at(target.path));
    result.push({name: parsed.package.name, dir, build, targets});
  }
  return result;
}
// What a build script reruns on, as Cargo decides it: the paths its `rerun-if-changed` lines
// name, when every such line in it is a literal path; with none, or one it computes, Cargo
// reruns it on any file of its package, so the whole package is its input.
export function buildScriptInputs(pkg, text, sets) {
  const lines = [...(text || '').matchAll(/rerun-if-changed=([^"\n]*)"/g)].map(match => match[1]);
  const mentions = (text || '').match(/rerun-if-changed/g)?.length || 0;
  if (!lines.length || lines.length !== mentions || lines.some(line => /[{}]/.test(line))) return {own: [pkg.dir === '.' ? '**' : `${pkg.dir}/**`], found: []};
  return {own: [], found: namedPaths(lines, [pkg.dir], sets)};
}

const cgo = ['c', 'h', 'cc', 'cpp', 'cxx', 'hh', 'hpp', 'hxx', 's', 'S', 'm', 'f', 'F', 'for', 'f90', 'swig', 'swigcxx'];
const cSources = /\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|inl|ipp)$/;
const cmakeLists = file => path.posix.basename(file) === 'CMakeLists.txt' || file.endsWith('.cmake');
const projectFile = /\.(?:csproj|fsproj|vbproj|props|targets)$/;
const dotnetSources = /\.(?:cs|fs|vb)$/;

// What one toolchain's build reads, as two lists (input-patterns.mjs, input): own, its patterns
// (toolchainInputs) and the folders whose every file its rules read (a package whose build
// script reruns on any change, a project's default items), where documentation and the app's
// manifest still don't count; and found, the files and folders the repository's files name,
// which count wherever they are (an include_str! of the README is the build's).
export function buildInputs(toolchain, {files = tracked(), read = readFile, shipped = false} = {}) {
  const sets = {files: new Set(files), dirs: folders(files)}, own = new Set(toolchainInputs[toolchain]), result = new Set();
  // A release reads what its shipped sources name, not its tests' fixtures (unshipped).
  const sources = shipped ? files.filter(file => !unshipped.some(pattern => matches(file, pattern))) : files;
  const add = values => { for (const value of values) result.add(value); };
  // A file a string names counts wherever it is; a folder it names is the build's like its own
  // patterns, its documentation and the app's manifest aside (a crate's name is often its folder's).
  const addNamed = values => { for (const value of values) (value.endsWith('/**') ? own : result).add(value); };
  const scan = (sources, language, bases) => { for (const file of sources) { const text = read(file); if (text) addNamed(namedPaths(literals(text, language), bases(file), sets)); } };
  if (toolchain === 'rust') {
    const packages = cargoPackages(files, read), dirs = packages.map(pkg => pkg.dir);
    for (const pkg of packages) {
      add(pkg.targets);
      if (!pkg.build) continue;
      result.add(pkg.build);
      const script = buildScriptInputs(pkg, read(pkg.build), sets);
      for (const pattern of script.own) own.add(pattern);
      add(script.found);
    }
    scan(sources.filter(file => file.endsWith('.rs')), 'rust', file => [path.posix.dirname(file), ownerOf(file, dirs) ?? '.', '.']);
  }
  if (toolchain === 'go') {
    // Go builds every listed source kind in a package's folder (go list's CFiles, HFiles, SFiles...).
    const packages = new Set(files.filter(file => file.endsWith('.go')).map(file => path.posix.dirname(file)));
    for (const dir of packages) for (const extension of cgo) { const pattern = globPattern(dir === '.' ? `*.${extension}` : `${dir}/*.${extension}`); if (files.some(file => pattern.test(file))) own.add(dir === '.' ? `*.${extension}` : `${dir}/*.${extension}`); }
    for (const file of sources.filter(file => file.endsWith('.go'))) {
      const text = read(file);
      if (!text) continue;
      // go:embed's patterns, relative to the package's folder.
      for (const line of text.matchAll(/^\s*\/\/go:embed\s+(.+)$/gm)) {
        for (let token of line[1].match(/"(?:[^"\\]|\\.)*"|`[^`]*`|\S+/g) || []) {
          if (token.startsWith('"')) token = JSON.parse(token);
          if (token.startsWith('`')) token = token.slice(1, -1);
          const name = path.posix.join(path.posix.dirname(file), token.replace(/^all:/, ''));
          result.add(name); result.add(`${name}/**`);
        }
      }
      // A test runs in its package's folder.
      addNamed(namedPaths(literals(text, 'go'), [path.posix.dirname(file), '.'], sets));
    }
  }
  if (toolchain === 'dotnet') {
    // A project builds the sources under its folder (the SDK's default items) and every item
    // its project file includes.
    const projects = files.filter(file => /\.(?:csproj|fsproj|vbproj)$/.test(file)), dirs = projects.map(file => path.posix.dirname(file));
    for (const dir of dirs) for (const extension of ['cs', 'fs', 'vb', 'resx', 'xaml', 'razor', 'cshtml']) own.add(dir === '.' ? `**/*.${extension}` : `${dir}/**/*.${extension}`);
    for (const file of files.filter(file => projectFile.test(file))) {
      const items = [...(read(file) || '').matchAll(/\b(?:Include|Update)="([^"]+)"/g)].flatMap(match => match[1].split(';')).map(item => item.trim()).filter(Boolean);
      add(namedPaths(items, [path.posix.dirname(file)], sets, {globs: true}));
    }
    scan(sources.filter(file => dotnetSources.test(file)), 'c', file => [path.posix.dirname(file), ownerOf(file, dirs) ?? '.', '.']);
  }
  if (toolchain === 'cmake') {
    // Every word of a CMake list that names a file or folder: its sources, the files
    // configure_file and custom commands read (tmux's cmd-parse.y), the scripts add_test runs.
    for (const file of files.filter(cmakeLists)) {
      const words = (read(file) || '').replace(/#[^\n]*/g, '').split(/[\s()"]+/);
      addNamed(namedPaths(words, [path.posix.dirname(file), '.'], sets, {globs: true}));
    }
    scan(sources.filter(file => cSources.test(file)), 'c', file => [path.posix.dirname(file), '.']);
  }
  if (toolchain === 'c') {
    // What a C component's sources name in a string: an #embed's or #include's file, and the
    // fixtures a test reads, from the source's folder or the component's, where Ammon runs tests.
    scan(sources.filter(file => /\.[ch]$/.test(file)), 'c', file => [path.posix.dirname(file), '.']);
  }
  return {own: [...own].sort(), found: [...result].sort()};
}

// The toolchains whose build inputs a suite's tests read: its own, and the one its build runs
// besides (a Rust build that runs Go, ordos; Go tests that run cargo, go-cargo).
export function testToolchains(suite, cfg = {}) {
  return [suite, ...(suite === 'rust' && cfg.rust?.go ? ['go'] : []), ...(suite === 'go' && cfg.go?.cargo ? ['rust'] : [])];
}
// Several toolchains' inputs together.
export function toolchainsInputs(toolchains, options) {
  const own = new Set(), found = new Set();
  for (const toolchain of toolchains) {
    const inputs = buildInputs(toolchain, options);
    for (const pattern of inputs.own) own.add(pattern);
    for (const pattern of inputs.found) found.add(pattern);
  }
  return {own: [...own].sort(), found: [...found].sort()};
}
