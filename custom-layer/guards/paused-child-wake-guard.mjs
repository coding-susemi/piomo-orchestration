// Bind to one goal and its parent session. Host callbacks run on the session queue.
export function createPausedChildWakeGuard(host, goalId) {
  const seen = new Set();
  const pending = new Map();

  host.onAfterUserResume(previous => {
    const current = host.currentGoal();
    if (previous?.status !== 'paused' || previous.id !== goalId ||
        current?.id !== goalId || current.status !== 'active') return;
    const batch = [...pending].filter(([, item]) => item.revision === previous.revision);
    if (!batch.length) return;
    host.publish(batch.map(([, item]) => item.receipt), { triggerTurn: true });
    for (const [key] of batch) pending.delete(key);
  });

  return function childComplete(notification) {
    const goal = host.currentGoal();
    if (!goalId || goal?.id !== goalId || !Number.isSafeInteger(goal.revision) ||
        !['active', 'paused'].includes(goal.status)) return 'rejected';
    // Resolve via host publication identity, never use event payload as authority.
    const receipt = host.verifiedCompletion(notification);
    if (!receipt || receipt.goalId !== goalId || receipt.parent !== host.sessionId ||
        !receipt.task_id || !Number.isSafeInteger(receipt.run_epoch)) return 'rejected';
    const key = JSON.stringify([receipt.task_id, receipt.run_epoch]);
    if (seen.has(key)) return 'duplicate';
    if (goal.status === 'paused') {
      pending.set(key, { revision: goal.revision, receipt: structuredClone(receipt) });
      seen.add(key);
      return 'deferred';
    }
    host.publish([receipt], { triggerTurn: true });
    seen.add(key);
    return 'published';
  };
}
