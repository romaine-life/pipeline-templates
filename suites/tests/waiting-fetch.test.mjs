import test from 'node:test';
import assert from 'node:assert/strict';
import {waitingFetch, LIMIT} from '../../actions/waiting-fetch.js';

// A clock the sleeps move, and a fetch that answers from a script, one answer per call.
function service(answers) {
  let clock = 0;
  const calls = [], lines = [];
  const fetch = async (url, init) => {
    calls.push(init);
    const next = answers.length > 1 ? answers.shift() : answers[0];
    if (next instanceof Error) throw next;
    return new Response(next.body ?? '', {status: next.status});
  };
  return {calls, lines, options: {fetch, sleep: async ms => { clock += ms; }, now: () => clock, log: line => lines.push(line)}, clock: () => clock};
}
// What the Gateway answered while Forgejo's pod was replaced on 2026-11-30, then Forgejo's own
// 503 while it started.
const refusing = {status: 503, body: 'upstream connect error or disconnect/reset before headers. reset reason: remote connection failure, transport failure reason: delayed connect error: Connection refused'};
const starting = {status: 503, body: 'starting'};
const unreached = () => Object.assign(new TypeError('fetch failed'), {cause: {code: 'ECONNREFUSED'}});

test('a restart is waited out, and the log says it was one', async () => {
  const s = service([refusing, refusing, starting, {status: 200, body: '{}'}]);
  const response = await waitingFetch('https://forgejo.romaine.life/api/v1/repos/a/b/topics', {timeout: 30000}, s.options);
  assert.equal(response.status, 200);
  assert.equal(s.calls.length, 4);
  assert.deepEqual(s.lines, [
    'forgejo.romaine.life has nothing answering behind the Gateway (HTTP 503: upstream connect error or disconnect/reset before headers. reset reason: remote connection failure, transport failure reason: delayed connect error: Connection refused); waiting for it to come back (0 s so far; past 600 s it is down, not restarting)',
    '::notice::forgejo.romaine.life was unavailable for 6 s and is back, so it was restarting; it first has nothing answering behind the Gateway (HTTP 503: upstream connect error or disconnect/reset before headers. reset reason: remote connection failure, transport failure reason: delayed connect error: Connection refused)',
  ]);
  assert.ok(s.calls.every(init => init.signal instanceof AbortSignal && !('timeout' in init)), 'each attempt gets its own timeout');
});

test('a service gone past the limit is down, not restarting', async () => {
  const s = service([refusing]);
  await assert.rejects(waitingFetch('https://forgejo.romaine.life/x', {}, s.options),
    {message: /^forgejo\.romaine\.life has been unavailable for 600 s, so it is down, not restarting; it has nothing answering behind the Gateway \(HTTP 503: upstream connect error/});
  assert.ok(s.clock() >= LIMIT);
  assert.ok(s.lines.length < 30, 'the wait is noted every half minute, not every attempt');
});

test('the log tells an empty Gateway from a service that answers but cannot serve, and from no Gateway', async () => {
  const cases = [
    [{status: 503, body: 'no healthy upstream'}, 'forgejo.romaine.life has nothing answering behind the Gateway (HTTP 503: no healthy upstream)'],
    [starting, 'forgejo.romaine.life answers but can\'t serve yet (HTTP 503: starting)'],
    [{status: 502}, 'forgejo.romaine.life answers but can\'t serve yet (HTTP 502)'],
    [unreached(), 'forgejo.romaine.life isn\'t reachable (ECONNREFUSED)'],
  ];
  for (const [answer, line] of cases) {
    const s = service([answer, {status: 200}]);
    await waitingFetch('https://forgejo.romaine.life/x', {}, s.options);
    assert.ok(s.lines[0].startsWith(`${line}; waiting`), s.lines[0]);
  }
});

test('an answer is returned as it is, with no wait', async () => {
  for (const status of [200, 404, 500]) {
    const s = service([{status}]);
    assert.equal((await waitingFetch('https://forgejo.romaine.life/x', {}, s.options)).status, status);
    assert.equal(s.calls.length, 1);
    assert.deepEqual(s.lines, []);
  }
});

test('a timeout, or a request whose body cannot be sent twice, is not repeated', async () => {
  const late = service([new DOMException('timed out', 'TimeoutError')]);
  await assert.rejects(waitingFetch('https://forgejo.romaine.life/x', {}, late.options), /timed out/);
  assert.equal(late.calls.length, 1);
  const stream = service([refusing, {status: 200}]);
  const body = new ReadableStream({start(c) { c.close(); }});
  assert.equal((await waitingFetch('https://forgejo.romaine.life/x', {method: 'PUT', body}, stream.options)).status, 503);
  assert.equal(stream.calls.length, 1);
});

test('a body sent again is the same body', async () => {
  const s = service([refusing, {status: 201}]);
  await waitingFetch('https://forgejo.romaine.life/x', {method: 'POST', body: '{"a":1}'}, s.options);
  assert.deepEqual(s.calls.map(init => init.body), ['{"a":1}', '{"a":1}']);
});
