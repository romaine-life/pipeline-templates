'use strict';

// CI's fetch: a request a service can't take right now waits for it rather than failing the job
// (PIPT-75). The home cluster's services are one pod each, and Forgejo's is stopped before its
// replacement starts (its queues and issue index are files one process holds: nelsong6/forgejo
// k8s/templates/forgejo.yaml). On 2026-11-30 a rollout's SIGTERM at 01:27:15 and the new pod's
// listen at 01:27:23 put 26 503s in the Gateway's log: first its own, the pod refusing the
// connection, then Forgejo's while it started. A job is never rerun to get past that, so the
// call waits.
//
// What it waits for, and how the log names it:
// - the Gateway's own 503 (Envoy's "upstream connect error ..." or "no healthy upstream"):
//   nothing behind it is answering;
// - any other 502, 503 or 504: the service answered, but can't serve yet;
// - no answer at all (refused, reset, no such host): the Gateway itself isn't reachable.
// None of these says by itself whether the service is restarting or down; how long it lasts
// does. Ten minutes is Forgejo's startup probe's room for a new version's database migrations:
// back within it, the log says it was restarting; gone past it, the call fails saying it is
// down, not restarting.
//
// A body that is a stream can't be sent twice, so such a request isn't repeated; nor is one
// that timed out, which reached a service that took it.

const LIMIT = 10 * 60 * 1000;
const NOTE = 30 * 1000;
const AWAY = new Set([502, 503, 504]);
const UNREACHED = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']);
const GATEWAY = /^(no healthy upstream|upstream connect error or disconnect\/reset before headers)/;

const seconds = ms => `${Math.round(ms / 1000)} s`;
const what = {
  gateway: 'has nothing answering behind the Gateway',
  service: 'answers but can\'t serve yet',
  unreached: 'isn\'t reachable',
};

// Why the service didn't take the request, or null when it did.
async function away(response, error) {
  if (error) {
    const code = error.cause?.code ?? error.code;
    return error.name === 'TypeError' && UNREACHED.has(code) ? {kind: 'unreached', why: code} : null;
  }
  if (!AWAY.has(response.status)) return null;
  let body = '';
  try { body = (await response.clone().text()).trim().replace(/\s+/g, ' ').slice(0, 300); } catch {}
  return {kind: GATEWAY.test(body) ? 'gateway' : 'service', why: `HTTP ${response.status}${body ? `: ${body}` : ''}`};
}

// fetch(url, init), plus `timeout` (ms) for each attempt in place of one fixed `signal`.
async function waitingFetch(url, init = {}, {fetch = globalThis.fetch, sleep = ms => new Promise(r => setTimeout(r, ms)), now = Date.now, log = console.log, limit = LIMIT} = {}) {
  const {timeout, ...options} = init;
  const host = new URL(url).host;
  const body = options.body;
  const repeatable = body == null || typeof body === 'string' || body instanceof Uint8Array || body instanceof ArrayBuffer || body instanceof URLSearchParams;
  const start = now();
  let noted = -Infinity, first;
  for (let attempt = 0; ; attempt++) {
    let response, error;
    try { response = await fetch(url, timeout ? {...options, signal: AbortSignal.timeout(timeout)} : options); } catch (e) { error = e; }
    const reason = repeatable ? await away(response, error) : null;
    if (!reason) {
      if (first) log(`::notice::${host} was unavailable for ${seconds(now() - start)} and is back, so it was restarting; it first ${what[first.kind]} (${first.why})`);
      if (error) throw error;
      return response;
    }
    first ??= reason;
    const waited = now() - start;
    if (waited >= limit) throw new Error(`${host} has been unavailable for ${seconds(waited)}, so it is down, not restarting; it ${what[reason.kind]} (${reason.why})`);
    if (now() - noted >= NOTE) {
      log(`${host} ${what[reason.kind]} (${reason.why}); waiting for it to come back (${seconds(waited)} so far; past ${seconds(limit)} it is down, not restarting)`);
      noted = now();
    }
    await sleep(attempt < 30 ? 2000 : 5000);
  }
}

module.exports = {waitingFetch, LIMIT};
