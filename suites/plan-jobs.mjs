// Which of a suite's check jobs a change starts, read from its ci.yml: each `check-*` job's `if:`,
// its terms evaluated against the outputs the change decides (decide.mjs). anvil (MQ-12) starts a
// suite's pull_request run with these jobs named, each reading its outputs as
// github.event.plan.outputs; a native run's jobs read the scope job's, needs.scope.outputs; and
// pull-request check (check.mjs) runs the ones a PC can. While both kinds of run exist, a job's
// condition reads either (MQ-12 expand), and each form below is the same term.
import {suiteWorkflow} from './fingerprints.mjs';

const plan = String.raw`github\.event\.plan\.outputs\.(?<name>[\w-]+)`;
const scope = String.raw`needs\.scope\.outputs\.(?<scope>[\w-]+)`;
const value = String.raw`'(?<value>[^']*)'`;
// An output term: whether the output named has the value.
const outputTerms = [
  // A native run's: the scope job's output.
  new RegExp(String.raw`^${scope} == ${value}$`),
  // A started run's: the plan's.
  new RegExp(String.raw`^${plan} == ${value}$`),
  // Either (expand): the plan's in a started run, the scope job's in a native one.
  new RegExp(String.raw`^\(${plan} == ${value} \|\| ${scope} == '(?<again>[^']*)'\)$`),
  // An empty value read either way. A missing plan or a skipped scope reads as null, which
  // equals '' (Actions coerces both to 0), so either side alone would hold in the other kind of
  // run: the plan's value stands when there is a plan, else the scope job's.
  new RegExp(String.raw`^\(${plan} \|\| ${scope}\) == ''$`),
];
// Terms that hold whenever the job is planned: it runs on a pull request, after the jobs it
// needs unless one failed (a skipped one included: a joined image's check-package, whose release
// may build nothing of its own), once scope succeeded or with the plan in its place.
const neutral = [
  /^github\.event_name == 'pull_request'$/,
  /^always\(\)$/,
  /^!cancelled\(\)$/,
  /^needs\.scope\.result == 'success'$/,
  /^\(github\.event\.plan \|\| needs\.scope\.result == 'success'\)$/,
  // After the flip (the anvil-trial branch, MQ-12) a check job runs only in a started run.
  /^github\.event\.plan$/,
  /^needs\.[\w-]+\.result != 'failure'$/,
];

// A job condition's output terms ({name, value}), or an error naming the term nothing here reads.
export function condition(expression) {
  const terms = [];
  for (const part of String(expression ?? '').replace(/\s+/g, ' ').split('&&').map(s => s.trim()).filter(Boolean)) {
    if (neutral.some(pattern => pattern.test(part))) continue;
    const {name, scope: scoped, value = '', again = value} = outputTerms.map(pattern => part.match(pattern)?.groups).find(Boolean) || {};
    // Both sides of an either term name the same output and value.
    if (!(name || scoped) || name && scoped && (name !== scoped || again !== value)) throw new Error(`pull-request check can't read the job condition: ${part}`);
    terms.push({name: name || scoped, value});
  }
  return terms;
}

// Whether a condition holds for a change's outputs.
export const holds = (expression, outputs) => condition(expression).every(term => (outputs[term.name] ?? '') === term.value);

// Each check job of the suite and whether the change starts it.
export function planJobs(suite, outputs, workflow = suiteWorkflow(suite)) {
  return Object.fromEntries(Object.entries(workflow.jobs).filter(([id]) => id.startsWith('check-')).map(([id, job]) => [id, holds(job.if, outputs)]));
}
