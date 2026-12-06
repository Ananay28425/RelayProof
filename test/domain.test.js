import test from 'node:test';
import assert from 'node:assert/strict';
import {
  describeFields, requestTemplate, differences, queueObservation, slaObservation,
  checkpoint, verdict, expireObservations, optionProjection, reviewVerdict,
} from '../src/domain.js';

const native = [
  { fieldId: 'summary', name: 'Summary', required: true, jiraSchema: { type: 'string' } },
  { fieldId: 'customfield_10410', name: 'Severity', required: true,
    jiraSchema: { custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select' },
    validValues: [{ label: 'Critical', value: '20001' }, { label: 'Standard', value: '20002' }] },
];

test('normalizes site option IDs and binds the native create payload', () => {
  const fields = describeFields({ requestTypeFields: native });
  const a = requestTemplate(fields, { summary: 'Synthetic incident', customfield_10410: '20001' });
  const b = requestTemplate(fields, { summary: 'Synthetic incident', customfield_10410: '20002' });
  assert.deepEqual(a.payload.customfield_10410, { id: 20001 });
  assert.equal(a.labels.customfield_10410.value, 'Critical');
  assert.deepEqual(differences({ values: a.normalized }, { values: b.normalized }),
    { fields: ['customfield_10410'], expectations: [] });
  assert.throws(() => requestTemplate(fields, { summary: 'Synthetic', customfield_10410: 'other site' }),
    error => error.code === 'option_changed');
});

test('rejects ambiguous options and unsupported required fields', () => {
  const fields = describeFields({ requestTypeFields: [native[0], {
    ...native[1], validValues: [native[1].validValues[0], { ...native[1].validValues[1], value: '20001' }],
  }] });
  assert.throws(() => requestTemplate(fields, { summary: 'Test incident' }), error => error.code === 'unsupported_field');
});

const start = 100_000;
const queue = (sent, received, options = {}) => queueObservation({
  start, sent: start + sent, received: start + received,
  found: false, completeSinglePage: true, readable: true, ...options,
}).status;

test('queue membership respects both dispatch and response boundaries', () => {
  assert.equal(queue(59_000, 60_000, { found: true }), 'passed');
  assert.equal(queue(59_000, 62_000, { found: true }), 'inconclusive');
  assert.equal(queue(59_999, 61_000), 'pending');
  assert.equal(queue(60_000, 65_000), 'failed');
  assert.equal(queue(60_000, 65_001), 'inconclusive');
  assert.equal(queue(60_000, 65_000, { readable: false }), 'inconclusive');
  assert.equal(queue(60_000, 65_000, { completeSinglePage: false }), 'inconclusive');
});

test('SLA timestamp can establish an earlier start and a missing metric stays inconclusive', () => {
  const record = { id: '12', completedCycles: [], ongoingCycle: null };
  const observe = value => slaObservation(value, '12', 160_000, 162_000, start).status;
  assert.equal(observe({ ...record, completedCycles: [{ startTime: { epochMillis: 159_000 } }] }), 'passed');
  assert.equal(observe({ ...record, ongoingCycle: { startTime: { epochMillis: 159_000 } } }), 'passed');
  assert.equal(observe(record), 'failed');
  assert.equal(observe({ ...record, id: '13' }), 'inconclusive');
  assert.equal(observe({ ...record, completedCycles: [{}] }), 'inconclusive');
});

test('an interrupted run preserves confirmed evidence without producing a negative', () => {
  const run = { status: 'running', startedAt: start, evidence: {
    request: checkpoint('passed', ''), queue: checkpoint('pending', ''), sla: checkpoint('passed', ''),
  } };
  assert.strictEqual(expireObservations(run, 165_000), run);
  const expired = expireObservations(run, 165_001);
  assert.equal(expired.status, 'inconclusive');
  assert.equal(expired.evidence.sla.status, 'passed');
  assert.equal(verdict({ ...expired.evidence, queue: checkpoint('failed', '') }), 'failed');
});

test('review requires current evidence on every required test', () => {
  assert.equal(reviewVerdict([], new Map()), 'Evidence incomplete');
  assert.equal(reviewVerdict(['a', 'b'], new Map([['a', 'passed']])), 'Evidence incomplete');
  assert.equal(reviewVerdict(['a', 'b'], new Map([['a', 'failed'], ['b', 'incomplete']])), 'Checks failed');
  assert.equal(reviewVerdict(['a', 'b'], new Map([['a', 'passed'], ['b', 'passed']])), 'Ready for review');
});

test('historical filter projection accepts only two known fixture values in a supported predicate', () => {
  const options = [{ id: '1', label: 'Critical' }, { id: '2', label: 'Standard' }];
  assert.deepEqual(optionProjection('cf[10410] IN ("Standard")', 'customfield_10410', options), ['2']);
  assert.equal(optionProjection('cf[10410] IN ("Standard", "Personal data")', 'customfield_10410', options), null);
  assert.equal(optionProjection('cf[10410] IN ("Standard") OR assignee = currentUser()', 'customfield_10410', options), null);
});
