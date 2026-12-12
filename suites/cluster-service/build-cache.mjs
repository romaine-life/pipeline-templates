import {run, capture} from '../lib.mjs';

// The cluster runner's Docker build cache, bounded by what builds stopped using rather than by a
// size (FORGEJO-85; kb warm-build-caches-not-size-limited). Docker's own builder GC is off
// (nelsong6/forgejo-runner k8s/image/docker/daemon.json): its default policy deleted every cache
// mount unused for 48 h, so a repository built every few days (Forgejo's Go and npm caches)
// started cold. Before each image build, the layers and build contexts no build used in a day of
// activity go: unused for a day plus the time this Docker sat idle before the build, the idle time
// being since the cache's newest use, so a quiet weekend doesn't empty it.
// Cache mounts (RUN --mount=type=cache: Go's module and build caches, npm's) are never pruned:
// one per id, reused by every build of it however rarely it runs.
export const PRUNED_TYPES = ['regular', 'source.local', 'source.git.checkout'];
const HOUR_MS = 60 * 60 * 1000;

// A time as Docker gives it, `2026-11-19T01:42:14.854020467Z` (the Engine API) or
// `2026-11-15 04:24:09.504495422 +0000 UTC` (the CLI), as milliseconds since the epoch, or NaN.
export function dockerTime(text) {
  const m = /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d)(\.\d+)?(?:(Z)| ([+-])(\d\d)(\d\d))/.exec(text || '');
  if (!m) return NaN;
  const fraction = (m[3] || '').slice(0, 4);
  return Date.parse(`${m[1]}T${m[2]}${fraction}${m[4] ? 'Z' : `${m[5]}${m[6]}:${m[7]}`}`);
}

// The hours an entry may go unused before it's pruned: a day plus the idle time before now, from
// the build cache's entries as listBuildCache lists them. Null when no entry says when it was last used.
export function pruneHours(entries, now) {
  const uses = (entries || []).map(entry => dockerTime(entry.LastUsedAt)).filter(Number.isFinite);
  if (!uses.length) return null;
  const idle = Math.max(0, now - Math.max(...uses));
  return Math.ceil((24 * HOUR_MS + idle) / HOUR_MS);
}

// The build cache's entries. The Engine API's build-cache listing answers in a fraction of a
// second; `docker system df -v` sizes every volume as well (11 s on the cluster runner), so it's
// only the fallback, for a Docker reached without TLS client certificates.
export function listBuildCache(env = process.env) {
  const host = /^tcp:\/\/([^/:]+):(\d+)$/.exec(env.DOCKER_HOST || '');
  if (host && env.DOCKER_TLS_VERIFY && env.DOCKER_CERT_PATH) {
    const cert = name => `${env.DOCKER_CERT_PATH}/${name}`;
    const body = capture('curl', ['--silent', '--show-error', '--fail', '--max-time', '60', '--cert', cert('cert.pem'), '--key', cert('key.pem'), '--cacert', cert('ca.pem'),
      `https://${host[1]}:${host[2]}/system/df?type=build-cache`]);
    return JSON.parse(body).BuildCache || [];
  }
  return JSON.parse(capture('docker', ['system', 'df', '-v', '--format', '{{json .BuildCache}}']) || '[]') || [];
}

// Prunes the job's Docker as above. A failure warns and leaves the cache as it was: the build goes on.
export function pruneBuildCache({now = Date.now(), list = listBuildCache, prune = args => run('docker', args)} = {}) {
  try {
    const hours = pruneHours(list(), now);
    if (hours === null) return null;
    console.log(`Pruning build cache layers unused for ${hours} h (a day plus this Docker's idle time); cache mounts stay`);
    for (const type of PRUNED_TYPES) prune(['builder', 'prune', '--force', '--filter', `type=${type}`, '--filter', `until=${hours}h`]);
    return hours;
  } catch (error) {
    console.log(`::warning::Pruning the build cache failed, so it is left as it was: ${error.message}`);
    return null;
  }
}
