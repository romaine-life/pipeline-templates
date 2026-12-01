// Go modules among our repositories (PIPT-34). A repository whose root go.mod names a module
// under one of our prefixes (go/environment.mjs; served from Forgejo) releases it with each
// release. Its users take a release up from merge-queue, which writes each one's go.mod and
// go.sum bump onto its default branch once the change has passed with them (MQ-8); the suites
// dispatch nothing to them. Nothing lists who uses what: go.mod says it.

// go.mod's module path, and the module paths its require directives name, single-line and
// block form alike, indirect ones included.
export function parseGoMod(text) {
  const lines = text.split(/\r?\n/).map(line => line.replace(/\/\/.*$/, '').trim());
  const module = lines.map(line => line.match(/^module\s+"?([^\s"]+)"?$/)).find(Boolean)?.[1] || null;
  const requires = [];
  let block = false;
  for (const line of lines) {
    if (block) {
      if (line === ')') block = false;
      else if (line) requires.push(line.split(/\s+/)[0].replace(/^"|"$/g, ''));
    } else if (/^require\s*\($/.test(line)) block = true;
    else {
      const single = line.match(/^require\s+"?([^\s"(]+)"?\s+\S+$/);
      if (single) requires.push(single[1]);
    }
  }
  return {module, requires};
}
