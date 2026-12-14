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

// The world's outside code (kb c-world-outside-code, ORD-154): every library from outside the
// world its build reads, one pin each, in ix/ix's release/outside.pin (Ammon's pin format). A
// world component names the libraries it uses in its uses file, by name, and Ammon builds them
// from this list alone (`--outside <file>`), refusing a component's own outside.pin and a name the
// list doesn't pin. The list is read from the root's main, the one its pull requests and anvil's
// batches move (ORD-1126: read from c-ixexe, a component's check built with the Ammon pinned
// there, v0.1.1, not the world's). A pull request of the root that a component's depends on (a new
// pin, a new version) is read at its head instead.
export const outsideFile = 'release/outside.pin';
export const outsideList = {repository: 'ix/ix', branch: 'main'};
// The Ammon every C build uses (ORD-926; romaine-life/ammon's README, "Which Ammon"): a released
// Ammon for each OS, pinned beside the outside list and read from the same branch (c/ammon.mjs).
export const ammonFile = 'release/ammon.pin';

// The world's owners: a repository of one is a world component, held to the house rules and
// built from the world's outside list. C past the fence (romaine-life/ammon, anvil)
// carries its own outside.pin and keeps the sanitizers.
export const worldOwners = ['ix'];
export const worldComponent = repository => worldOwners.includes(String(repository).split('/')[0].toLowerCase());
// A world's root (ix/ix): its list and its release, built whole by the world run (c/world.mjs). Its
// pull request moves the list, so the rules a component is held to (a prefix file, tests as its
// bar, a uses file naming what it reads) aren't the root's: it reads every component through the
// list (ORD-1116: each root pull request failed all three, so its check was red for nothing).
export const worldRoot = repository => {
  const [owner, name] = String(repository).toLowerCase().split('/');
  return worldOwners.includes(owner) && name === owner;
};
// A library's name in a uses file: a line without a slash (a component is <owner/repo>), as Ammon
// reads it.
export const libraryPattern = /^[\w.-]+$/;

// The world gate (c/gate.mjs, ORD-1154; ORD-1143, Q-15 B): Ammon's own pull requests build the
// world with --check-all, using the Ammon under change, so no change to its rules lands unless the
// whole world passes it. Here, importing nothing, so the scope job (inputs.mjs) reads it too.
export const ammonRepository = 'romaine-life/ammon';
// Its name once it moves into the anvil org (ORD-1210): both gate until the old name is gone.
export const ammonRepositories = [ammonRepository, 'anvil/ammon'];
export const gatesWorld = repository => ammonRepositories.includes(String(repository).toLowerCase());
// The world's records as Ammon's checkout is handed them (ORD-1155): its root checked out at main
// into worldCheckout by the workflow, and Ammon given the root's list and outside list, from which
// it resolves its own uses and its top's. Used by the gate, the check and the release build.
export const worldCheckout = '_world';
export const worldRecords = (root, server) => ['--components', `${root}/${listFile}`, '--registry', server, '--outside', `${root}/${outsideFile}`];
