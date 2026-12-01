import test from 'node:test';
import assert from 'node:assert/strict';
import {condition, holds, planJobs} from '../plan-jobs.mjs';

test("a check job's terms read the same whether written for a native run, a started run, or either", () => {
  for (const expression of [
    "github.event_name == 'pull_request' && needs.scope.outputs.format == 'true' && needs.scope.outputs.joined-image == ''",
    "github.event_name == 'pull_request' && !cancelled() && github.event.plan.outputs.format == 'true' && github.event.plan.outputs.joined-image == ''",
    "github.event_name == 'pull_request' && !cancelled() && (github.event.plan.outputs.format == 'true' || needs.scope.outputs.format == 'true') && (github.event.plan.outputs.joined-image || needs.scope.outputs.joined-image) == ''",
  ]) assert.deepEqual(condition(expression), [{name: 'format', value: 'true'}, {name: 'joined-image', value: ''}], expression);
  // A job after its needs unless one failed reads as its output terms alone.
  assert.deepEqual(condition("always() && !cancelled() && github.event_name == 'pull_request' && (github.event.plan || needs.scope.result == 'success') && (github.event.plan.outputs.build == 'true' || needs.scope.outputs.build == 'true') && needs.check-build.result != 'failure'"), [{name: 'build', value: 'true'}]);
});

test('a term planning can only guess at is refused', () => {
  for (const term of [
    "needs.scope.outputs.x != 'true'",
    "needs.check-build.result == 'success'",
    "(github.event.plan.outputs.x == 'true' || needs.scope.outputs.y == 'true')",
    "(github.event.plan.outputs.x == 'true' || needs.scope.outputs.x == 'false')",
    "(github.event.plan.outputs.x || needs.scope.outputs.x) == 'true'",
    "github.event_name == 'pull_request' || needs.scope.outputs.x == 'true'",
  ]) assert.throws(() => condition(term), /can't read the job condition/, term);
});

test("the jobs a suite's run starts are the check jobs whose conditions the outputs meet", () => {
  const outputs = {format: 'true', 'test-linux': 'false', 'test-windows': 'true', 'service-test': 'false', 'has-services': 'false'};
  assert.deepEqual(planJobs('go', outputs), {'check-format': true, 'check-test-linux': false, 'check-test-windows': true, 'check-services': false});
  assert.equal(holds("github.event_name == 'pull_request' && !cancelled() && (github.event.plan.outputs.joined-image || needs.scope.outputs.joined-image) == ''", {}), true);
  assert.equal(holds("github.event_name == 'pull_request' && !cancelled() && (github.event.plan.outputs.joined-image || needs.scope.outputs.joined-image) == ''", {'joined-image': 'web'}), false);
  // A joined image beside an external part alone: check-package with no build of the release's own.
  assert.deepEqual(planJobs('release', {build: 'true', 'has-local': 'false', 'local-part': 'true', manifest: 'false'}), {'check-build': false, 'check-package': true, 'check-manifest': false});
});
