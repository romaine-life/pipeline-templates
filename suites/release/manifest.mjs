// An app's manifest, read on its pull request as at-update reads it at the release's tag
// (PIPT-72). On 2026-11-29 four releases published an at-app.json that at-update then refused
// on every PC, each with a log path's backslashes unescaped: invalid JSON for three, a path
// at-update refuses for the fourth (browser-test's `\b` is a backspace). The read is at-update's
// own: the at-app crate, which at-update parses every manifest with, built here at a tag as
// manifest-check (beside this file), so the check keeps no copy of its rules and its failure
// is the install's error. A tag stays where a release's files are pruned after ten releases,
// which left the at-update release this once downloaded gone (ORD-44).
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {appManifests} from '../input-patterns.mjs';
import {currentRepository} from '../config.mjs';
import {hash, kept, run as runCommand} from '../lib.mjs';

const crate = path.join(path.dirname(fileURLToPath(import.meta.url)), 'manifest-check');
const program = process.platform === 'win32' ? 'manifest-check.exe' : 'manifest-check';

// manifest-check, built once per source (its Cargo.toml, lock and main.rs) and kept, like the
// suites' other tools. The build takes the runner's job count (lib.mjs childEnvironment) and the
// crates through cargo's own sources (Artifact Keeper on a runner, after home-cache).
export function checker({build = runCommand} = {}) {
  const source = ['Cargo.toml', 'Cargo.lock', 'src/main.rs'].map(name => fs.readFileSync(path.join(crate, name)));
  const root = kept(`tools/manifest-check/${hash(Buffer.concat(source)).slice(0, 16)}`);
  const executable = path.join(root, program);
  if (fs.existsSync(executable)) return executable;
  const target = path.join(root, 'target');
  build('cargo', ['build', '--release', '--locked', '--manifest-path', path.join(crate, 'Cargo.toml'), '--target-dir', target]);
  const temp = `${executable}.${process.pid}`;
  fs.copyFileSync(path.join(target, 'release', program), temp);
  try { fs.renameSync(temp, executable); }
  catch (error) { fs.rmSync(temp, {force: true}); if (!fs.existsSync(executable)) throw error; }
  return executable;
}

// manifest-check run with args.
export async function manifestCheck(args) {
  const result = spawnSync(checker(), args, {encoding: 'utf8'});
  if (result.error) throw result.error;
  return result;
}

// The package manager's verdict on file as repository's manifest: its line when it reads it,
// else its error. Without a file named, it is the first of the root's package.toml, at-app.toml
// and at-app.json (SES-633, AU-11); a root with two fails, since the package manager reads the
// first alone and the other would be a second record. A repository with none has nothing the
// package manager installs. manifest-check reads a .json file as at-app.json and any other as
// TOML, which package.toml is.
export async function checkManifest({file, repository = currentRepository(), run = manifestCheck} = {}) {
  if (!file) {
    const present = appManifests.filter(name => fs.existsSync(name));
    if (present.length > 1) return {ok: false, message: `${present.join(' and ')} are both here: the package manager reads ${present[0]} alone, so remove ${present.slice(1).join(', ')}`};
    file = present[0] || appManifests.join(' or ');
  }
  if (!fs.existsSync(file)) return {ok: true, message: `${file}: none; the package manager installs nothing from ${repository}`};
  const result = await run([file, repository]);
  return result.status === 0 ? {ok: true, message: result.stdout.trim()} : {ok: false, message: result.stderr.trim() || `manifest-check exited ${result.status}`};
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {ok, message} = await checkManifest();
  if (ok) console.log(message);
  else {
    console.error(message);
    console.error('the package manager refuses this manifest: every PC would fail to install its release');
    process.exitCode = 1;
  }
}
