// The default suite's push run for a repository with the home-sync-push topic (PIPT-85): which
// home-sync run its pcs job asks each PC for (release/home-sync.mjs delivers it). Kept apart
// from that delivery, which waits on the PCs, since every default scope reads this.
import {matches} from '../input-patterns.mjs';

// Pages of the repository's runs read for the last delivered push, newest first.
const runPages = 4, runPage = 50;

// A push's run for a repository with the home-sync-push topic (default/ci.yml, PIPT-85): 'none' when
// no file the PCs take changed since the last delivered push, 'claude' when every one is under
// the repository's Claude config folder, else 'full'. The files the PCs take are every file, or
// those the repository's ci/home-sync.json names (`{"paths": [...]}`, globs, a leading ! taking
// files out again: at's menus, never a work machine's tree). The Claude folder is claude/, else
// setup/claude/, whichever the repository has. The last delivered push is found as runMode finds
// it; with none, every file counts.
export const homeSyncFile = 'ci/home-sync.json';
export function homeSyncPaths(text) {
  if (text === null || text === undefined) return null;
  const value = JSON.parse(text);
  if (!value || Array.isArray(value) || typeof value !== 'object' || Object.keys(value).some(key => key !== 'paths')) throw new Error(`${homeSyncFile} holds paths alone`);
  if (!Array.isArray(value.paths) || !value.paths.length || value.paths.some(p => typeof p !== 'string' || !p.replace(/^!/, ''))) throw new Error(`${homeSyncFile}: paths is a list of globs`);
  return value.paths;
}
export const takes = (file, paths) => !paths || paths.reduce((taken, glob) => glob.startsWith('!') ? taken && !matches(file, glob.slice(1)) : taken || matches(file, glob), false);
export const claudeFolder = files => ['claude/', 'setup/claude/'].find(folder => files.some(file => file.startsWith(folder))) || '';
export async function pushMode({folder, paths, sha, runId, get, diff, log = console.log}) {
  const runs = [];
  for (let page = 1; page <= runPages; page++) {
    const batch = (await get(`actions/runs?limit=${runPage}&page=${page}`))?.workflow_runs ?? [];
    runs.push(...batch);
    if (batch.length < runPage) break;
  }
  const own = runs.find(run => String(run.id) === String(runId));
  const base = own && runs.filter(run => run.id < own.id && run.workflow_id === own.workflow_id && run.event === 'push' && run.status === 'success').sort((a, b) => b.id - a.id)[0];
  if (!base) {
    log(`full run: no earlier push run of ${own?.workflow_id ?? 'this workflow'} succeeded`);
    return 'full';
  }
  const files = diff(base.commit_sha, sha).filter(file => takes(file, paths));
  if (!files.length) {
    log(`no run: no file the PCs take changed since ${base.commit_sha.slice(0, 12)}, the last delivered push`);
    return 'none';
  }
  const outside = folder ? files.filter(file => !file.startsWith(folder)) : files;
  if (outside.length) {
    log(`full run: ${outside.length} file(s) changed${folder ? ` outside ${folder}` : ''}, first ${outside[0]}, since ${base.commit_sha.slice(0, 12)}, the last delivered push`);
    return 'full';
  }
  log(`Claude config run: all ${files.length} file(s) changed since ${base.commit_sha.slice(0, 12)}, the last delivered push, are under ${folder}`);
  return 'claude';
}
