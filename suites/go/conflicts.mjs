// A pull request whose go.mod or go.sum conflicts with the default branch, merged up to it
// (PIPT-66, MQ-3). Two branches that each took a newer version of the same module, a PR that
// needs a module's new release and the bump merge-queue wrote onto the default branch for it
// (MQ-8), change the same go.mod and go.sum lines, so Forgejo can't update the PR and merge-queue
// would stop it. merge-queue dispatches this instead (go/dependencies.yml with the PR's
// number and head): it merges the default branch into the PR's branch, keeps each module
// at the newer of the two versions, runs go mod tidy, and pushes the merge, a new head
// merge-queue carries on with. A conflict it can't settle (one in another file, or in
// go.mod lines other than require, go and toolchain) is written to the head as a failed
// `go.mod merge` status, which merge-queue reports as the conflict.
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {api, capture, post, request, run} from '../lib.mjs';

export const statusContext = 'go.mod merge';
const identity = ['-c', 'user.name=forgejo-actions', '-c', 'user.email=forgejo-actions@noreply.romaine.life'];

// A module version's order (semver, which pseudo-versions follow): <0, 0 or >0.
export function compareVersions(a, b) {
  const parse = v => {
    const m = /^v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(v);
    if (!m) throw new Error(`not a module version: ${v}`);
    return {core: m.slice(1, 4).map(Number), pre: m[4] ? m[4].split('.') : []};
  };
  const x = parse(a), y = parse(b);
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] - y.core[i];
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i], pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    if (p === q) continue;
    if (pn && qn) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return x.pre.length - y.pre.length;
}

// A go or toolchain directive's order: 1.21 < 1.21rc1 < 1.21.0 < 1.21.1, go1.x alike.
export function compareGo(a, b) {
  const parse = v => {
    const m = /^(?:go)?(\d+)\.(\d+)(?:\.(\d+)|(beta|rc)(\d+))?$/.exec(v);
    if (!m) throw new Error(`not a Go version: ${v}`);
    const rank = m[3] !== undefined ? 3 : m[4] === 'rc' ? 2 : m[4] === 'beta' ? 1 : 0;
    return [Number(m[1]), Number(m[2]), rank, Number(m[3] ?? m[5] ?? 0)];
  };
  const x = parse(a), y = parse(b);
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

// What go.mod says that a merge-up reads: the module, go, toolchain, each requirement's
// version, and every other directive's lines (replace, exclude, retract, tool, godebug,
// ignore) as written, comments dropped.
export function readGoMod(text = '') {
  const mod = {module: null, go: null, toolchain: null, requires: new Map(), other: []};
  let block = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\/\/.*$/, '').trim();
    if (!line) continue;
    if (block) {
      if (line === ')') block = null;
      else take(block, line);
      continue;
    }
    const open = /^(\w+)\s*\($/.exec(line);
    if (open) { block = open[1]; continue; }
    const [verb, ...rest] = line.split(/\s+/);
    take(verb, rest.join(' '));
  }
  return mod;
  function take(verb, args) {
    const value = args.replace(/^"|"$/g, '');
    if (verb === 'module') mod.module = value;
    else if (verb === 'go') mod.go = value;
    else if (verb === 'toolchain') mod.toolchain = value;
    else if (verb === 'require') {
      const [path, version] = args.split(/\s+/);
      mod.requires.set(path.replace(/^"|"$/g, ''), version);
    } else mod.other.push(`${verb} ${args}`);
  }
}

// How to settle a conflicted go.mod from the merge base's, the PR's (ours) and the default
// branch's (theirs): `go mod edit` flags applied to theirs, so every module is at the newer
// of the two versions, what only the PR added or dropped is added or dropped, and go and
// toolchain are the newer. Or why it can't be settled.
export function settleGoMod(baseText, oursText, theirsText) {
  const base = readGoMod(baseText), ours = readGoMod(oursText), theirs = readGoMod(theirsText);
  if (ours.module !== theirs.module) return {error: `go.mod names module ${ours.module} here and ${theirs.module} on the default branch`};
  const same = (a, b) => JSON.stringify(a.other) === JSON.stringify(b.other);
  if (!same(ours, base) && !same(ours, theirs)) return {error: "the PR changes go.mod lines other than require, go and toolchain, which a merge-up doesn't settle"};
  const edits = [];
  for (const [path, version] of ours.requires) {
    if (base.requires.get(path) === version) continue;
    const other = theirs.requires.get(path);
    if (!other || compareVersions(version, other) > 0) edits.push(`-require=${path}@${version}`);
  }
  for (const [path, version] of base.requires) {
    if (!ours.requires.has(path) && theirs.requires.get(path) === version) edits.push(`-droprequire=${path}`);
  }
  for (const directive of ['go', 'toolchain']) {
    const mine = ours[directive];
    if (!mine || mine === base[directive]) continue;
    if (!theirs[directive] || compareGo(mine, theirs[directive]) > 0) edits.push(`-${directive}=${mine}`);
  }
  return {edits};
}

