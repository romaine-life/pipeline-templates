import {requirePublish} from '../lib.mjs';
import {mergeUp} from './conflicts.mjs';
import {prefixes} from './environment.mjs';
requirePublish();
// Fetching our modules from Forgejo, and git's credential for it and for pushing.
// A github.com name is rewritten to Forgejo; a forgejo.romaine.life one is fetched as named.
const privateModules = prefixes.map(prefix => `${prefix}*`).join(',');
const goEnv = token => ({...process.env, GOPRIVATE: privateModules, GONOSUMDB: privateModules,
  GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: `url.${process.env.GITHUB_SERVER_URL}/romaine-life/.insteadOf`,
  GIT_CONFIG_VALUE_0: 'https://github.com/romaine-life/',
  GIT_CONFIG_KEY_1: 'http.extraHeader', GIT_CONFIG_VALUE_1: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`});
// Dispatched by merge-queue with a PR whose go.mod or go.sum conflicts with the default
// branch (MERGE_UP_PR, and MERGE_UP_HEAD, the head it judged): merge it up (go/conflicts.mjs).
// It is the only thing this runs: a module's users take its releases from merge-queue, which
// writes each one's bump onto the default branch (MQ-8), so a run without a PR is refused.
if (!process.env.MERGE_UP_PR) throw new Error('go/dependencies.yml only merges up a PR merge-queue names (pr and head); Go take-ups were removed: merge-queue writes each bump onto the default branch (MQ-8)');
if (!/^\d+$/.test(process.env.MERGE_UP_PR) || !/^[0-9a-f]{40}$/.test(process.env.MERGE_UP_HEAD || '')) throw new Error('a merge-up takes MERGE_UP_PR, a number, and MERGE_UP_HEAD, its head commit');
if (!process.env.TOKEN) throw new Error('missing TOKEN, a Forgejo write token from actions/forgejo-token');
const token = process.env.TOKEN;
await mergeUp({number: Number(process.env.MERGE_UP_PR), head: process.env.MERGE_UP_HEAD, token, env: goEnv(token)});
