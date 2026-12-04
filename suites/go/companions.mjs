// A pull request's upstream companions (../companions.mjs) cloned at their heads, and the go.work
// go/test.mjs builds in: the checkout's module with every companion module its go.mod requires.
import fs from 'node:fs';
import path from 'node:path';
import {capture} from '../lib.mjs';
import {companionsDir, parseCompanions} from '../companions.mjs';
import {cloneRepositories, fetchAccess, renderWork, workspaceDir} from './group.mjs';
import {parseGoMod} from './modules.mjs';

const cloneOf = (clones, repo) => path.join(clones, workspaceDir, ...repo.split('/'));

// Each companion at its head, in the clones folder, fetched with the job's read token; url and env
// stand in for Forgejo's (fetchAccess) in a test.
export async function cloneCompanions(list, {clones = companionsDir(), token, url, env} = {}) {
  if (!url) {
    if (!token) throw new Error('cloning the companions needs the job\'s read token (actions/forgejo-token)');
    ({url, env} = fetchAccess({...process.env, TOKEN: token}));
  }
  await cloneRepositories(list.map(({repo, sha}) => ({repo, sha})), {root: clones, url, env});
  return list.map(companion => ({...companion, dir: cloneOf(clones, companion.repo)}));
}
export const trackedFiles = dir => capture('git', ['-C', dir, 'ls-files', '-z']).split('\0').filter(Boolean);
export const named = (files, name) => files.filter(file => path.posix.basename(file) === name).sort();

// The companion modules a go.mod builds with: each one it requires, and each those require in
// turn. modules are every companion's ({path, dir, goMod}); the result keeps their order.
export function companionModules(goMod, modules) {
  const wanted = new Set(parseGoMod(goMod).requires), chosen = new Set();
  for (let grew = true; grew;) {
    grew = false;
    for (const module of modules) if (wanted.has(module.path) && !chosen.has(module)) {
      chosen.add(module);
      for (const required of parseGoMod(module.goMod).requires) wanted.add(required);
      grew = true;
    }
  }
  return modules.filter(module => chosen.has(module));
}

// The go.work the test builds in (its path, for GOWORK), holding the checkout's module and the
// companion modules it requires; null, and no clone, without companions or when it requires none.
export async function goCompanions({list = parseCompanions(), clones = companionsDir(), token = process.env.PRIVATE_GO_TOKEN, url, env, root = '.'} = {}) {
  if (!list.length) return null;
  const cloned = await cloneCompanions(list, {clones, token, url, env});
  const modules = cloned.flatMap(companion => named(trackedFiles(companion.dir), 'go.mod').map(file => {
    const goMod = fs.readFileSync(path.join(companion.dir, file), 'utf8');
    return {path: parseGoMod(goMod).module, dir: path.join(companion.dir, path.posix.dirname(file)), goMod, repo: companion.repo};
  }));
  const own = {dir: path.resolve(root), goMod: fs.readFileSync(path.join(root, 'go.mod'), 'utf8')};
  const used = companionModules(own.goMod, modules);
  if (!used.length) { console.log('go.mod requires no companion module'); return null; }
  const work = renderWork([own, ...used].map(module => ({...module, dir: path.relative(clones, module.dir) || '.'})));
  const file = path.join(clones, 'go.work');
  fs.writeFileSync(file, work);
  console.log(`built with ${used.map(module => `${module.path} (${module.repo})`).join(', ')}\n${work}`);
  return file;
}
