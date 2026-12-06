import resolverModule from '@forge/resolver';
import { Queue } from '@forge/events';
import { randomUUID } from 'node:crypto';
import { jira } from './jira.js';
import { store, maintain } from './storage.js';
import { id, Problem, requireValue, issueRef } from './domain.js';
import { service } from './service.js';

const handlers = service(jira, store);
const Resolver = resolverModule.default ?? resolverModule;
const resolver = new Resolver();
const schema = new Queue({ key: 'relayproof-schema' });

export async function queueSchema() {
  await schema.push({});
}

export { maintain };

function actorFrom(context) {
  requireValue(typeof context?.accountId === 'string' && context.accountId.length <= 128 &&
    context.accountId.length > 0, 'authentication_required', 'Sign in to Jira to use RelayProof.');
  return context.accountId;
}

function report(error) {
  if (error instanceof Problem) {
    return { ok: false, error: { code: error.code, message: error.message,
      retryAfterMs: error.retryAt == null ? null : Math.max(0, error.retryAt - Date.now()) } };
  }
  const correlationId = randomUUID();
  console.error(JSON.stringify({ event: 'resolver-error', correlationId, code: error?.code ?? 'unexpected' }));
  return { ok: false, error: { code: 'unexpected', message: `RelayProof could not complete this operation. Reference ${correlationId}.` } };
}

for (const [key, fn] of Object.entries(handlers)) {
  resolver.define(key, async ({ payload, context }) => {
    try {
      const actor = actorFrom(context);
      const project = id(String(context.extension?.project?.id ?? ''), 'Jira project');
      return { ok: true, value: await fn(payload ?? {}, { actor, project }) };
    } catch (error) {
      if (error.name === 'NEEDS_AUTHENTICATION_ERR') throw error;
      return report(error);
    }
  });
}

export const handler = resolver.getDefinitions();

async function actionContext(payload, context) {
  const actor = actorFrom(context);
  const issue = await jira.workItem(issueRef(payload?.changeKey));
  const project = await store.projectForChange(issue.id);
  requireValue(project, 'not_found', 'Open a RelayProof change with a unique enabled test desk.');
  return { actor, project, issue };
}

// These actions stay outside the judging manifest until caller-scoped reads are verified in Rovo.
export async function readChangeContext(payload, context) {
  try {
    const { actor, project, issue } = await actionContext(payload, context);
    const workspace = await handlers.workspace({}, { actor, project });
    const review = await handlers.review({ key: issue.key }, { actor, project });
    requireValue(review.current, 'not_found', 'This change is unavailable in RelayProof.');
    const required = new Set(review.current.required.map(test => test.id));
    const all = [...workspace.definitions].sort((first, second) =>
      Number(required.has(second.id)) - Number(required.has(first.id)));
    const catalog = all.slice(0, 20).map(({ id, name, revision, labels, queueName, slaName }) => ({
      id, name, revision, queueName, slaName,
      routing: Object.values(labels ?? {}).filter(field => field.kind === 'select'),
    }));
    return { ok: true, value: { key: issue.key, summary: String(issue.title ?? '').slice(0, 300),
      description: jiraText(issue.description), catalog, truncated: all.length > catalog.length,
      includesRequired: [...required].every(id => catalog.some(test => test.id === id)) } };
  } catch (error) {
    return report(error);
  }
}

function jiraText(document) {
  if (typeof document === 'string') return document.slice(0, 1600);
  const chunks = [];
  const visit = (node, depth) => {
    if (!node || depth > 8 || chunks.length >= 40) return;
    if (node.type === 'text' && typeof node.text === 'string') chunks.push(node.text.slice(0, 500));
    if (Array.isArray(node.content)) for (const child of node.content.slice(0, 25)) visit(child, depth + 1);
  };
  visit(document, 0);
  return chunks.join(' ').slice(0, 1600);
}

export async function readChangeEvidence(payload, context) {
  try {
    const { actor, project, issue } = await actionContext(payload, context);
    const review = await handlers.review({ key: issue.key }, { actor, project });
    return { ok: true, value: { key: issue.key, result: review.current?.result ?? 'Evidence incomplete',
      checks: review.current?.required ?? [],
      runs: review.runs.slice(0, 6).map(run => ({ issue: run.issue?.key, status: run.status,
        stage: run.change?.stage, test: run.test.name, evidence: run.evidence, diagnostic: run.diagnostic })) } };
  } catch (error) {
    return report(error);
  }
}
