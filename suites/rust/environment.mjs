import fs from 'node:fs';
import path from 'node:path';
import {goPrivate} from '../go/environment.mjs';
import {kept} from '../lib.mjs';
import {tool} from '../tools.mjs';

// zig and cargo-zigbuild on PATH (tools.mjs): for a zigbuild release target, a Linux one at a glibc
// floor (rust/build.mjs). Sets them in env, and returns what it set. (A build that makes files,
// ordos's, put them on PATH too until browser-test's Linux driver, its only use of them, left the
// world for romaine-life/browser-test-driver's image, ORD-84.)
export async function makeTools(env = process.env, platform = process.platform) {
  const zig = await tool('zig'), zigbuild = await tool('cargoZigbuild'), key = pathKey(env, platform);
  const set = {[key]: [path.dirname(zig), path.dirname(zigbuild), env[key]].join(path.delimiter), CARGO_ZIGBUILD_CACHE_DIR: kept('cargo-zigbuild')};
  Object.assign(env, set);
  return set;
}

// The name env gives PATH. Windows' is `Path`, and only process.env reads it case-blind: a copy
// ({...process.env}, the group test's) answers `PATH` with undefined, and a `PATH` written beside
// `Path` is the one a child sees, so the job's whole PATH was lost and cargo not found (PIPT-106).
export function pathKey(env, platform = process.platform) {
  return platform === 'win32' ? Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH' : 'PATH';
}

// A git dependency on Forgejo (a `git+https://forgejo.romaine.life/...` source in Cargo.lock):
// Forgejo asks for a sign-in even to read, so cargo fetches it through git with the pipeline's
// token. Nothing changes for a crate whose dependencies all come from the registry.
const server = () => (process.env.GITHUB_SERVER_URL || 'https://forgejo.romaine.life').replace(/\/$/, '');
const rootLock = () => fs.existsSync('Cargo.lock') ? fs.readFileSync('Cargo.lock', 'utf8') : '';
export const forgejoGitDependency = (lock = rootLock()) => lock.includes(`source = "git+${server()}/`);

// Git settings added after the ones env already gives git (GIT_CONFIG_COUNT and its keys), so a
// caller's (the prebuild's routes to its plan repositories) are kept; one already there isn't
// added again. Returns the variables to set.
export function addGitConfig(env, pairs) {
  const count = Number(env.GIT_CONFIG_COUNT || 0), added = {};
  const has = new Set(Array.from({length: count}, (_, i) => `${env[`GIT_CONFIG_KEY_${i}`]}\0${env[`GIT_CONFIG_VALUE_${i}`]}`));
  let n = count;
  for (const [key, value] of pairs) {
    if (has.has(`${key}\0${value}`)) continue;
    has.add(`${key}\0${value}`);
    Object.assign(added, {[`GIT_CONFIG_KEY_${n}`]: key, [`GIT_CONFIG_VALUE_${n}`]: value});
    n++;
  }
  return {...added, GIT_CONFIG_COUNT: String(n)};
}

export function rustEnvironment(token = process.env.PRIVATE_GIT_TOKEN, lock = rootLock()) {
  if (!forgejoGitDependency(lock)) return {};
  if (!token) throw new Error('a Forgejo git dependency needs PRIVATE_GIT_TOKEN');
  const env = {CARGO_NET_GIT_FETCH_WITH_CLI: 'true', ...addGitConfig(process.env, [[`http.${server()}/.extraheader`,
    `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`]])};
  Object.assign(process.env, env);
  return env;
}

// A Rust build that runs Go (layout.mjs rustBuildsGo: ordos's build.rs builds its Go roles) fetches
// our Go modules as the go suite does (go/environment.mjs goPrivate): from Forgejo through git,
// never a proxy, signed in with the token. goMods is every go.mod whose requirements decide it.
// Its git settings come after the ones env already gives git, as the Cargo sign-in's do, so neither
// replaces the other. Returns the variables to set, {} when no go.mod requires a module of ours.
export function goBuildEnvironment(goMods, token = process.env.PRIVATE_GO_TOKEN || process.env.PRIVATE_GIT_TOKEN, env = process.env) {
  const settings = goPrivate(goMods, token);
  if (!settings) return {};
  return {...settings.env, ...addGitConfig(env, settings.git)};
}
