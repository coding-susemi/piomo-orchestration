// One instance per host session. Only the host can call the registered command hook.
export function createResumeAck(host) {
  let pending;
  host.onBeforeUserResume(() => {
    const goal = host.currentGoal();
    if (!pending || goal?.status !== 'blocked' || goal.id !== pending.goalId ||
        goal.revision !== pending.revision) return false;
    pending = undefined;
    return true;
  });

  return function requestResume(evidence) {
    const goal = host.currentGoal();
    if (goal?.status !== 'blocked' || typeof goal.id !== 'string' || !goal.id ||
        !Number.isSafeInteger(goal.revision) || goal.revision < 0 ||
        typeof evidence !== 'string' || !evidence.trim()) return;
    if (pending?.goalId === goal.id && pending.revision === goal.revision) return;
    pending = Object.freeze({
      type: 'RESUME_REQUIRED', goalId: goal.id, revision: goal.revision, evidence
    });
    return pending;
  };
}
