// A Go fork's source (PIPT-83): upstream's module at the release the fork is built on, with
// the repository's patches applied, in upstream/, which a build in its .goreleaser.yaml builds
// from (`dir: upstream`). release/upstream.json names the module and the folders of patches,
// applied in that order, each folder's *.patch by name; the root VERSION, the fork's version
// file (version-from-manifest), is the release it is built on. nelsong6/forgejo-runner's Windows
// runner is code.forgejo.org/forgejo/runner at v13.2.1 with windows/patches/ and then patches/.
//
// The module comes from the home Go proxy as its zip, which, unlike a source archive, holds no
// symlinks, which Windows can't make without a privilege. Run before setup-go: it says which
// go.mod names the Go the release builds with (go-mod), upstream's when there is one.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {unzipSync} from 'fflate';
import {hash, kept, output, run, safePath, tracked} from '../lib.mjs';

export const upstreamFile = 'release/upstream.json';
export const upstreamDir = 'upstream';
export const goProxy = 'https://artifacts.home.romaine.life/go/go';

// A module path, without the /vN suffix its major version adds (modulePath).
const modulePattern = /^[a-z0-9.-]+\.[a-z]{2,}(\/[\w.~-]+)+$/i;
// The settings, from release/upstream.json's text and the VERSION file's.
export function readUpstream(text, versionText) {
  let value;
  try { value = JSON.parse(text); } catch (error) { throw new Error(`${upstreamFile}: ${error.message}`); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${upstreamFile} is an object: {"module": ..., "patches": [...]}`);
  for (const key of Object.keys(value)) if (!['module', 'patches'].includes(key)) throw new Error(`${upstreamFile}: unknown field ${key}`);
  if (typeof value.module !== 'string' || !modulePattern.test(value.module) || /\/v\d+$/.test(value.module)) throw new Error(`${upstreamFile}: module is upstream's Go module path, without the /vN its major version adds`);
  const patches = value.patches ?? [];
  if (!Array.isArray(patches) || new Set(patches).size !== patches.length) throw new Error(`${upstreamFile}: patches is a list of folders, each once`);
  for (const folder of patches) safePath(folder);
  const version = (versionText ?? '').split(/\r?\n/)[0].trim();
  if (!/^v\d+\.\d+\.\d+$/.test(version)) throw new Error(`VERSION names the upstream release the fork is built on, alone on its first line (v13.2.1), not ${JSON.stringify(version)}`);
  return {module: modulePath(value.module, version), version, patches};
}
// Go's rule for a major version from 2 on: the module path ends in /vN.
export function modulePath(module, version) {
  const major = Number(version.match(/^v(\d+)\./)[1]);
  return major >= 2 ? `${module}/v${major}` : module;
}
// The proxy's escaped form of a path: each capital as ! and its lower case.
export const escaped = text => text.replace(/[A-Z]/g, letter => `!${letter.toLowerCase()}`);
export const zipURL = ({module, version}, proxy = goProxy) => `${proxy}/${escaped(module)}/@v/${escaped(version)}.zip`;

// A module zip's files, under its one `<module>@<version>/` folder, by their path in the module.
export function moduleFiles(bytes, {module, version}) {
  const prefix = `${module}@${version}/`, files = {};
  for (const [name, data] of Object.entries(unzipSync(bytes))) {
    if (name.endsWith('/')) continue;
    if (!name.startsWith(prefix)) throw new Error(`${name} is outside the module's ${prefix}`);
    const relative = name.slice(prefix.length);
    if (!relative || relative.startsWith('/') || relative.includes('\\') || relative.includes(':') || relative.split('/').includes('..')) throw new Error(`the module zip holds an unsafe path: ${name}`);
    files[relative] = data;
  }
  if (!files['go.mod']) throw new Error(`${module}@${version}'s zip holds no go.mod`);
  return files;
}
// The patches, in order: each folder's *.patch, by name.
export function patchFiles(folders, list = folder => fs.readdirSync(folder)) {
  return folders.flatMap(folder => {
    const names = list(folder).filter(name => name.endsWith('.patch')).sort();
    if (!names.length) throw new Error(`${upstreamFile}: ${folder} holds no .patch`);
    return names.map(name => `${folder}/${name}`);
  });
}

async function download(url) {
  const file = path.join(kept('go-upstream'), `${hash(url)}.zip`);
  if (fs.existsSync(file)) return fs.readFileSync(file);
  const response = await fetch(url, {signal: AbortSignal.timeout(300000), redirect: 'follow'});
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const temp = `${file}.${process.pid}`;
  fs.writeFileSync(temp, bytes);
  try { fs.renameSync(temp, file); } catch (error) { fs.rmSync(temp, {force: true}); if (!fs.existsSync(file)) throw error; }
  return bytes;
}

// upstream/ made afresh from the module and the patches; the go.mod setup-go reads.
export async function prepareUpstream({read = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null, files = tracked, get = download, log = console.log} = {}) {
  const text = read(upstreamFile);
  if (text === null) return 'go.mod';
  if (files().some(file => file === upstreamDir || file.startsWith(`${upstreamDir}/`))) throw new Error(`${upstreamDir}/ is where ${upstreamFile}'s module is unpacked: the repository can't track files there`);
  const source = readUpstream(text, read('VERSION'));
  const zip = moduleFiles(await get(zipURL(source)), source);
  fs.rmSync(upstreamDir, {recursive: true, force: true});
  for (const [relative, data] of Object.entries(zip)) {
    const file = path.join(upstreamDir, relative);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, data);
  }
  log(`${source.module}@${source.version} in ${upstreamDir}/`);
  // git applies each patch as a plain patch tool in upstream/, outside the repository, whose
  // attributes and line-ending settings would rewrite upstream's files (a Windows checkout's
  // core.autocrlf): the source builds byte for byte as upstream's, on Linux and Windows.
  const root = path.resolve(upstreamDir), env = {GIT_CEILING_DIRECTORIES: path.dirname(root)};
  for (const patch of patchFiles(source.patches)) {
    try { run('git', ['-c', 'core.autocrlf=false', 'apply', '--whitespace=nowarn', path.resolve(patch)], {cwd: root, env}); }
    catch { throw new Error(`${patch} no longer applies to ${source.module}@${source.version}: port it, or drop it if upstream fixed what it fixes`); }
    log(`applied ${patch}`);
  }
  return `${upstreamDir}/go.mod`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) output('go-mod', await prepareUpstream());
