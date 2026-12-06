export function afterPollFailure(run, error, now) {
  const rateLimited = error.code === 'jira_429';
  const retryAfter = Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : 5000;
  return {
    ...run,
    status: rateLimited ? 'running' : 'inconclusive',
    pollError: !rateLimited,
    pollAt: rateLimited ? now + Math.max(1200, retryAfter) : null,
    issue: null,
    diagnostic: null,
    labels: {},
    evidence: {},
    message: error.message,
  };
}
