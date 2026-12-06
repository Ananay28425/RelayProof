import { randomUUID } from 'node:crypto';
import {
  FINAL_READ_MS, WINDOW_MS, RETENTION_MS, PREVIEW_MS, POLL_MS, Problem, requireValue,
  string, id, uuid, issueRef, differences, requestTemplate, checkpoint, verdict,
  expireObservations, reviewVerdict, optionProjection,
} from './domain.js';

const unavailable = () => new Problem('not_found', 'This RelayProof record is unavailable or has expired.');
const errorNote = error => error instanceof Problem ? error.message : 'An unexpected service error interrupted this operation.';
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const stageNames = new Set(['baseline', 'changed', 'repaired']);
const initialEvidence = () => ({
  request: checkpoint('pending', 'Waiting for Jira to accept the request.'),
  queue: checkpoint('pending', 'Waiting for queue observation.'),
  sla: checkpoint('pending', 'Waiting for SLA observation.'),
});

export function service(jira, store, clock = Date.now) {
  async function access(context, { admin = false, enabled = false } = {}) {
    const native = await jira.desk(context.project);
    const [queues, settings, isAdmin] = await Promise.all([
      jira.queues(native.id), store.desk(context.project), admin ? jira.isAdmin(context.project) : false,
    ]);
    requireValue(!admin || isAdmin, 'admin_required', 'A service project administrator with JSM agent access is required.');
    requireValue(!enabled || (settings?.enabled && settings.id === native.id),
      'desk_disabled', 'Have a project administrator enable this test desk in RelayProof.');
    return { native, queues, settings, isAdmin };
  }

  async function savedTest(context, testId, deskId) {
    const definition = await store.test(context.project, uuid(testId));
    if (!definition || definition.retired || definition.deskId !== deskId) throw unavailable();
    return definition;
  }

  async function nativeInputs(deskId, definition) {
    const [fields, queue, metrics] = await Promise.all([
      jira.fields(deskId, definition.typeId), jira.queue(deskId, definition.queueId),
      jira.metrics(definition.reference, deskId),
    ]);
    const sla = metrics.find(metric => metric.id === definition.slaId);
    requireValue(sla, 'sla_unavailable', 'Select a current first-response SLA from a synthetic reference request.');
    return { fields, queue, sla };
  }

  async function payloadPreview(definition, native, marker) {
    const template = requestTemplate(native.fields, definition.values);
    const payload = {
      serviceDeskId: definition.deskId, requestTypeId: definition.typeId,
      requestFieldValues: { ...template.payload, summary: `[RP ${marker}] ${template.payload.summary}` },
    };
    await jira.validate(payload);
    return { payload, labels: { ...template.labels,
      summary: { ...template.labels.summary, value: payload.requestFieldValues.summary } },
    queueName: native.queue.name, slaName: native.sla.name };
  }

  async function changeFor(context, desk, ref) {
    const issue = await jira.workItem(issueRef(ref));
    const current = await store.change(context.project, issue.id);
    requireValue(current && current.deskId === desk.id, 'missing_change', 'Declare this change in RelayProof for the enabled test desk.');
    return { current, issue, stale: issue.updated !== current.updated || desk.generation !== current.deskGeneration };
  }

  async function loadRun(context, runId) {
    const run = await store.run(context.project, uuid(runId), clock());
    if (!run) throw unavailable();
    return run;
  }

  async function publicRun(run, context) {
    if (run.actor !== context.actor && !run.issue) throw unavailable();
    if (run.change) await jira.workItem(run.change.id);
    if (run.issue) await jira.request(run.issue.id, run.deskId);
    await jira.queue(run.deskId, run.definition.queueId);
    const { id, status, startedAt, admittedAt, createdAt, expiresAt, issue, evidence, diagnostic, diagnosticClaimed,
      filterStart, filterEnd, change, definition, message, actor, labels, queueName, slaName, pairId } = run;
    const diagnosticRetry = diagnosticClaimed && !diagnostic ? diagnosticClaimed + 30_000 : 0;
    return { id, status, startedAt, admittedAt, createdAt, expiresAt, issue, evidence, diagnostic,
      pollAfterMs: Math.max(0, (run.nextPoll ?? 0) - clock(), diagnosticRetry - clock()),
      filterChanged: Boolean(filterStart && filterEnd && filterStart.digest !== filterEnd.digest),
      projection: filterEnd?.projection ?? null,
      change: change ? { key: change.key, revision: change.revision, stage: change.stage, note: change.note } : null,
      test: { id: definition.id, name: definition.name, revision: definition.revision,
        typeId: definition.typeId, queueId: definition.queueId, slaId: definition.slaId },
      actor, mine: actor === context.actor, labels, queueName, slaName, pairId, message };
  }

  async function visibleRuns(runs, context) {
    const results = [];
    // Limit concurrent Jira requests while preserving history ordering.
    for (let offset = 0; offset < runs.length; offset += 5) {
      const page = await Promise.allSettled(runs.slice(offset, offset + 5).map(run => publicRun(run, context)));
      for (const result of page) if (result.status === 'fulfilled') results.push(result.value);
    }
    return results;
  }

  async function validateApproved(context, desk, run) {
    requireValue(run.actor === context.actor, 'forbidden', 'Only the person who previewed this exact payload can approve it.');
    requireValue(run.deskGeneration === desk.generation && run.deskId === desk.id,
      'stale_preview', 'The test desk changed. Open a fresh preview.');
    const definition = await savedTest(context, run.definition.id, desk.id);
    requireValue(definition.revision === run.definition.revision, 'stale_preview', 'The test definition changed. Open a fresh preview.');
    if (run.change) {
      const { current, stale } = await changeFor(context, desk, run.change.id);
      requireValue(!stale && current.revision === run.change.revision,
        'stale_change', 'Declare the current change revision and create a new preview.');
    }
    const native = await nativeInputs(desk.id, definition);
    const prepared = await payloadPreview(definition, native, run.marker);
    requireValue(same(prepared.payload, run.payload) && same(prepared.labels, run.labels) &&
      native.queue.name === run.queueName && native.sla.name === run.slaName && native.queue.digest === run.approvedDigest,
    'stale_preview', 'JSM changed the fields, option labels, queue or SLA. Open a fresh preview.');
    return native.queue;
  }

  function sampleFilter(run, queue) {
    return {
      digest: queue.digest, at: clock(), projection: run.projection
        ? optionProjection(queue.jql, run.projection.field, run.projection.options) : null,
    };
  }

  async function createOne(context, run, queue) {
    const now = clock();
    const creating = { ...run, filterStart: sampleFilter(run, queue) };
    if (!await store.admit(creating, now, now + RETENTION_MS)) {
      const current = await loadRun(context, run.id);
      if (current.status === 'preview') {
        throw new Problem('stale_preview', 'The desk, definition or approval changed. Open a fresh preview.');
      }
      return current;
    }
    const admitted = { ...creating, status: 'creating', admittedAt: now, version: run.version + 1 };
    let next;
    try {
      const issue = await jira.create(run.payload);
      const startedAt = clock();
      next = { ...admitted, issue, startedAt, status: 'running', nextPoll: startedAt,
        evidence: { ...run.evidence, request: checkpoint('passed', 'JSM accepted the synthetic request.', startedAt) } };
    } catch (error) {
      const rejected = [400, 422].includes(error.status);
      const definitive = rejected || [401, 403, 404, 429].includes(error.status);
      const reason = errorNote(error);
      const request = definitive ? checkpoint(rejected ? 'failed' : 'inconclusive', reason, clock())
        : checkpoint('inconclusive', 'Jira may have created the request. Reconcile this approval before starting a new run.', clock());
      next = { ...admitted, status: definitive ? (rejected ? 'failed' : 'inconclusive') : 'uncertain',
        evidence: { request, queue: checkpoint('skipped', 'Creation has not been verified.'),
          sla: checkpoint('skipped', 'Creation has not been verified.') } };
    }
    await store.save(admitted, next);
    const result = await loadRun(context, run.id);
    console.info(JSON.stringify({ event: 'dispatch-result', correlationId: run.id, outcome: result.status,
      durationMs: clock() - now }));
    return result;
  }

  const handlers = {
    async workspace(_, context) {
      const { native, settings, queues } = await access(context);
      const [types, definitions, isAdmin] = await Promise.all([
        jira.types(native.id), store.tests(context.project), jira.isAdmin(context.project),
      ]);
      return { native, settings, queues, isAdmin, types, actor: context.actor,
        definitions: definitions.filter(item => item.deskId === native.id).map(({ reference, ...item }) => item),
        observationSeconds: WINDOW_MS / 1000 };
    },
    async configure(payload, context) {
      const { native } = await access(context, { admin: true });
      requireValue(typeof payload.enabled === 'boolean' && (!payload.enabled || payload.acknowledge === true),
        'acknowledgement_required', 'Confirm that synthetic requests may trigger this desk’s notifications and automations.');
      return store.setDesk(context.project, native.id, payload.enabled, payload.projection === true);
    },
    async fields(payload, context) {
      const { native } = await access(context);
      return jira.fields(native.id, id(payload.typeId, 'request type'));
    },
    async metrics(payload, context) {
      const { native } = await access(context);
      return jira.metrics(issueRef(payload.reference), native.id);
    },
    async saveTest(payload, context) {
      const { settings } = await access(context, { admin: true, enabled: true });
      const original = payload.id ? await savedTest(context, payload.id, settings.id) : null;
      requireValue(!original || payload.revision === original.revision, 'test_changed', 'The definition changed. Refresh before editing.');
      const source = payload.duplicateFrom ? await savedTest(context, payload.duplicateFrom, settings.id) : null;
      requireValue(!source || payload.sourceRevision === source.revision, 'test_changed', 'The source definition changed. Duplicate its current revision.');
      const definition = {
        id: original?.id ?? randomUUID(), deskId: settings.id, name: string(payload.name, 'Test name', 80),
        typeId: id(payload.typeId, 'request type'), queueId: id(payload.queueId, 'queue'),
        slaId: id(payload.slaId, 'SLA metric'), reference: issueRef(payload.reference),
        values: payload.values, source: original?.source ?? (source ? { id: source.id, revision: source.revision } : null),
      };
      const native = await nativeInputs(settings.id, definition);
      const template = requestTemplate(native.fields, payload.values);
      definition.values = template.normalized;
      definition.labels = template.labels;
      definition.queueName = native.queue.name;
      definition.slaName = native.sla.name;
      if (original) {
        requireValue(await store.updateTest(context.project, original.id, original.revision, definition, false),
          'test_changed', 'The definition changed. Refresh before editing.');
      } else await store.insertTest(context.project, definition);
      return { id: definition.id };
    },
    async retire(payload, context) {
      const { native } = await access(context, { admin: true });
      const definition = await savedTest(context, payload.id, native.id);
      requireValue(definition.revision === payload.revision &&
        await store.updateTest(context.project, definition.id, definition.revision, definition, true),
      'test_changed', 'The test changed. Refresh before retiring it.');
      return { retired: true };
    },
    async loadTest(payload, context) {
      const { native } = await access(context, { admin: true });
      const definition = await savedTest(context, payload.id, native.id);
      const [fields, metrics] = await Promise.all([jira.fields(native.id, definition.typeId),
        jira.metrics(definition.reference, native.id).catch(() => [])]);
      return { definition, fields, sla: metrics.find(metric => metric.id === definition.slaId) ?? null };
    },
    async preview(payload, context) {
      const { settings } = await access(context, { enabled: true });
      requireValue(Array.isArray(payload.ids) && payload.ids.length >= 1 && payload.ids.length <= 2 &&
        new Set(payload.ids).size === payload.ids.length, 'pair_required', 'Select one saved test or two distinct variants.');
      const definitions = await Promise.all(payload.ids.map(key => savedTest(context, key, settings.id)));
      const change = payload.changeKey ? await changeFor(context, settings, payload.changeKey) : null;
      requireValue(!change?.stale, 'stale_change', 'Declare the current Jira change revision before starting a run.');
      for (const definition of definitions) {
        const required = change?.current.required.find(test => test.id === definition.id);
        requireValue(!required || required.revision === definition.revision, 'stale_change',
          'A required definition changed. Declare a new verification revision.');
      }
      const delta = definitions.length === 2 ? differences(...definitions) : null;
      const native = await Promise.all(definitions.map(definition => nativeInputs(settings.id, definition)));
      const field = delta?.fields.length === 1 && !delta.expectations.length
        ? native[0].fields.find(field => field.id === delta.fields[0] && field.kind === 'select') : null;
      const projection = settings.projection && field
        ? { field: field.id, options: field.options.filter(option => definitions.some(item => item.values[field.id] === option.id)) }
        : null;
      const pairId = randomUUID();
      const createdAt = clock();
      const runs = await Promise.all(definitions.map(async (definition, index) => {
        const runId = randomUUID();
        const marker = runId.replaceAll('-', '');
        return {
          schemaVersion: 1, id: runId, marker, pairId, projectId: context.project, deskId: settings.id, deskGeneration: settings.generation,
          actor: context.actor, createdAt, expiresAt: createdAt + PREVIEW_MS, definition, version: 0,
          status: 'preview', evidence: initialEvidence(), approvedDigest: native[index].queue.digest, projection,
          ...await payloadPreview(definition, native[index], marker),
          change: change ? { id: change.issue.id, key: change.issue.key, revision: change.current.revision,
            stage: change.current.stage, note: change.current.note } : null,
        };
      }));
      const batch = runs.map(run => run.id);
      await store.insertPreviews(runs.map(run => ({ ...run, batch })));
      return { ids: batch, delta, runs: runs.map(({ id, labels, queueName, slaName, definition }) =>
        ({ id, labels, queueName, slaName, name: definition.name, typeId: definition.typeId })), expiresAt: runs[0].expiresAt };
    },
    async approve(payload, context) {
      const run = await loadRun(context, payload.id);
      requireValue(run.actor === context.actor, 'forbidden', 'Only the preview owner can approve this run.');
      if (run.status !== 'preview') return publicRun(run, context);
      const { settings } = await access(context, { enabled: true });
      const siblings = await Promise.all(run.batch.map(key => loadRun(context, key)));
      const verified = await Promise.all(siblings.map(sibling => sibling.status === 'preview'
        ? validateApproved(context, settings, sibling) : null));
      const queue = verified[run.batch.indexOf(run.id)];
      return publicRun(await createOne(context, run, queue), context);
    },
    async poll(payload, context) {
      const run = await loadRun(context, payload.id);
      if (run.actor !== context.actor || run.status === 'preview') return publicRun(run, context);
      if (!run.issue) return publicRun(run, context);
      const visible = await jira.request(run.issue.id, run.deskId).then(() => true).catch(error => {
        if ([401, 403, 404].includes(error.status)) return false;
        throw error;
      });
      if (!visible) {
        if (run.status === 'running') {
          const evidence = { ...run.evidence };
          for (const key of ['queue', 'sla']) if (evidence[key].status === 'pending') {
            evidence[key] = checkpoint('inconclusive', 'Current issue access could not be verified.', clock());
          }
          await store.save(run, { ...run, evidence, status: verdict(evidence) });
        }
        throw unavailable();
      }
      if (run.change) await jira.workItem(run.change.id);
      const now = clock();
      let updated = expireObservations(run, now);
      if (run.status === 'running' && updated.status === 'running' && now >= (run.nextPoll ?? 0)) {
        const claimed = { ...run, nextPoll: now + 9000 };
        if (!await store.save(run, claimed)) return publicRun(await loadRun(context, run.id), context);
        claimed.version++;
        const keys = ['queue', 'sla'].filter(key => run.evidence[key].status === 'pending');
        const samples = await Promise.allSettled(keys.map(key => key === 'queue'
          ? jira.observeQueue(run) : jira.observeSla(run)));
        const evidence = { ...run.evidence };
        let retry = clock() + POLL_MS;
        samples.forEach((result, index) => {
          const key = keys[index];
          if (result.status === 'fulfilled') evidence[key] = result.value;
          else {
            const error = result.reason;
            const final = now >= run.startedAt + WINDOW_MS;
            const denied = [401, 403, 404].includes(error.status);
            evidence[key] = checkpoint(denied || final ? 'inconclusive' : 'pending', errorNote(error), clock());
            retry = Math.max(retry, error.retryAt ?? 0);
          }
        });
        if (now < run.startedAt + WINDOW_MS && retry > run.startedAt + WINDOW_MS && retry <= clock() + POLL_MS) {
          retry = Math.max(clock(), run.startedAt + WINDOW_MS);
        }
        updated = { ...claimed, evidence, status: verdict(evidence), nextPoll: retry };
        if (updated.status !== 'running') {
          updated.filterEnd = await jira.queue(run.deskId, run.definition.queueId)
            .then(queue => sampleFilter(run, queue)).catch(() => null);
        }
        await store.save(claimed, updated);
      } else if (updated !== run) {
        updated.filterEnd = await jira.queue(run.deskId, run.definition.queueId)
          .then(queue => sampleFilter(run, queue)).catch(() => null);
        await store.save(run, updated);
      } else if (run.status !== 'running' && !run.diagnostic && !run.diagnosticClaimed && now >= (run.nextPoll ?? 0)) {
        const claimed = { ...run, diagnosticClaimed: now };
        if (await store.save(run, claimed)) {
          claimed.version++;
          claimed.diagnostic = await jira.diagnostic(run).catch(jira.unknownDiagnostic);
          await store.save(claimed, claimed);
        }
      } else if (run.diagnosticClaimed && !run.diagnostic && now - run.diagnosticClaimed > 30_000) {
        await store.save(run, { ...run, diagnostic: checkpoint('unknown', 'The filter read was interrupted.', now) });
      }
      return publicRun(await loadRun(context, run.id), context);
    },
    async reconcile(payload, context) {
      const { native } = await access(context);
      const run = await loadRun(context, payload.id);
      requireValue(run.actor === context.actor && run.deskId === native.id, 'forbidden', 'Only the approved actor can reconcile this run.');
      if (run.change) await jira.workItem(run.change.id);
      if (run.status !== 'uncertain' && !(run.status === 'creating' && clock() - run.admittedAt > 30_000)) {
        return publicRun(run, context);
      }
      const issue = await jira.reconcile(run, context.actor);
      if (!issue) {
        const next = { ...run, status: 'uncertain',
          message: 'Jira did not return one verified request. Check JSM for the run marker before starting a new approval.' };
        await store.save(run, next);
        return { ...await publicRun(await loadRun(context, run.id), context), marker: run.marker };
      }
      const evidence = { request: checkpoint('passed', 'A unique matching Jira request was recovered.', clock()),
        queue: checkpoint('inconclusive', 'The original queue observation window could not be reconstructed.'),
        sla: checkpoint('inconclusive', 'The original SLA deadline could not be reconstructed.') };
      await store.save(run, { ...run, status: 'inconclusive', evidence, issue });
      return publicRun(await loadRun(context, run.id), context);
    },
    async history(_, context) {
      await access(context);
      return visibleRuns(await store.history(context.project, clock()), context);
    },
    async declare(payload, context) {
      const { settings } = await access(context, { admin: true, enabled: true });
      const issue = await jira.workItem(issueRef(payload.key));
      requireValue(stageNames.has(payload.stage), 'invalid_stage', 'Select the test desk stage.');
      requireValue(Number.isSafeInteger(payload.appliedAt) && payload.appliedAt > 0 && payload.appliedAt <= clock(),
        'invalid_date', 'Record a valid time when this configuration was applied.');
      requireValue(Array.isArray(payload.ids) && payload.ids.length === 2 && new Set(payload.ids).size === 2,
        'pair_required', 'Declare two distinct saved routes for this verification.');
      const required = await Promise.all(payload.ids.map(key => savedTest(context, key, settings.id)));
      const current = await store.change(context.project, issue.id);
      requireValue(payload.revision === (current?.revision ?? 0), 'stale_change', 'Reload the change before declaring a new revision.');
      const record = {
        schemaVersion: 1,
        deskId: settings.id, deskGeneration: settings.generation, key: issue.key, updated: issue.updated,
        required: required.map(({ id, revision, name }) => ({ id, revision, name })),
        appliedAt: payload.appliedAt, stage: payload.stage, note: string(payload.note ?? '', 'Configuration note', 300, 0),
        actor: context.actor, declaredAt: clock(),
      };
      requireValue(await store.setChange(context.project, issue.id, payload.revision, record),
        'stale_change', 'Another administrator updated this change. Reload the latest revision.');
      return { revision: payload.revision + 1, ...record };
    },
    async review(payload, context) {
      const { settings } = await access(context, { enabled: true });
      const issue = await jira.workItem(issueRef(payload.key));
      const record = await store.change(context.project, issue.id);
      if (!record || record.deskId !== settings.id) return { key: issue.key, current: null, runs: [] };
      const state = new Map();
      const fresh = record.updated === issue.updated && record.deskGeneration === settings.generation;
      const required = await Promise.all(record.required.map(async test => {
        const latest = await store.latest(context.project, issue.id, record.revision, test.id);
        const current = await store.test(context.project, test.id);
        let status = 'incomplete';
        let reason = 'Current evidence is missing or cannot be verified.';
        if (!fresh || !current || current.retired || current.revision !== test.revision) {
          reason = 'The change, desk, or required test revision has changed.';
        } else if (latest?.issue && latest.admittedAt > record.appliedAt && latest.expiresAt > clock()) {
          try {
            await jira.request(latest.issue.id, latest.deskId);
            const queue = await jira.queue(latest.deskId, latest.definition.queueId);
            if (queue.digest === latest.filterStart?.digest && queue.digest === latest.filterEnd?.digest) {
              status = latest.status;
              reason = latest.status === 'passed' || latest.status === 'failed'
                ? 'Current admitted run and queue observations.' : 'The latest admitted run is unresolved.';
            } else reason = 'The recorded queue filter is stale or incomplete.';
          } catch { reason = 'The observed issue or queue is inaccessible.'; }
        }
        state.set(test.id, status);
        return { ...test, status, reason };
      }));
      const all = await store.history(context.project, clock(), issue.id);
      const stageRuns = new Map();
      for (const run of all) {
        if (run.deskId !== settings.id) continue;
        const key = `${run.change.stage}/${run.definition.id}`;
        if (!stageRuns.has(key)) stageRuns.set(key, run);
      }
      const visible = await visibleRuns([...stageRuns.values()].slice(0, 12), context);
      for (const run of visible) {
        const baseline = visible.find(item => item.change.stage === 'baseline' && item.test.id === run.test.id);
        if (!baseline || run.change.stage === 'baseline') continue;
        const base = stageRuns.get(`baseline/${run.test.id}`);
        const current = stageRuns.get(`${run.change.stage}/${run.test.id}`);
        if (!base?.filterEnd || !current?.filterEnd || base.actor !== current.actor ||
          base.definition.queueId !== current.definition.queueId ||
          base.definition.revision !== current.definition.revision) continue;
        run.filterDiffersFromBaseline = base.filterEnd.digest !== current.filterEnd.digest;
        if (baseline.projection && run.projection) {
          const labels = new Map();
          for (const stageRun of [base, current]) {
            for (const option of stageRun.projection?.options ?? []) labels.set(option.id, option.label);
          }
          run.optionDifference = {
            added: run.projection.filter(id => !baseline.projection.includes(id)).map(id => labels.get(id) ?? id),
            removed: baseline.projection.filter(id => !run.projection.includes(id)).map(id => labels.get(id) ?? id),
          };
        }
      }
      return { key: issue.key, current: { ...record, required, result: reviewVerdict(record.required.map(test => test.id), state), stale: !fresh },
        runs: visible };
    },
  };
  return handlers;
}
