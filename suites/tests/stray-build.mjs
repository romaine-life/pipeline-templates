// A stand-in for a build whose linker outlives it (2026-12-07 05:24, upstairspc: sign-build, which
// rustc started as cold.mjs killed the build, held cache.mjs exec's pipe for 40 minutes). It starts a
// stray process through one that ends at once, so no kill of its tree reaches the stray, which holds
// its stderr open for a minute; then it says it compiles serde and runs on. Returns the command and
// the file the stray's process id lands in; endStray ends that one process.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function strayBuild(root) {
  const pid = path.join(root, 'stray.pid'), stray = path.join(root, 'stray.js'), starter = path.join(root, 'starter.js'), build = path.join(root, 'build.js');
  fs.writeFileSync(stray, 'setTimeout(() => {}, 60000);');
  // The stray runs in the temp folder, not root, which Windows won't remove while it is a running
  // process's folder.
  fs.writeFileSync(starter, `const c = require('node:child_process').spawn(process.execPath, [${JSON.stringify(stray)}], {stdio: ['ignore', 'ignore', 'inherit'], detached: true, cwd: ${JSON.stringify(os.tmpdir())}});
require('node:fs').writeFileSync(${JSON.stringify(pid)}, String(c.pid));
c.unref();`);
  fs.writeFileSync(build, `require('node:child_process').spawn(process.execPath, [${JSON.stringify(starter)}], {stdio: ['ignore', 'ignore', 'inherit']}).on('exit', () => {
  process.stderr.write('   Compiling serde v1.0.200\\n');
  setTimeout(() => {}, 60000);
});`);
  return {command: [process.execPath, build], pid};
}

export function endStray(pid) {
  try { process.kill(Number(fs.readFileSync(pid, 'utf8')), 'SIGKILL'); } catch { /* never started, or gone */ }
}
