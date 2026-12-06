// What a long build step is doing, said in its log as it goes (ORD-42): a release build is one
// workflow step, so its phases are lines in that step's log. They are plain lines, not
// ::group:: sections, because Forgejo shows a group closed, which would hide a running phase's
// output from someone watching the run.

// A duration as a person reads it in a log: 3.2s, 4m 05s, 1h 02m.
export function elapsed(ms) {
  const seconds = Math.max(0, ms) / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const whole = Math.floor(seconds), h = Math.floor(whole / 3600), m = Math.floor(whole % 3600 / 60), s = whole % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m ${String(s).padStart(2, '0')}s`;
}

// Runs the phases in order, each {name, run} (run may be async), saying first what will run,
// then each phase as it starts and ends with how long it took, and at the end every phase's time.
// A phase that throws is named with how long it ran, and the error goes on up.
export async function phases(title, list, {log = console.log, now = Date.now} = {}) {
  const start = now(), times = [];
  log(`${title}: ${list.map(phase => phase.name).join(', ')}`);
  for (const [i, phase] of list.entries()) {
    const label = `${title} [${i + 1}/${list.length}] ${phase.name}`, began = now();
    log(`==> ${label}`);
    try { await phase.run(); }
    catch (error) {
      log(`<== ${label}: failed after ${elapsed(now() - began)}`);
      throw error;
    }
    times.push(`${phase.name} ${elapsed(now() - began)}`);
    log(`<== ${label}: done in ${elapsed(now() - began)}`);
  }
  log(`${title} done in ${elapsed(now() - start)}: ${times.join(', ')}`);
}
