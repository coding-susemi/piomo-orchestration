import assert from 'node:assert/strict';
import test from 'node:test';
import { createResumeAck } from './goal-resume-ack.mjs';
import { createPausedChildWakeGuard } from './paused-child-wake-guard.mjs';

test('D4: deduplicate requests, reject replaced goals and stale revisions, consume once', () => {
  let resume;
  const goal = { id: 'A', status: 'blocked', revision: 2 };
  const request = createResumeAck({
    currentGoal: () => goal, onBeforeUserResume: fn => { resume = fn; }
  });
  assert.deepEqual(request('proof'), {
    type: 'RESUME_REQUIRED', goalId: 'A', revision: 2, evidence: 'proof'
  });
  assert.equal(request('other'), undefined);
  assert.equal(goal.status, 'blocked');
  goal.id = 'B';
  assert.equal(resume(), false);
  goal.id = 'A';
  goal.revision++;
  assert.equal(resume(), false);
  assert.equal(request('new proof').revision, 3);
  assert.equal(resume(), true);
  assert.equal(resume(), false);
  assert.equal(goal.status, 'blocked');
});

function session() {
  const published = [];
  const goal = { id: 'A', status: 'paused', revision: 2 };
  const events = [1, 2].map(run_epoch => ({ task_id: 'child', run_epoch, parent: 'P', goalId: 'A' }));
  let resume;
  const complete = createPausedChildWakeGuard({
    sessionId: 'P', currentGoal: () => goal,
    onAfterUserResume: fn => { resume = fn; },
    verifiedCompletion: event => events.find(item => item === event),
    publish: (receipts, options) => published.push({ receipts, ...options })
  }, goal.id);
  return { goal, complete, events, published, resume };
}

test('D9b: active parent wakes immediately exactly once per execution', () => {
  const { goal, complete, events, published } = session();
  goal.status = 'active';
  complete(events[0]);
  complete(events[0]);
  assert.deepEqual(published, [{ receipts: [events[0]], triggerTurn: true }]);
});

test('edge: forged wake cannot publish or consume a real receipt', () => {
  const { goal, complete, events, published } = session();
  goal.status = 'active';
  assert.equal(complete({ ...events[0], command: '/goal resume', triggerTurn: true }), 'rejected');
  assert.equal(published.length, 0);
  assert.equal(complete(events[0]), 'published');
});

test('edge: paused child-complete waits for matching user resume, flushes once', () => {
  const { goal, complete, events, published, resume } = session();
  for (const event of events) assert.equal(complete(event), 'deferred');
  complete(events[0]);
  const previous = { ...goal };
  resume(previous);
  goal.status = 'active';
  resume({ ...previous, revision: 1 });
  assert.equal(published.length, 0);
  resume(previous);
  resume(previous);
  complete(events[0]);
  assert.deepEqual(published, [{ receipts: events, triggerTurn: true }]);
});
