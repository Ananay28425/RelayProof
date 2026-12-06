import test from 'node:test';
import assert from 'node:assert/strict';
import { service } from '../src/service.js';
import { Problem, checkpoint } from '../src/domain.js';

const context = { actor: 'atlassian-account', project: '101' };
const testIds = ['953645d9-2c39-4261-b916-27579b168212', '953645d9-2c39-4261-b916-27579b168213'];
const other = { actor: 'different-account', project: '101' };

function harness() {
  let now = 101_000;
  let creates = 0;
  let reject = false;
  let lost = false;
  let optionLabel = 'Critical';
  let excluded = false;
  let change;
  const issues = new Map();
  const runs = new Map();
  const definition = index => ({
    id: testIds[index], revision: 1, name: index ? 'Standard route' : 'Critical route', deskId: '2',
    typeId: '3', queueId: '4', slaId: '5', reference: 'IT-1',
    values: { summary: 'Synthetic routing', customfield_10: index ? '7' : '6' },
  });
  const desk = { id: '2', enabled: true, generation: 1, projection: false };
  const issue = { id: '9', key: 'IT-9' };
  const jira = {
    desk: async () => ({ id: '2' }), queues: async () => [], isAdmin: async () => true,
    metrics: async () => [{ id: '5', name: 'First response' }],
    fields: async () => [
      { id: 'summary', label: 'Summary', kind: 'text', required: true },
      { id: 'customfield_10', label: 'Severity', kind: 'select', required: true,
        options: [{ id: '6', label: optionLabel }, { id: '7', label: 'Standard' }] },
    ],
    queue: async () => ({ id: '4', name: 'Triage', digest: excluded ? 'standard' : 'both',
      jql: excluded ? 'cf[10] IN ("Standard")' : 'cf[10] IN ("Critical", "Standard")' }),
    validate: async payload => {
      if (reject && payload.requestFieldValues.customfield_10.id === 7) throw new Problem('request_invalid', 'Rejected.');
    },
    create: async payload => {
      creates++;
      if (lost) throw new Problem('jira_timeout', 'Lost reply.');
      const number = creates + 8;
      const created = { id: String(number), key: `IT-${number}` };
      issues.set(created.id, payload);
      return created;
    },
    request: async () => ({ issueId: issue.id }),
    reconcile: async () => issue,
    observeQueue: async run => {
      if (!run.change) return checkpoint('inconclusive', 'Partial queue read.', now);
      const critical = issues.get(run.issue.id).requestFieldValues.customfield_10.id === 6;
      if (!excluded || !critical) return checkpoint('passed', 'Observed in queue.', now);
      return checkpoint(now >= run.startedAt + 60_000 ? 'failed' : 'pending', 'Excluded by fixture.', now);
    },
    observeSla: async () => checkpoint('passed', 'Started.', now),
    diagnostic: async () => checkpoint('does_not_match', 'Filter evaluation.', now),
    unknownDiagnostic: () => checkpoint('unknown', 'Error.', now),
    workItem: async () => ({ id: '50', key: 'CHG-50', updated: 'test-revision' }),
  };
  const store = {
    desk: async () => desk,
    change: async () => change,
    setChange: async (_project, _issueId, prior, value) => {
      if (prior !== (change?.revision ?? 0)) return false;
      change = { ...value, revision: prior + 1 };
      return true;
    },
    history: async (_project, time, issueId) => [...runs.values()].filter(run =>
      run.status !== 'preview' && run.expiresAt > time && (!issueId || run.change?.id === issueId))
      .sort((first, second) => second.admittedAt - first.admittedAt),
    latest: async (_project, issueId, revision, id) => [...runs.values()].reverse().find(run =>
      run.change?.id === issueId && run.change.revision === revision && run.definition.id === id && run.admittedAt),
    test: async (_, id) => testIds.includes(id) ? definition(testIds.indexOf(id)) : null,
    insertPreviews: async previews => { for (const run of previews) runs.set(run.id, run); },
    run: async (project, id, time) => {
      const run = runs.get(id);
      return run && project === run.projectId && time < run.expiresAt ? structuredClone(run) : null;
    },
    admit: async (run, time, expiresAt) => {
      if (!desk.enabled || runs.get(run.id).status !== 'preview') return false;
      runs.set(run.id, { ...run, status: 'creating', version: run.version + 1, admittedAt: time, expiresAt });
      return true;
    },
    save: async (run, next) => {
      const current = runs.get(run.id);
      if (current.version !== run.version || current.status !== run.status) return false;
      runs.set(run.id, { ...next, version: current.version + 1, expiresAt: current.expiresAt });
      return true;
    },
  };
  return { handlers: service(jira, store, () => now), desk, runs,
    advance: ms => { now += ms; }, createCount: () => creates,
    rejectSecond: () => { reject = true; }, loseCreate: () => { lost = true; },
    excludeCritical: value => { excluded = value; },
    rename: label => { optionLabel = label; } };
}

