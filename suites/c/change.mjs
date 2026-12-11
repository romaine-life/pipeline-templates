// A C world member's change (ORD-1064; kb pr-sets-every-layer, c-world-component-artifacts). A
// world member's pull requests are opened by anvil, one change of one or more pull requests
// (POST /changes), and the change is the set: each of its pull requests is built with the
// change's others applied, as the set would land. The scope job asks anvil for the change holding
// the pull request (GET /changes?pr=, which answers the job's read token), and each other
// component pull request of it is a companion at its head (companions.mjs's shape), which
// c/uses.mjs overlays with Ammon's --with in place of that component's artifact on the world's
// list. The root's pull request (role root, ix/ix's list moving) is none: it only follows the
// change's components into the pool.
//
// anvil opens every pull request of a change before it records the change, so a pull request
// anvil opened that it doesn't hold yet is asked about again, as is anvil not answering, until
// wait runs out; then the job fails, since built alone it would fail for the wrong reason. A pull
// request anvil didn't open is asked about once, and one no change holds fails at once, naming
// the route: a world change lands only through anvil, so a pull request opened by hand (Nelson's
// own too) is never merged, and its check built and tested for nothing; anvil's own pull request
// of the same branch was then built again (15 such on 2026-12-11; ORD-1105, kb
// release-forward-only-nothing-twice).
import {request} from '../lib.mjs';
import {server} from '../companions.mjs';
import {worldComponent} from './list.mjs';

// anvil, and its Forgejo user under either name (release/prior-build.mjs names them too; that
// module isn't imported here, since the scope job's code mustn't reach the release's writes).
export const anvil = 'https://anvil.home.romaine.life';
const isAnvilUser = login => login === 'merge-queue' || login === 'anvil';

const commit = /^[0-9a-f]{40,64}$/;

// The change's other component pull requests ([{repo, number, sha}], sorted by repository), or none
// when no change holds the pull request. get is lib.mjs request's shape; sleep(ms) waits.
export async function readChange({repo, number, token, get = request, base = server(), anvilBase = anvil, wait = 120000,
  every = 5000, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), now = Date.now, log = console.log}) {
  if (!worldComponent(repo)) return [];
  if (!token) throw new Error("a pull request's change is read with the job's read token (actions/forgejo-token)");
  const api = name => `${base}/api/v1/repos/${name}`;
  const pull = await get(`${api(repo)}/pulls/${number}`, {token});
  const byAnvil = isAnvilUser(pull?.user?.login), id = `${repo}#${number}`;
  const url = `${anvilBase}/changes?pr=${encodeURIComponent(id)}`, until = now() + wait;
  let change;
  for (;;) {
    let failed = null;
    try { change = await get(url, {token, allow404: true}); } catch (error) { failed = error; }
    if (change) break;
    if (!byAnvil) throw new Error(`${id} was opened by ${pull?.user?.login || 'someone'}, not anvil, and ${failed
      ? `anvil didn't answer which change holds it (${failed.message})`
      : 'no anvil change holds it'}: a world member's change lands only through anvil, so this pull request is never merged and isn't built. Send the branch to anvil instead (\`pull-request create --change\`, or POST ${anvilBase}/changes), and close this one`);
    if (now() >= until) throw new Error(failed
      ? `anvil opened ${id}, and didn't answer which change holds it: ${failed.message}`
      : `anvil opened ${id}, and holds it in no change after ${Math.round(wait / 1000)}s`);
    log(failed ? `anvil didn't answer for ${id} (${failed.message}); asking again` : `anvil doesn't hold ${id} yet (it records a change once every pull request is open); asking again`);
    await sleep(every);
  }
  if (!change) {
    log(`${id} is in no anvil change`);
    return [];
  }
  const companions = [];
  for (const part of change.prs || []) {
    if (part.role !== 'component' || part.repo.toLowerCase() === repo.toLowerCase()) continue;
    const other = await get(`${api(part.repo)}/pulls/${part.number}`, {token});
    if (!commit.test(other?.head?.sha || '')) throw new Error(`${part.repo}#${part.number}: no head commit`);
    if (other.state !== 'open') { log(`anvil change ${change.id}'s ${part.repo}#${part.number} is ${other.merged ? 'merged' : 'closed'}: not a companion`); continue; }
    companions.push({repo: part.repo, number: part.number, sha: other.head.sha});
    log(`anvil change ${change.id} holds ${part.repo}#${part.number}, at ${other.head.sha.slice(0, 12)}: a companion`);
  }
  return companions.sort((a, b) => a.repo.localeCompare(b.repo));
}

// The companions from Forgejo's dependencies and from anvil's change, as one list: a repository in
// both must name the same pull request, since a set holds one pull request per repository.
export function mergeCompanions(linked, changed) {
  const all = new Map(linked.map(entry => [entry.repo.toLowerCase(), entry]));
  for (const entry of changed) {
    const had = all.get(entry.repo.toLowerCase());
    if (had && had.number !== entry.number) throw new Error(`${had.repo}#${had.number} and ${entry.repo}#${entry.number} are both in the set: a set holds one pull request per repository`);
    all.set(entry.repo.toLowerCase(), entry);
  }
  return [...all.values()].sort((a, b) => a.repo.localeCompare(b.repo));
}
