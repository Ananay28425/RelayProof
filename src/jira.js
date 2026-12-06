import api, { route } from '@forge/api';
import {
  Problem, requireValue, describeFields, issueRef, fingerprint, PAGE_CAP,
  WINDOW_MS, queueObservation, slaObservation, checkpoint,
} from './domain.js';

function retryAt(raw, now) {
  if (!raw) return now + 5000;
  const seconds = Number(raw);
  const at = Number.isFinite(seconds) ? now + Math.max(0, seconds) * 1000 : Date.parse(raw);
  return Number.isFinite(at) ? Math.max(now + 1000, at) : now + 5000;
}

async function send(path, { method = 'GET', body, timeout = 4500 } = {}) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Problem('jira_timeout', 'Jira did not respond in time. Check the last observation before retrying.'));
    }, timeout);
  });
  try {
    const exchange = async () => {
      const response = await api.asUser().requestJira(path, {
        method, signal: controller.signal,
        headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (!response.ok) {
        const status = response.status;
        const message = status === 403 || status === 401
          ? 'Jira access is required. Check app consent and service project agent permissions.'
          : status === 404 ? 'Jira could not show this item. Check its existence and current access.'
          : status === 429 ? 'Jira asked RelayProof to wait before making another request.'
          : (status === 400 || status === 422) ? 'Jira rejected these inputs. Refresh the request type and verify its required fields.'
          : 'Jira could not complete this operation.';
        throw new Problem(`jira_${status}`, message,
          { status, retryAt: status === 429 ? retryAt(response.headers.get('Retry-After'), Date.now()) : null });
      }
      return response.json();
    };
    return await Promise.race([exchange(), deadline]);
  } catch (error) {
    if (error instanceof Problem) throw error;
    // Forge uses this error to show its account consent dialog.
    if (error.name === 'NEEDS_AUTHENTICATION_ERR') throw error;
    throw new Problem('jira_unavailable', 'Jira returned no usable response. Check access and try again.');
  } finally {
    clearTimeout(timer);
  }
}

function values(response) {
  requireValue(Array.isArray(response?.values), 'invalid_response', 'Jira did not return a usable list.');
  return response.values;
}

async function collect(read, matches = () => false, maxPages = 8) {
  const items = [];
  let start = 0;
  for (let page = 0; page < maxPages; page++) {
    const response = await read(start);
    const records = values(response);
    items.push(...records);
    if (response.isLastPage === true || records.some(matches)) return items;
    requireValue(records.length > 0, 'incomplete_list', 'Jira returned an incomplete list.');
    start += records.length;
  }
  throw new Problem('incomplete_list', 'Jira returned more results than RelayProof could inspect. Use a smaller test desk.');
}

export const jira = {
  async desk(projectId) {
    const response = await send(route`/rest/servicedeskapi/servicedesk/${projectId}`).catch(error => {
      if (error.status !== 404) throw error;
      return null;
    });
    if (String(response?.projectId) === projectId) return { id: String(response.id), name: response.projectName, key: response.projectKey };
    const desks = await collect(start => send(route`/rest/servicedeskapi/servicedesk?start=${start}&limit=50`),
      desk => String(desk.projectId) === projectId);
    const desk = desks.find(desk => String(desk.projectId) === projectId);
    requireValue(desk, 'desk_required', 'Open RelayProof in a Jira Service Management project you can access.');
    return { id: String(desk.id), name: desk.projectName, key: desk.projectKey };
  },
  async isAdmin(projectId) {
    const response = await send(route`/rest/api/3/mypermissions?projectId=${projectId}&permissions=ADMINISTER_PROJECTS`);
    return response.permissions?.ADMINISTER_PROJECTS?.havePermission === true;
  },
  async queues(deskId) {
    return (await collect(start => send(route`/rest/servicedeskapi/servicedesk/${deskId}/queue?start=${start}&limit=50`)))
      .map(queue => ({ id: String(queue.id), name: String(queue.name) }));
  },
  async types(deskId) {
    return (await collect(start => send(route`/rest/servicedeskapi/servicedesk/${deskId}/requesttype?start=${start}&limit=50`)))
      .map(type => ({ id: String(type.id), name: String(type.name) }));
  },
  async fields(deskId, typeId) {
    return describeFields(await send(route`/rest/servicedeskapi/servicedesk/${deskId}/requesttype/${typeId}/field`));
  },
  async queue(deskId, queueId) {
    const queue = await send(route`/rest/servicedeskapi/servicedesk/${deskId}/queue/${queueId}`);
    requireValue(String(queue.id) === queueId, 'invalid_queue', 'Jira returned an unexpected queue identity.');
    return { id: queueId, name: String(queue.name), jql: queue.jql, digest: fingerprint(queueId, queue.jql) };
  },
  async request(ref, deskId, typeId) {
    const request = await send(route`/rest/servicedeskapi/request/${ref}`);
    requireValue(String(request.serviceDeskId) === deskId && (!typeId || String(request.requestTypeId) === typeId),
      'not_found', 'This request is unavailable in the selected desk or request type.');
    return request;
  },
  async metrics(ref, deskId) {
    const request = await this.request(issueRef(ref), deskId);
    requireValue(request.requestFieldValues?.some(field => field.fieldId === 'summary' &&
      /(?:\[RP\s+[a-f0-9]+\]|relayproof|synthetic|\btest\b)/i.test(String(field.value))),
    'synthetic_reference_required', 'Select a synthetic request with RelayProof, synthetic, or test in its summary.');
    return (await collect(start => send(route`/rest/servicedeskapi/request/${request.issueId}/sla?start=${start}&limit=50`)))
      .map(metric => ({ id: String(metric.id), name: String(metric.name) }));
  },
  async workItem(ref) {
    const issue = await send(route`/rest/api/3/issue/${ref}?fields=updated,summary,description,project`);
    requireValue(issue.id && issue.key && issue.fields?.updated, 'invalid_issue', 'Jira did not return a complete work item.');
    return { id: String(issue.id), key: issue.key, updated: issue.fields.updated,
      title: issue.fields.summary, description: issue.fields.description };
  },
  async validate(payload) {
    const result = await send(route`/rest/servicedeskapi/request/validate`, { method: 'POST', body: payload });
    if (result?.valid !== true) {
      const keys = result?.fieldErrors ?? result?.errors;
      const fields = keys && !Array.isArray(keys) && typeof keys === 'object'
        ? Object.keys(keys).filter(key => key in payload.requestFieldValues) : [];
      throw new Problem('request_invalid', fields.length
        ? `JSM rejected these fields: ${fields.join(', ')}. Check their current rules in the request type.`
        : 'JSM rejected the preview. Review its required fields and forms in the request type.');
    }
  },
  async create(payload) {
    const response = await send(route`/rest/servicedeskapi/request`, { method: 'POST', body: payload, timeout: 7500 });
    requireValue(/^\d+$/.test(String(response.issueId)) && /^[A-Z][A-Z0-9_]*-\d+$/.test(response.issueKey),
      'uncertain_create', 'Jira did not return a complete issue identity. Reconcile the request before starting a new run.');
    return { id: String(response.issueId), key: response.issueKey };
  },
  async reconcile(run, account) {
    const jql = `project = ${Number(run.projectId)} AND summary ~ "${run.marker}"`;
    const response = await send(route`/rest/api/3/search/jql`, {
      method: 'POST', body: { jql, fields: ['summary', 'reporter'], maxResults: 25 },
    });
    if (!Array.isArray(response.issues) || response.nextPageToken || response.isLast === false) return null;
    const candidates = response.issues.filter(issue => issue.fields?.summary?.startsWith(`[RP ${run.marker}]`) &&
      issue.fields.reporter?.accountId === account);
    if (candidates.length !== 1) return null;
    const candidate = candidates[0];
    const native = await this.request(String(candidate.id), run.deskId, run.definition.typeId);
    if (String(native.issueId) !== String(candidate.id) || native.issueKey !== candidate.key) return null;
    return { id: String(candidate.id), key: candidate.key };
  },
  async observeQueue(run) {
    const sent = Date.now();
    let start = 0;
    let inspected = 0;
    let found = false;
    let completeSinglePage = false;
    for (; inspected < PAGE_CAP; inspected++) {
      const response = await send(route`/rest/servicedeskapi/servicedesk/${run.deskId}/queue/${run.definition.queueId}/issue?start=${start}&limit=50`,
        { timeout: 1250 });
      const rows = values(response);
      found = rows.some(issue => String(issue.id) === run.issue.id || issue.key === run.issue.key);
      completeSinglePage = inspected === 0 && response.isLastPage === true && Number(response.start) === 0 &&
        rows.every(issue => /^\d+$/.test(String(issue.id)) || /^[A-Z][A-Z0-9_]*-\d+$/.test(issue.key));
      if (found || response.isLastPage === true || !rows.length) { inspected++; break; }
      start += rows.length;
    }
    let readable = false;
    if (!found && completeSinglePage && sent >= run.startedAt + WINDOW_MS) {
      await this.request(run.issue.id, run.deskId);
      readable = true;
    }
    const received = Date.now();
    const observed = queueObservation({ found, completeSinglePage, readable, sent, received, start: run.startedAt });
    return { ...observed, sent, received, inspected, ...(!found && !completeSinglePage
      ? { reason: `Issue was not seen in ${inspected} queue page(s). Membership remains unverified.` } : {}) };
  },
  async observeSla(run) {
    const sent = Date.now();
    const record = await send(route`/rest/servicedeskapi/request/${run.issue.id}/sla/${run.definition.slaId}`, { timeout: 3500 });
    const received = Date.now();
    return { ...slaObservation(record, run.definition.slaId, sent, received, run.startedAt), sent, received };
  },
  async diagnostic(run) {
    const queue = await this.queue(run.deskId, run.definition.queueId);
    await this.request(run.issue.id, run.deskId);
    const sent = Date.now();
    const result = await send(route`/rest/api/3/jql/match`, {
      method: 'POST', body: { issueIds: [Number(run.issue.id)], jqls: [queue.jql] },
    });
    const received = Date.now();
    const match = result.matches?.length === 1 ? result.matches[0] : null;
    requireValue(Array.isArray(match?.errors) && match.errors.length === 0 && Array.isArray(match.matchedIssues) &&
      match.matchedIssues.every(issueId => String(issueId) === run.issue.id),
    'filter_unknown', 'Jira could not evaluate the queue filter for the visible issue.');
    await this.request(run.issue.id, run.deskId);
    const end = await this.queue(run.deskId, run.definition.queueId);
    requireValue(end.digest === queue.digest, 'filter_changed', 'The queue filter changed during evaluation.');
    return { status: match.matchedIssues.length ? 'matches' : 'does_not_match', at: received, sent, received, digest: queue.digest };
  },
  unknownDiagnostic(error) {
    return checkpoint('unknown', error instanceof Problem ? error.message : 'The filter could not be evaluated.', Date.now());
  },
};