test('a rejected variant leaves both unsubmitted', async () => {
  const h = harness();
  h.rejectSecond();
  await assert.rejects(h.handlers.preview({ ids: testIds }, context), /Rejected/);
  assert.equal(h.runs.size, 0);
  assert.equal(h.createCount(), 0);
});

test('changed option labels and another actor invalidate approval', async () => {
  const h = harness();
  const preview = await h.handlers.preview({ ids: testIds }, context);
  await assert.rejects(h.handlers.approve({ id: preview.ids[0] }, other), /preview owner/);
  h.rename('Sev 1');
  await assert.rejects(h.handlers.approve({ id: preview.ids[0] }, context), /fresh preview/);
  assert.equal(h.createCount(), 0);
});

test('concurrent approval creates only once, then records filter and queue outcomes separately', async () => {
  const h = harness();
  const preview = await h.handlers.preview({ ids: [testIds[0]] }, context);
  const { ids: [id] } = preview;
  await Promise.all([h.handlers.approve({ id }, context), h.handlers.approve({ id }, context)]);
  assert.equal(h.createCount(), 1);
  await h.handlers.poll({ id }, context);
  h.advance(4000);
  const observed = await h.handlers.poll({ id }, context);
  assert.equal(observed.status, 'inconclusive');
  assert.equal(observed.evidence.queue.status, 'inconclusive');
  assert.equal(observed.evidence.sla.status, 'passed');
  assert.equal(observed.diagnostic.status, 'does_not_match');
});

test('a lost create response is reconciled without a second write or a guessed deadline', async () => {
  const h = harness();
  h.loseCreate();
  const { ids: [id] } = await h.handlers.preview({ ids: [testIds[0]] }, context);
  assert.equal((await h.handlers.approve({ id }, context)).status, 'uncertain');
  assert.equal((await h.handlers.approve({ id }, context)).status, 'uncertain');
  const recovered = await h.handlers.reconcile({ id }, context);
  assert.equal(h.createCount(), 1);
  assert.equal(recovered.issue.key, 'IT-9');
  assert.equal(recovered.evidence.request.status, 'passed');
  assert.equal(recovered.evidence.queue.status, 'inconclusive');
});

test('six independent requests prove a selective break and repair through the service workflow', async () => {
  const h = harness();
  const { handlers } = h;
  h.desk.projection = true;
  let appliedAt = 100_000;
  let revision = 0;
  const keys = [];
  for (const [stage, excluded, expected] of [
    ['baseline', false, 'Ready for review'], ['changed', true, 'Checks failed'], ['repaired', false, 'Ready for review'],
  ]) {
    h.excludeCritical(excluded);
    await handlers.declare({ key: 'CHG-50', ids: testIds, stage, appliedAt, revision, note: stage }, context);
    const before = await handlers.review({ key: 'CHG-50' }, context);
    assert.equal(before.current.result, 'Evidence incomplete');
    const { ids } = await handlers.preview({ ids: testIds, changeKey: 'CHG-50' }, context);
    const opened = await Promise.all(ids.map(id => handlers.approve({ id }, context)));
    keys.push(...opened.map(run => run.issue.key));
    await Promise.all(ids.map(id => handlers.poll({ id }, context)));
    h.advance(60_000);
    await Promise.all(ids.map(id => handlers.poll({ id }, context)));
    const review = await handlers.review({ key: 'CHG-50' }, context);
    assert.equal(review.current.result, expected);
    if (excluded) {
      const broken = review.runs.find(run => run.issue.key === opened[0].issue.key);
      assert.equal(broken.evidence.queue.status, 'failed');
      assert.equal(broken.evidence.sla.status, 'passed');
      assert.deepEqual(broken.optionDifference, { removed: ['Critical'], added: [] });
    }
    revision++;
    appliedAt += 60_000;
  }
  const repaired = await handlers.review({ key: 'CHG-50' }, context);
  assert.equal(repaired.runs.length, 6);
  assert.equal(new Set(keys).size, 6);
  assert.equal(h.createCount(), 6);
});