// go.sum's lines from both sides, once each: go mod tidy then drops the ones no longer needed.
export function unionGoSum(...texts) {
  return [...new Set(texts.flatMap(text => (text || '').split(/\r?\n/)).filter(Boolean))].sort().join('\n') + '\n';
}

// A file's text at a commit, or '' where the commit has none.
function show(git, rev, file) {
  const result = git(['show', `${rev}:${file}`], {allowFail: true});
  return result.status === 0 ? result.stdout : '';
}

function defaultGit(env) {
  return (args, {allowFail = false} = {}) => {
    const result = spawnSync('git', args, {encoding: 'utf8', env, maxBuffer: 64 << 20});
    if (result.error) throw result.error;
    if (!allowFail && result.status !== 0) throw new Error(`git ${args[0]} exited ${result.status}: ${result.stderr.trim()}`);
    return result;
  };
}

// Merges the default branch into PR number's branch, settling go.mod and go.sum, and pushes
// the merge. head is the head merge-queue judged: a PR that has moved since, or closed, is
// left to its own events.
export async function mergeUp({number, head, token, env},
  {call = request, send = post, git = defaultGit(env), go = (args) => run('go', args, {env}), write = fs.writeFileSync} = {}) {
  const pr = await call(`${api()}/pulls/${number}`, {token});
  if (pr.state !== 'open' || pr.head.sha !== head) {
    console.log(`#${number} is ${pr.state} at ${pr.head.sha}, not open at ${head}: nothing to merge up`);
    return 'moved';
  }
  const fail = async description => {
    const target = `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_NUMBER}`;
    await send(`${api()}/statuses/${head}`, {state: 'failure', context: statusContext, description: description.slice(0, 255), target_url: target}, {token});
    console.log(`#${number}: ${description}`);
    return 'failed';
  };
  try {
    if (pr.head.repo_id !== pr.base.repo_id) return await fail("its branch is in another repository, which a merge-up doesn't push to");
    const branch = pr.head.ref, base = pr.base.ref;
    const shallow = git(['rev-parse', '--is-shallow-repository']).stdout.trim() === 'true';
    git(['fetch', '--no-tags', ...(shallow ? ['--unshallow'] : []), 'origin',
      `+refs/heads/${base}:refs/remotes/origin/${base}`, `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
    git(['checkout', '-B', 'merge-up', `origin/${branch}`]);
    if (git(['rev-parse', 'HEAD']).stdout.trim() !== head) {
      console.log(`#${number}'s branch moved past ${head}: nothing to merge up`);
      return 'moved';
    }
    const merged = git([...identity, 'merge', '--no-ff', '--no-commit', `origin/${base}`], {allowFail: true});
    if (merged.status > 1) throw new Error(`git merge exited ${merged.status}: ${merged.stderr.trim()}`);
    const conflicted = git(['diff', '--name-only', '--diff-filter=U']).stdout.split('\n').filter(Boolean);
    const others = conflicted.filter(file => file !== 'go.mod' && file !== 'go.sum');
    if (others.length) {
      git(['merge', '--abort'], {allowFail: true});
      return await fail(`conflicts in ${others.join(', ')} too, not only go.mod and go.sum`);
    }
    if (conflicted.includes('go.mod')) {
      const ancestor = git(['merge-base', 'HEAD', 'MERGE_HEAD']).stdout.trim();
      const theirs = show(git, 'MERGE_HEAD', 'go.mod');
      const settled = settleGoMod(show(git, ancestor, 'go.mod'), show(git, 'HEAD', 'go.mod'), theirs);
      if (settled.error) {
        git(['merge', '--abort'], {allowFail: true});
        return await fail(settled.error);
      }
      write('go.mod', theirs);
      if (settled.edits.length) go(['mod', 'edit', ...settled.edits]);
    }
    if (conflicted.includes('go.sum')) write('go.sum', unionGoSum(show(git, 'HEAD', 'go.sum'), show(git, 'MERGE_HEAD', 'go.sum')));
    if (conflicted.length) {
      go(['mod', 'tidy']);
      git(['add', '--', 'go.mod', ...(fs.existsSync('go.sum') ? ['go.sum'] : [])]);
    }
    git([...identity, 'commit', '--no-edit']);
    const pushed = git(['push', 'origin', `HEAD:refs/heads/${branch}`], {allowFail: true});
    if (pushed.status !== 0) {
      const now = await call(`${api()}/pulls/${number}`, {token});
      if (now.head.sha !== head || now.state !== 'open') {
        console.log(`#${number} moved while merging up: its own events bring the next look`);
        return 'moved';
      }
      throw new Error(`git push exited ${pushed.status}: ${pushed.stderr.trim()}`);
    }
    console.log(`#${number}: merged ${base} into ${branch}${conflicted.length ? `, settling ${conflicted.join(' and ')}` : ''}`);
    return 'merged';
  } catch (error) {
    await fail(`the merge-up failed: ${error.message}`);
    throw error;
  }
}
