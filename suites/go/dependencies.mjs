import fs from 'node:fs';
import {capture, run, requirePublish} from '../lib.mjs';
import {proposeDependencies} from '../deps-pr.mjs';
import {mergeUp} from './conflicts.mjs';
import {noTakeUp, ownRequires, prefixes, takenUp} from './modules.mjs';
import {currentRepository, heldModules} from '../config.mjs';
requirePublish();
const writeToken = () => {
  if (!process.env.TOKEN) throw new Error('missing TOKEN, a Forgejo write token from actions/forgejo-token');
  return process.env.TOKEN;
};
// Fetching our modules from Forgejo, and git's credential for it and for pushing.
// A github.com name is rewritten to Forgejo; a forgejo.romaine.life one is fetched as named.
const privateModules = prefixes.map(prefix => `${prefix}*`).join(',');
const goEnv = token => ({...process.env, GOPRIVATE: privateModules, GONOSUMDB: privateModules,
  GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: `url.${process.env.GITHUB_SERVER_URL}/romaine-life/.insteadOf`,
  GIT_CONFIG_VALUE_0: 'https://github.com/romaine-life/',
  GIT_CONFIG_KEY_1: 'http.extraHeader', GIT_CONFIG_VALUE_1: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`});
// Dispatched by merge-queue with a PR whose go.mod or go.sum conflicts with the default
// branch (MERGE_UP_PR, and MERGE_UP_HEAD, the head it judged): merge it up (go/conflicts.mjs).
if (process.env.MERGE_UP_PR) {
  if (!/^\d+$/.test(process.env.MERGE_UP_PR) || !/^[0-9a-f]{40}$/.test(process.env.MERGE_UP_HEAD || '')) throw new Error('a merge-up takes MERGE_UP_PR, a number, and MERGE_UP_HEAD, its head commit');
  const token = writeToken();
  await mergeUp({number: Number(process.env.MERGE_UP_PR), head: process.env.MERGE_UP_HEAD, token, env: goEnv(token)});
  process.exit(0);
}
// A no-take-up repository takes nothing, whoever dispatched the take-up (AHT-257).
if (noTakeUp(currentRepository())) { console.log(`${currentRepository()} is no-take-up: its requirements move only by hand`); process.exit(0); }
// Otherwise a take-up: every github.com/romaine-life/ module go.mod requires, held ones aside
// (go/modules.mjs).
const text = fs.existsSync('go.mod') ? fs.readFileSync('go.mod', 'utf8') : '';
const heldSet = heldModules();
const held = ownRequires(text).filter(module => heldSet.has(module));
if (held.length) console.log(`held, not taken up: ${held.join(', ')}`);
const modules = takenUp(text, heldSet);
if (!modules.length) { console.log('go.mod requires no module of ours to take up'); process.exit(0); }
const token = writeToken();
const env = goEnv(token);
run('go', ['get', '-p', '4', ...modules.map(m => `${m}@latest`)], {env});
run('go', ['mod', 'tidy'], {env});
if (capture('git', ['diff', '--name-only', '--', 'go.mod', 'go.sum'])) {
  await proposeDependencies({files: ['go.mod', 'go.sum'], title: 'Take Go dependencies', message: `Take ${modules.join(', ')}`,
    summary: `Updated ${modules.join(', ')}.`, token, env});
}
