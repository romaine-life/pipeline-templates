// A C world's list of components (kb c-world-component-artifacts, ORD-135's hub decision 4): its
// root's release/components. Its own module, importing nothing, so that both a batch (world.mjs)
// and a component's pull request (uses.mjs) read it without importing each other.
export const listFile = 'release/components';
export const repoPattern = /^[\w.-]+\/[\w.-]+$/, digestPattern = /^sha256:[0-9a-f]{64}$/, versionPattern = /^[\w.+-]+$/;

// release/components: a line a component, `<owner/repo> <version> sha256:<build-layer digest>`,
// blank lines and # comments aside. A component listed twice is refused.
export function parseComponents(text) {
  const components = [], seen = new Set();
  for (const [n, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [repo, version, digest, ...rest] = line.split(/\s+/);
    if (rest.length || !repoPattern.test(repo || '') || !versionPattern.test(version || '') || !digestPattern.test(digest || '')) throw new Error(`${listFile} line ${n + 1} isn't <owner/repo> <version> sha256:<digest>: ${line}`);
    if (seen.has(repo.toLowerCase())) throw new Error(`${listFile} lists ${repo} twice`);
    seen.add(repo.toLowerCase());
    components.push({repo, version, digest});
  }
  return components;
}
