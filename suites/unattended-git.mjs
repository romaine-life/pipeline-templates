import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

// Git in a CI job never waits on anyone (ORD-46). A job signs in to Forgejo with its own token,
// as an http extraheader, so the runner PC's credential helper has nothing to give it; yet on a
// 401 git asked it, and on upstairspc Git Credential Manager (Git for Windows' system
// credential.helper) sat for an hour and a half inside tuimail run 573's cargo fetch, holding
// Cargo's package-cache lock while every build on the PC waited behind it. So each job's git
// reads a global config of the job's own: the PC's global settings, included, and then an empty
// credential.helper, which empties the helper list git built from them and the system config.
// A fetch Forgejo refuses fails at once, and one whose connection goes dead fails after a minute
// of no data (cargo's own transfers have the same 10 bytes a second floor).
//
// The setting lives in GIT_CONFIG_GLOBAL, not GIT_CONFIG_COUNT, because several suites give
// GIT_CONFIG_COUNT outright (their extraheader is key 0) and would drop a setting put there.

// The global config files git would read, in its order: $XDG_CONFIG_HOME/git/config, then
// ~/.gitconfig; or the one GIT_CONFIG_GLOBAL names already.
export function globalConfigs(env = process.env, home = os.homedir()) {
  if (env.GIT_CONFIG_GLOBAL) return [env.GIT_CONFIG_GLOBAL];
  const xdg = env.XDG_CONFIG_HOME || path.join(home, '.config');
  return [path.join(xdg, 'git', 'config'), path.join(home, '.gitconfig')];
}

// The job's global config: the PC's included (a missing one is skipped by git), then no helper.
export function unattendedConfig(includes) {
  const quoted = file => `"${file.replace(/\\/g, '/').replace(/"/g, '\\"')}"`;
  return ['# CI\'s git (pipeline-templates suites/unattended-git.mjs): the PC\'s settings, never its credential helper.',
    '[include]', ...includes.map(file => `\tpath = ${quoted(file)}`),
    '[credential]', '\thelper =', ''].join('\n');
}

// Writes the job's config into dir, and returns the variables that make the job's git use it.
export function unattendedGit(dir, env = process.env, home = os.homedir()) {
  const file = path.join(dir, 'ci-gitconfig');
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(file, unattendedConfig(globalConfigs(env, home)));
  return {GIT_CONFIG_GLOBAL: file, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_HTTP_LOW_SPEED_LIMIT: '10', GIT_HTTP_LOW_SPEED_TIME: '60'};
}

// The suite action: the job's config under its temp folder, and the variables into GITHUB_ENV
// for the rest of the job.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.env.GITHUB_ENV) throw new Error('unattended-git.mjs runs in a job: it sets git\'s variables through GITHUB_ENV');
  const set = unattendedGit(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'unattended-git'));
  fs.appendFileSync(process.env.GITHUB_ENV, Object.entries(set).map(([name, value]) => `${name}=${value}\n`).join(''));
  console.log(`git in this job: ${set.GIT_CONFIG_GLOBAL}, no credential helper, no prompts`);
}
