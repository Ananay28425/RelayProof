import test from 'node:test';
import assert from 'node:assert/strict';
import { handler } from '../src/index.js';

const page = {
  call: { functionKey: 'workspace' },
  context: { extension: { project: { id: '101' } } },
};
const principal = { principal: { accountId: 'atlassian-account' } };

test('new-user Forge consent reaches the platform through the Custom UI resolver', async t => {
  const previousFetch = globalThis.__forge_fetch__;
  t.after(() => {
    if (previousFetch === undefined) delete globalThis.__forge_fetch__;
    else globalThis.__forge_fetch__ = previousFetch;
  });
  globalThis.__forge_fetch__ = async () => new Response(null, {
    status: 401, headers: { 'forge-proxy-error': 'NEEDS_AUTHENTICATION_ERR' },
  });

  await assert.rejects(handler(page, principal), error => error.name === 'NEEDS_AUTHENTICATION_ERR');

  globalThis.__forge_fetch__ = async () => new Response(null, { status: 403 });
  const denied = await handler(page, principal);
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'jira_403');
});
