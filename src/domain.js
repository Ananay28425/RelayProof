import { createHash } from 'node:crypto';

export const WINDOW_MS = 60_000;
export const FINAL_READ_MS = 65_000;
export const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const PREVIEW_MS = 15 * 60_000;
export const PAGE_CAP = 3;
export const POLL_MS = 4_000;

export class Problem extends Error {
  constructor(code, message, { status, retryAt } = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.retryAt = retryAt;
  }
}

export function requireValue(condition, code, message) {
  if (!condition) throw new Problem(code, message);
}

export function string(value, label, max = 120, min = 1) {
  requireValue(typeof value === 'string' && value.trim().length >= min && value.length <= max,
    'invalid_input', `${label} must be between ${min} and ${max} characters.`);
  return value.trim();
}

export function id(value, label) {
  const result = string(value, label, 20);
  requireValue(/^\d+$/.test(result) && Number.isSafeInteger(Number(result)) && Number(result) > 0,
    'invalid_id', `Select a valid ${label}.`);
  return result;
}

export function uuid(value) {
  requireValue(typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value),
    'invalid_id', 'Select an existing RelayProof record.');
  return value;
}

export function issueRef(value) {
  const result = string(value, 'Jira work item', 50).toUpperCase();
  requireValue(/^(?:[A-Z][A-Z0-9_]*-\d+|\d+)$/.test(result),
    'invalid_issue', 'Enter a native Jira work item key.');
  return result;
}

const SELECT = 'com.atlassian.jira.plugin.system.customfieldtypes:select';
const TEXT = 'com.atlassian.jira.plugin.system.customfieldtypes:textfield';

export function describeFields(raw) {
  requireValue(Array.isArray(raw?.requestTypeFields), 'invalid_metadata', 'JSM did not return request type fields.');
  return raw.requestTypeFields.filter(field => field.visible !== false).map(field => {
    const schema = field.jiraSchema ?? {};
    const selectable = schema.custom === SELECT;
    const rawOptions = Array.isArray(field.validValues) ? field.validValues : [];
    const options = rawOptions.filter(option => option.disabled !== true).map(option => ({
      id: String(option.id ?? option.value ?? ''),
      label: String(option.label ?? ''),
    }));
    const validOptions = options.length > 0 &&
      options.every(option => /^\d+$/.test(option.id) && option.label) &&
      new Set(options.map(option => option.id)).size === options.length &&
      options.every(option => Number.isSafeInteger(Number(option.id))) &&
      rawOptions.every(option => !option.children?.length);
    const fieldId = field.fieldId;
    const safeField = /^(summary|description|customfield_\d+)$/.test(fieldId);
    const text = fieldId === 'summary' || fieldId === 'description' ||
      (schema.custom === TEXT && schema.type === 'string');
    return {
      id: fieldId, label: String(field.name ?? fieldId), required: Boolean(field.required) || fieldId === 'summary',
      kind: safeField && text ? 'text' : safeField && selectable && validOptions ? 'select' : 'unsupported',
      options: safeField && selectable && validOptions ? options : [],
    };
  });
}

export function requestTemplate(fields, values) {
  requireValue(values && typeof values === 'object' && !Array.isArray(values),
    'invalid_input', 'Enter the synthetic request fields.');
  requireValue(new Set(fields.map(field => field.id)).size === fields.length,
    'invalid_metadata', 'JSM returned duplicate field identities.');
  const payload = {};
  const labels = {};
  const normalized = {};
  for (const key of Object.keys(values)) {
    requireValue(fields.some(field => field.id === key), 'field_changed', `Field ${key} is no longer available. Refresh the request type.`);
  }
  for (const field of fields) {
    const value = values[field.id];
    if (field.kind === 'unsupported') {
      requireValue(!field.required && !value, 'unsupported_field', `JSM requires or received an unsupported input for ${field.label}.`);
      continue;
    }
    if (value == null || value === '') {
      requireValue(!field.required, 'required_field', `Enter ${field.label}.`);
      continue;
    }
    if (field.kind === 'select') {
      const option = field.options.find(item => item.id === value);
      requireValue(option, 'option_changed', `Refresh ${field.label} and select a current option.`);
      payload[field.id] = { id: Number(option.id) };
      normalized[field.id] = option.id;
      labels[field.id] = { field: field.label, value: option.label, kind: field.kind };
    } else {
      const max = field.id === 'summary' ? 180 : field.id === 'description' ? 4000 : 255;
      const text = string(value, field.label, max);
      requireValue(field.id === 'description' || !/[\r\n]/.test(text), 'invalid_input', `Enter one line for ${field.label}.`);
      payload[field.id] = text;
      normalized[field.id] = text;
      labels[field.id] = { field: field.label, value: text, kind: field.kind };
    }
  }
  requireValue(payload.summary, 'missing_summary', 'This request type must expose a synthetic summary.');
  return { payload, labels, normalized };
}

