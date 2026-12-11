import test from 'node:test';
import assert from 'node:assert/strict';
import {mergeCompanions, readChange} from '../c/change.mjs';

const sha = n => String(n).repeat(40).slice(0, 40);
const base = 'https://forgejo.example', anvilBase = 'https://anvil.example';

// A fake get (lib.mjs request's shape): pulls[`owner/name#n`] is Forgejo's pull request, changes a
// list of anvil's answers for ?pr= in turn (the last kept): a change, null (404) or an Error.
function fake({pulls = {}, changes = []}) {
  const asked = [];
  const get = async (url, {token, allow404} = {}) => {
    assert.equal(token, 'read');
    asked.push(url);
    if (url.startsWith(anvilBase)) {
      assert.equal(allow404, true);
      const answer = changes.length > 1 ? changes.shift() : changes[0];
      if (answer instanceof Error) throw answer;
      return answer ?? null;
    }
    const match = url.match(/\/api\/v1\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/);
    const pull = match && pulls[`${match[1]}#${match[2]}`];
    if (!pull) throw new Error(`GET ${url}: HTTP 404`);
    return pull;
  };
  return {get, asked};
}
const pull = (login, head, state = 'open', merged = false) => ({user: {login}, head: {sha: head}, state, merged});
const change5 = {id: 5, root: 'ix/ix', prs: [
  {repo: 'ix/entry', number: 38, branch: 'b', role: 'component'},
  {repo: 'ix/sessions', number: 336, branch: 'c', role: 'component'},
  {repo: 'ix/ix', number: 900, branch: 'anvil/change-5', role: 'root'},
]};
const options = (get, extra = {}) => ({repo: 'ix/entry', number: 38, token: 'read', get, base, anvilBase, log: () => {}, sleep: async () => {}, ...extra});

test("a world member's pull request builds with its anvil change's other component pull requests, at their heads", async () => {
  const {get, asked} = fake({pulls: {'ix/entry#38': pull('merge-queue', sha(1)), 'ix/sessions#336': pull('merge-queue', sha(2))}, changes: [change5]});
  assert.deepEqual(await readChange(options(get)), [{repo: 'ix/sessions', number: 336, sha: sha(2)}]);
  assert.ok(asked.includes(`${anvilBase}/changes?pr=ix%2Fentry%2338`));
  // The root's pull request is no companion, and its pull request isn't read.
  assert.ok(!asked.some(url => url.includes('/ix/ix/')));
});

test('a closed or merged part of the change is no companion', async () => {
  const {get} = fake({pulls: {'ix/entry#38': pull('anvil', sha(1)), 'ix/sessions#336': pull('merge-queue', sha(2), 'closed', true)}, changes: [change5]});
  assert.deepEqual(await readChange(options(get)), []);
});

test("a pull request anvil opened is asked about again until anvil records its change, or not answering, then fails", async () => {
  let {get} = fake({pulls: {'ix/entry#38': pull('merge-queue', sha(1)), 'ix/sessions#336': pull('merge-queue', sha(2))},
    changes: [null, new Error('GET /changes: HTTP 502'), change5]});
  let slept = 0;
  assert.deepEqual(await readChange(options(get, {sleep: async () => { slept++; }})), [{repo: 'ix/sessions', number: 336, sha: sha(2)}]);
  assert.equal(slept, 2);
  let clock = 0;
  ({get} = fake({pulls: {'ix/entry#38': pull('merge-queue', sha(1))}, changes: [null]}));
  await assert.rejects(readChange(options(get, {wait: 10000, every: 5000, now: () => clock, sleep: async ms => { clock += ms; }})),
    /anvil opened ix\/entry#38, and holds it in no change after 10s/);
  clock = 0;
  ({get} = fake({pulls: {'ix/entry#38': pull('merge-queue', sha(1))}, changes: [new Error('GET /changes: HTTP 503')]}));
  await assert.rejects(readChange(options(get, {wait: 10000, now: () => clock, sleep: async ms => { clock += ms; }})),
    /anvil opened ix\/entry#38, and didn't answer which change holds it: GET \/changes: HTTP 503/);
});

test("a pull request anvil didn't open fails at once unless a change holds it, naming anvil's route", async () => {
  let {get, asked} = fake({pulls: {'ix/entry#38': pull('nelson', sha(1))}, changes: [null]});
  await assert.rejects(readChange(options(get, {sleep: async () => assert.fail('waited')})),
    /ix\/entry#38 was opened by nelson, not anvil, and no anvil change holds it: .*pull-request create --change/);
  assert.equal(asked.filter(url => url.startsWith(anvilBase)).length, 1);
  ({get} = fake({pulls: {'ix/entry#38': pull('nelson', sha(1))}, changes: [new Error('GET /changes: HTTP 502')]}));
  await assert.rejects(readChange(options(get, {sleep: async () => assert.fail('waited')})),
    /ix\/entry#38 was opened by nelson, not anvil, and anvil didn't answer which change holds it \(GET \/changes: HTTP 502\)/);
});

test("a repository outside the C world's owners isn't asked about", async () => {
  const {get, asked} = fake({});
  assert.deepEqual(await readChange(options(get, {repo: 'romaine-life/anvil', number: 147})), []);
  assert.deepEqual(asked, []);
});

test("the change's companions join the linked ones, one pull request per repository", () => {
  const linked = [{repo: 'ix/platform', number: 4, sha: sha(3)}, {repo: 'ix/sessions', number: 336, sha: sha(2)}];
  assert.deepEqual(mergeCompanions(linked, [{repo: 'ix/sessions', number: 336, sha: sha(2)}, {repo: 'ix/base', number: 7, sha: sha(4)}]),
    [{repo: 'ix/base', number: 7, sha: sha(4)}, {repo: 'ix/platform', number: 4, sha: sha(3)}, {repo: 'ix/sessions', number: 336, sha: sha(2)}]);
  assert.throws(() => mergeCompanions(linked, [{repo: 'ix/sessions', number: 337, sha: sha(5)}]), /a set holds one pull request per repository/);
});
