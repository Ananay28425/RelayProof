import test from 'node:test';
import assert from 'node:assert/strict';
import { afterPollFailure } from '../ui/polling.js';

const run = {
  id: 'test-run',
  status: 'running',
  issue: { key: 'IT-9' },
  labels: { summary: 'Synthetic request' },
  evidence: { request: { status: 'passed' } },
};

test('Jira throttling defers the next poll and hides evidence pending reauthorization', () => {
  const next = afterPollFailure(run, { code: 'jira_429', retryAfterMs: 8000 }, 1000);
  assert.equal(next.id, run.id);
  assert.equal(next.pollAt, 9000);
  assert.equal(next.status, 'running');
  assert.equal(next.pollError, false);
  assert.equal(next.issue, null);
  assert.deepEqual(next.labels, {});
  assert.deepEqual(next.evidence, {});
});

test('lost Jira access stops polling and clears evidence', () => {
  const next = afterPollFailure(run, { code: 'jira_403' }, 1000);
  assert.equal(next.status, 'inconclusive');
  assert.equal(next.pollError, true);
  assert.equal(next.issue, null);
  assert.deepEqual(next.evidence, {});
});
