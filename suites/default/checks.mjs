// A repository's declared checks (PIPT-85): what only it checks, named in its ci/checks.json
// and run by the default suite on the platform each names, beside the suites' own checks. An
// entry is a command, never a script here: `{"<name>": {"run": [argv], "platform": "linux" |
// "windows"}}`. Linux checks run on the cluster runner with the repository's Node, Python and,
// with a go.mod, Go (conventions.mjs); Windows checks on upstairspc's host runner, with what that
// PC has (its identity, Git Bash, tmux). `${BASE}`, the commit the pull request is compared with,
// is the one substitution.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

export const checksFile = 'ci/checks.json';
export const platforms = {linux: 'ubuntu-latest', windows: 'windows-latest'};
const fields = ['run', 'platform'];
const name = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function parseChecks(text) {
  const value = JSON.parse(text);
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error(`${checksFile}: an object of checks by name`);
  for (const [check, entry] of Object.entries(value)) {
    if (!name.test(check)) throw new Error(`${checksFile}: ${check} is not a check name (lowercase words joined by -)`);
    if (!entry || Array.isArray(entry) || typeof entry !== 'object') throw new Error(`${checksFile}: ${check} must be an object`);
    for (const key of Object.keys(entry)) if (!fields.includes(key)) throw new Error(`${checksFile}: ${check} has unknown field ${key}`);
    if (!Object.hasOwn(platforms, entry.platform)) throw new Error(`${checksFile}: ${check}'s platform is linux or windows`);
    if (!Array.isArray(entry.run) || !entry.run.length || entry.run.some(arg => typeof arg !== 'string' || !arg)) throw new Error(`${checksFile}: ${check}'s run is its command, a list of arguments`);
    for (const arg of entry.run) for (const [token] of arg.matchAll(/\$\{[^}]*\}/g)) if (token !== '${BASE}') throw new Error(`${checksFile}: ${check} uses ${token}; \${BASE} is the one substitution`);
  }
  return value;
}

// The checks the repository declares: none without the file.
export function declaredChecks(read = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null) {
  const text = read(checksFile);
  return text === null || text === undefined ? {} : parseChecks(text);
}

// The names of the checks one platform runs.
export const onPlatform = (checks, platform) => Object.keys(checks).filter(check => checks[check].platform === platform).sort();

export function command(entry, base = process.env.BASE) {
  if (entry.run.some(arg => arg.includes('${BASE}')) && !/^[0-9a-f]{40,64}$/i.test(base || '')) throw new Error('BASE must name the exact PR base commit');
  return entry.run.map(arg => arg.replaceAll('${BASE}', base));
}

export function runCheck(check, checks = declaredChecks()) {
  const entry = checks[check];
  if (!entry) throw new Error(`${checksFile} declares no check ${check}`);
  const [file, ...args] = command(entry);
  console.log(`${check}: ${[file, ...args].join(' ')}`);
  const result = spawnSync(file, args, {stdio: 'inherit'});
  if (result.error) throw new Error(`${check}: ${file} didn't start: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${check} failed: ${file} exited ${result.status ?? result.signal}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { runCheck(process.env.CHECK); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
