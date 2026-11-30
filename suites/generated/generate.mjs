import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {capture, hash, kept, run} from '../lib.mjs';
import {config, currentRepository} from '../config.mjs';

// A repository's generated files (PIPT-82): the script its Python project names (layout.mjs,
// generator) runs in the project's locked environment, from the project's folder, with GENERATED
// the empty folder it writes. What it makes is kept on the runner by a fingerprint of the project's
// files and this one, so it runs again only when they change. It runs only on its own platform:
// elsewhere there are no generated files, and this returns nothing.
const self = fs.readFileSync(fileURLToPath(import.meta.url));
const unused = 14 * 24 * 3600 * 1000;

export function fingerprint({project, script}, read = file => fs.readFileSync(file)) {
  const files = capture('git', ['ls-files', '-z', '--', project]).split('\0').filter(Boolean).sort();
  return hash(JSON.stringify({version: 1, suite: hash(self), project, script, platform: process.platform,
    files: files.map(file => [file, hash(read(file))])}));
}

export function generate(cfg = config()) {
  const found = cfg.generate;
  if (!found || (found.runner === 'windows-latest') !== (process.platform === 'win32')) return undefined;
  const root = kept(`generated/${currentRepository().replace(/[^\w.-]/g, '-')}`), dir = path.join(root, fingerprint(found));
  if (fs.existsSync(dir)) console.log(`Generated files: kept, ${dir}`);
  else {
    const temp = `${dir}.${process.pid}`;
    fs.rmSync(temp, {recursive: true, force: true});
    fs.mkdirSync(temp);
    try {
      run('uv', ['run', '--frozen', 'python', '-I', '-X', 'utf8', found.script], {cwd: found.project, env: {GENERATED: temp, UV_CACHE_DIR: kept('uv')}});
      // Another job of the repository may have made the same files meanwhile.
      try { fs.renameSync(temp, dir); } catch (error) { if (!fs.existsSync(dir)) throw error; }
    } finally { fs.rmSync(temp, {recursive: true, force: true}); }
  }
  const now = new Date();
  fs.utimesSync(dir, now, now);
  // What no run has used for two weeks goes, a run that stopped partway included.
  for (const entry of fs.readdirSync(root)) {
    const old = path.join(root, entry);
    try { if (old !== dir && fs.statSync(old).mtimeMs < now - unused) fs.rmSync(old, {recursive: true, force: true}); } catch { /* in use */ }
  }
  return dir;
}