export function differences(first, second) {
  const ids = new Set([...Object.keys(first.values), ...Object.keys(second.values)]);
  return {
    fields: [...ids].filter(key => first.values[key] !== second.values[key]),
    expectations: ['typeId', 'queueId', 'slaId'].filter(key => first[key] !== second[key]),
  };
}

export function fingerprint(queueId, jql) {
  requireValue(typeof jql === 'string' && jql.trim().length > 0, 'missing_filter', 'JSM did not expose the queue filter.');
  return createHash('sha256').update(JSON.stringify([queueId, jql])).digest('hex');
}

export function checkpoint(status, reason, at = null) {
  return { status, reason, at };
}

export function verdict(evidence) {
  const states = ['request', 'queue', 'sla'].map(key => evidence[key].status);
  if (states.includes('pending')) return 'running';
  if (states.includes('failed')) return 'failed';
  return states.every(state => state === 'passed') ? 'passed' : 'inconclusive';
}

export function expireObservations(run, now) {
  if (run.status !== 'running' || now <= run.startedAt + FINAL_READ_MS) return run;
  const evidence = { ...run.evidence };
  for (const key of ['queue', 'sla']) {
    if (evidence[key].status === 'pending') {
      evidence[key] = checkpoint('inconclusive', 'No complete final observation was recorded within the allowed window.');
    }
  }
  return { ...run, evidence, status: verdict(evidence) };
}

export function queueObservation({ found, completeSinglePage, readable, sent, received, start }) {
  const elapsed = received - start;
  if (found && elapsed <= WINDOW_MS) return checkpoint('passed', 'The issue appeared in the expected queue.', received);
  if (found && elapsed <= FINAL_READ_MS) {
    return checkpoint('inconclusive', 'The first match arrived after the observation cutoff.', received);
  }
  if (sent < start + WINDOW_MS) {
    return checkpoint('pending', found ? 'The first match was observed after the cutoff.' : 'The issue has not been observed yet.', received);
  }
  if (elapsed <= FINAL_READ_MS && completeSinglePage && readable && !found) {
    return checkpoint('failed', 'Absent from the final complete queue check.', received);
  }
  return checkpoint('inconclusive', 'The final queue read was incomplete, late, or could not confirm issue access.', received);
}

export function slaObservation(record, metricId, sent, received, start) {
  const valid = String(record?.id) === metricId && Array.isArray(record.completedCycles) &&
    (record.ongoingCycle == null || typeof record.ongoingCycle === 'object');
  const cycles = valid ? [...record.completedCycles, ...(record.ongoingCycle ? [record.ongoingCycle] : [])] : [];
  const starts = cycles.map(cycle => cycle?.startTime?.epochMillis);
  const reliable = valid && starts.every(time => Number.isSafeInteger(time) && time > 0);
  const deadline = start + WINDOW_MS;
  if (reliable && received <= start + FINAL_READ_MS && starts.some(time => time <= deadline && time <= received)) {
    return { ...checkpoint('passed', 'JSM recorded a start for the expected SLA.', received),
      startedAt: Math.min(...starts) };
  }
  if (sent < deadline) return checkpoint('pending', 'Waiting for a qualifying SLA cycle.', received);
  if (reliable && received <= start + FINAL_READ_MS && starts.every(time => time <= received)) {
    return checkpoint('failed', 'No qualifying start was recorded in the final SLA read.', received);
  }
  return checkpoint('inconclusive', 'The expected SLA or its timing could not be verified.', received);
}

export function reviewVerdict(required, evidence) {
  const checks = required.map(id => evidence.get(id) ?? 'incomplete');
  if (checks.includes('failed')) return 'Checks failed';
  if (checks.length && checks.every(state => state === 'passed')) return 'Ready for review';
  return 'Evidence incomplete';
}

// This projection deliberately accepts only an explicit native field IN predicate.
export function optionProjection(jql, fieldId, options) {
  const id = /^customfield_(\d+)$/.exec(fieldId)?.[1];
  if (!id || typeof jql !== 'string' || options.length !== 2 || options.some(o => /["\\,]/.test(o.label))) return null;
  const match = new RegExp(`^\\s*cf\\[${id}\\]\\s+IN\\s*\\(\\s*("[^"]+"(?:\\s*,\\s*"[^"]+")*)\\s*\\)\\s*$`, 'i').exec(jql);
  if (!match) return null;
  const labels = [...match[1].matchAll(/"([^"]+)"/g)].map(item => item[1]);
  const ids = labels.map(label => options.filter(option => option.label === label));
  return ids.every(items => items.length === 1) ? [...new Set(ids.map(items => items[0].id))].sort() : null;
}
