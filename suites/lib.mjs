import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
import {waitingFetch} from '../actions/waiting-fetch.js';

export const suites = path.dirname(fileURLToPath(import.meta.url));
export const templates = path.dirname(suites);
// The pipeline-templates commit these suites are: the one a released package was published
// from (its package.json's gitHead, packages.mjs), else this checkout's HEAD. A check's
// fingerprint names it, and a suite's later jobs check it out (suite-sha).
export function suiteCommit(root = templates) {
  const manifest = path.join(root, 'package.json');
  const published = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, 'utf8')).gitHead : undefined;
  if (published === undefined) return capture('git', ['-C', root, 'rev-parse', 'HEAD']);
  if (!/^[0-9a-f]{40,64}$/.test(published)) throw new Error(`${manifest}: gitHead ${published} is not a commit`);
  return published;
}
// How many jobs each build tool runs at once is the runner's (PIPT-118): its envs set these on
// nelsonpc, Nelson's gaming PC, to 4 (nelsong6/forgejo-runner, NFR-3), and upstairspc's and the
// cluster's set none, so their builds use every core the job sees. Outside CI (pull-request check
// on a PC) each is 4 unless the environment says otherwise.
export const parallelism = ['GOMAXPROCS', 'CARGO_BUILD_JOBS', 'CMAKE_BUILD_PARALLEL_LEVEL', 'DOTNET_PROCESSOR_COUNT', 'UV_CONCURRENT_BUILDS', 'OMP_NUM_THREADS', 'OPENBLAS_NUM_THREADS'];
// A child's environment: this process's, the caller's additions, and outside CI every build tool held to 4 jobs.
export function childEnvironment(env = {}) {
  const child = {...process.env, ...env};
  if (!process.env.GITHUB_ACTIONS) for (const name of parallelism) child[name] ??= '4';
  return child;
}
// The job count for a tool that takes it as an argument (cmake --parallel, ctest, vcpkg): the
// runner's, as CMAKE_BUILD_PARALLEL_LEVEL says it, else every core.
export const buildJobs = (env = childEnvironment()) => env.CMAKE_BUILD_PARALLEL_LEVEL || String(os.availableParallelism());
export function run(command, args = [], options = {}) {
  const result = spawnSync(command, args, {stdio: 'inherit', ...options, env: childEnvironment(options.env)});
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited ${result.status}`);
  return options.encoding ? result.stdout.trim() : undefined;
}
export const capture = (command, args, options = {}) => run(command, args, {stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', ...options});
// The repository a check runs for: CI's, else the origin remote's owner/name.
export function currentRepository() {
  if (process.env.CI_REPOSITORY) return process.env.CI_REPOSITORY;
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  const url = capture('git', ['remote', 'get-url', 'origin']).replace(/\.git$/, '');
  return url.split(/[/:]/).slice(-2).join('/');
}
export const tracked = () => capture('git', ['ls-files', '-z']).split('\0').filter(Boolean);
export const readJSON = file => JSON.parse(fs.readFileSync(file, 'utf8'));
export function output(name, value) {
  if (/\r|\n/.test(String(value))) throw new Error(`multiline output: ${name}`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  else console.log(`${name}=${value}`);
}
// Caches stay off a Windows PC's system drive (PIPT-47): CI_CACHE_ROOT, which home-sync's state
// sets, else a runner's in D:\agents\ci\cache and a local run's (pull-request check) in
// D:\agents\ci-suites when the PC has a D: drive, under D:\agents with the other tool folders
// rather than at the drive's root (SES-291).
export function cacheRoot() {
  if (process.env.CI_CACHE_ROOT) return path.resolve(process.env.CI_CACHE_ROOT);
  if (process.platform === 'win32' && process.env.GITHUB_ACTIONS) return path.resolve('D:/agents/ci/cache');
  // A local run on a PC that is a Windows runner uses the runner's own caches, so a check or a
  // build there starts from CI's warm copies (PIPT-126; kb no-world-build-before-handover: "it
  // should use a warm cache every time"); elsewhere, its own.
  if (process.platform === 'win32' && !process.env.RUNNER_TOOL_CACHE && fs.existsSync('D:/agents/ci/cache')) return path.resolve('D:/agents/ci/cache');
  if (process.platform === 'win32' && !process.env.RUNNER_TOOL_CACHE && fs.existsSync('D:/')) return path.resolve('D:/agents/ci-suites');
  return path.resolve(process.env.RUNNER_TOOL_CACHE || path.join(os.homedir(), '.cache'), 'ci-suites');
}
export function kept(name) {
  const dir = path.join(cacheRoot(), name);
  fs.mkdirSync(dir, {recursive: true});
  return dir;
}
export async function request(url, {token = process.env.TOKEN, method = 'GET', body, headers = {}, allow404 = false, text = false} = {}) {
  if (!token) throw new Error('missing API token');
  const response = await waitingFetch(url, {method, headers: {Authorization: `token ${token}`, ...headers}, body,
    timeout: 30000});
  if (allow404 && response.status === 404) return null;
  if (!response.ok) {
    let message='';try {const error=await response.json();if(typeof error.message==='string')message=`: ${error.message.slice(0,500)}`;}catch {}
    throw new Error(`${method} ${new URL(url).pathname}: HTTP ${response.status}${message}`);
  }
  const value=await response.text();
  return text ? value : value ? JSON.parse(value) : null;
}
export const api = () => `${process.env.GITHUB_SERVER_URL}/api/v1/repos/${process.env.GITHUB_REPOSITORY}`;
export const post = (url, body, options = {}) => request(url, {...options, method: 'POST',
  headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
export function publishEvent(event = process.env.GITHUB_EVENT_NAME, ref = process.env.GITHUB_REF, branch = process.env.DEFAULT_BRANCH) {
  return ['push', 'workflow_dispatch'].includes(event) && ref === `refs/heads/${branch}`;
}
export function requirePublish() {
  if (!publishEvent()) throw new Error('publishing requires push/dispatch of the default branch');
}
export function safePath(value) {
  if (typeof value !== 'string' || !value || value.includes('\\') || value.includes(':') || value.startsWith('/') || value.split('/').includes('..')) {
    throw new Error(`expected repository-relative path: ${value}`);
  }
  return value;
}
export const hash = value => crypto.createHash('sha256').update(value).digest('hex');
