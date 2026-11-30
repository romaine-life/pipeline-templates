// An app's manifest, read on its pull request as at-update reads it at the release's tag
// (PIPT-72). On 2026-11-29 four releases published an at-app.json that at-update then refused
// on every PC, each with a log path's backslashes unescaped: invalid JSON for three, a path
// at-update refuses for the fourth (browser-test's `\b` is a backspace). at-update's own
// `manifest check` is that read, the install's decode and validation, so the check keeps no
// copy of its rules, and its failure is the install's error.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {appManifest} from '../input-patterns.mjs';
import {currentRepository} from '../config.mjs';
import {tool} from '../tools.mjs';

// The pinned at-update (tools.mjs), run with args.
export async function atUpdate(args) {
  const result = spawnSync(await tool('atUpdate'), args, {encoding: 'utf8'});
  if (result.error) throw result.error;
  return result;
}

// at-update's verdict on file as repository's manifest: its line when it reads it, else its
// error. A repository without one has nothing at-update installs.
export async function checkManifest({file = appManifest, repository = currentRepository(), run = atUpdate} = {}) {
  if (!fs.existsSync(file)) return {ok: true, message: `${file}: none; at-update installs nothing from ${repository}`};
  const result = await run(['manifest', 'check', file, repository]);
  return result.status === 0 ? {ok: true, message: result.stdout.trim()} : {ok: false, message: result.stderr.trim() || `at-update exited ${result.status}`};
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {ok, message} = await checkManifest();
  if (ok) console.log(message);
  else {
    console.error(message);
    console.error(`at-update refuses this ${appManifest}: every PC would fail to install its release`);
    process.exitCode = 1;
  }
}
