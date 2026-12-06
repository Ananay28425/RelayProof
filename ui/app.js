import { invoke, router, view } from '@forge/bridge';
import { afterPollFailure } from './polling.js';

const root = document.querySelector('#app');
const announcement = document.querySelector('#announcement');
const names = { passed: 'Passed', failed: 'Failed', inconclusive: 'Inconclusive', running: 'Observing',
  pending: 'Waiting', creating: 'Creating', preview: 'Awaiting approval', uncertain: 'Creation uncertain',
  skipped: 'Skipped', matches: 'Matches filter', does_not_match: 'Does not match filter', unknown: 'Unknown',
  incomplete: 'Evidence incomplete', baseline: 'Baseline', changed: 'Changed desk', repaired: 'Repaired desk' };
const state = { current: 'Setup', selected: new Set(), active: new Map(), changeKey: '', review: null, preview: null };
let main;
let polling = false;
let pollTimer;
let work;

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null) continue;
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key === 'class') node.className = value;
    else if (key in node && !key.startsWith('aria')) node[key] = value;
    else node.setAttribute(key, value);
  }
  for (const child of children.flat(Infinity)) if (child != null) node.append(child);
  return node;
}

async function call(method, payload = {}) {
  const response = await invoke(method, payload);
  if (!response?.ok) {
    const error = new Error(response?.error?.message ?? 'RelayProof returned no result. Retry from the project page.');
    error.code = response?.error?.code;
    error.retryAfterMs = response?.error?.retryAfterMs;
    throw error;
  }
  return response.value;
}

const button = (text, click, primary = false) =>
  el('button', { type: 'button', class: primary ? 'primary' : '', onclick: click }, text);
const panel = (...content) => el('section', { class: 'panel' }, content);
const subtle = text => el('p', { class: 'subtle' }, text);
const badge = status => el('span', { class: `badge ${status ?? 'unknown'}` }, names[status] ?? status ?? 'Pending');
const when = at => at ? new Date(at).toLocaleString() : '—';

function field(label, input) {
  return el('label', { class: 'field' }, el('span', {}, label), input);
}

function select(options, value = '', placeholder = 'Select an option') {
  const input = el('select', { required: true }, el('option', { value: '' }, placeholder),
    options.map(option => el('option', { value: option.id }, option.name ?? option.label)));
  input.value = value;
  return input;
}

function table(headers, rows, caption) {
  return el('div', { class: 'table-scroll', tabindex: 0, role: 'region', 'aria-label': caption },
    el('table', {}, el('thead', {}, el('tr', {}, headers.map(header => el('th', { scope: 'col' }, header)))),
      el('tbody', {}, rows.map(row => el('tr', {}, row.map(cell => el('td', {}, cell)))))));
}

function act(target, notice, fn) {
  return async event => {
    event?.preventDefault();
    if (target.disabled) return;
    target.disabled = true;
    notice.textContent = '';
    try { await fn(); }
    catch (error) { notice.textContent = error.message; }
    finally { target.disabled = false; }
  };
}

function notice() {
  return el('div', { class: 'error', role: 'alert' });
}

function nativeIssue(issue) {
  if (!issue?.key) return '—';
  return el('button', { type: 'button', class: 'link issue', onclick: () => {
    router.open(`/browse/${issue.key}`).catch(() => {
      announcement.textContent = `Open ${issue.key} from Jira search.`;
    });
  } }, issue.key);
}

function render() {
  const nav = ['Setup', 'Tests', 'Runs', 'Change review'];
  main = el('main', { id: 'content', tabindex: -1 });
  root.replaceChildren(el('div', { class: 'shell' },
    el('header', { class: 'masthead' }, el('div', { class: 'title' },
      el('span', { class: 'mark', 'aria-hidden': 'true' }, 'R'), 'RelayProof'),
    el('span', { class: 'subtle' }, work ? `${work.native.name} · ${work.native.key}` : 'Jira Service Management')),
    el('nav', { 'aria-label': 'RelayProof views' }, nav.map(label => el('button', {
      type: 'button', 'aria-current': label === state.current ? 'page' : null, disabled: !work,
      onclick: () => { state.current = label; render(); main.focus(); },
    }, label))), main));
  if (!work) return;
  if (state.current === 'Setup') setup();
  if (state.current === 'Tests') tests();
  if (state.current === 'Runs') runs();
  if (state.current === 'Change review') changeReview();
}

function setup() {
  const failure = notice();
  const enabled = work.settings?.enabled === true;
  const checked = el('input', { type: 'checkbox' });
  const projection = el('input', { type: 'checkbox', checked: work.settings?.projection === true });
  const save = button(enabled ? 'Save desk settings' : 'Enable test desk', null, true);
  save.addEventListener('click', act(save, failure, async () => {
    await call('configure', { enabled: true, acknowledge: checked.checked, projection: projection.checked });
    await refresh();
  }));
  const disable = button('Disable desk', null);
  disable.addEventListener('click', act(disable, failure, async () => {
    await call('configure', { enabled: false, projection: projection.checked });
    await refresh();
  }));
  const type = select(work.types, '', 'Inspect a request type');
  const typeInfo = el('div', { class: 'notice', role: 'status' });
  type.addEventListener('change', async () => {
    const selected = type.value;
    typeInfo.textContent = selected ? 'Checking request fields…' : '';
    if (!selected) return;
    try {
      const fields = await call('fields', { typeId: selected });
      const blocked = fields.filter(item => item.required && item.kind === 'unsupported');
      if (type.value === selected) typeInfo.textContent = blocked.length
        ? `This type requires unsupported fields (${blocked.map(item => item.label).join(', ')}). Choose another test type or adjust its configuration in JSM.`
        : `Compatible field shapes. Required inputs: ${fields.filter(item => item.required).map(item => item.label).join(', ') || 'none'}. Preview will check the exact payload and native form rules.`;
    } catch (error) { if (type.value === selected) typeInfo.textContent = error.message; }
  });
  const reference = el('input', { placeholder: 'IT-142', maxLength: 50 });
  const metricInfo = el('div', { class: 'notice', role: 'status' });
  const inspect = button('Check reference', null);
  inspect.addEventListener('click', act(inspect, failure, async () => {
    const metrics = await call('metrics', { reference: reference.value });
    metricInfo.textContent = metrics.length ? metrics.map(metric => metric.name).join(' · ')
      : 'JSM returned no SLA records. Select a synthetic request with the expected first-response SLA.';
  }));
  main.append(el('h1', {}, 'Check your test desk'),
    subtle('Verify the request type, queue access, and SLA before creating a test.'),
    panel(el('div', { class: 'inline' }, el('h2', {}, 'Desk access'),
      badge(enabled ? 'Enabled' : 'Disabled')),
    subtle(`Signed in as ${work.actor}. Readable queues: ${work.queues.length}. ${work.isAdmin ? 'Project administrator.' : 'JSM agent access.'}`),
    work.queues.length ? subtle(work.queues.map(queue => queue.name).join(' · '))
      : subtle('Create an operational queue in JSM before defining a test.'),
    work.isAdmin ? [
      el('label', { class: 'check' }, checked, 'I confirm this is a test desk. Synthetic requests may trigger its notifications and automations.'),
      el('label', { class: 'check' }, projection, 'Retain option-only filter differences for supported queue predicates.'),
      el('div', { class: 'toolbar' }, save, enabled ? disable : null),
    ] : subtle('Ask a project administrator to enable this test desk.')),
    panel(el('h2', {}, 'Check compatibility'), field('Request type', type), typeInfo,
      subtle('Create a synthetic reference request in native JSM with “test” in its summary and an active first-response SLA.'),
      field('Synthetic reference issue', reference), inspect, metricInfo), failure);
}

function editTest(container, details = null, duplicate = false) {
  const existing = details?.definition;
  const failure = notice();
  const name = el('input', { required: true, maxLength: 80, value: existing ? `${existing.name}${duplicate ? ' copy' : ''}`.slice(0, 80) : '' });
  const type = select(work.types, existing?.typeId);
  const queue = select(work.queues, existing?.queueId);
  const reference = el('input', { required: true, maxLength: 50, value: existing?.reference ?? '', placeholder: 'IT-142' });
  const sla = select(details?.sla ? [details.sla] : [], existing?.slaId, 'Load metrics from the reference issue');
  let fields = details?.fields ?? [];
  const fieldsNode = el('div');
  const inputMap = new Map();
  let compared = false;

  function renderFields(values = {}) {
    inputMap.clear();
    fieldsNode.replaceChildren(...fields.map(item => {
      if (item.kind === 'unsupported') return item.required ? subtle(`Required field ${item.label} is unsupported.`) : null;
      const input = item.kind === 'select'
        ? select(item.options, values[item.id], 'Select a site option')
        : el(item.id === 'description' ? 'textarea' : 'input', {
          value: values[item.id] ?? '', maxLength: item.id === 'summary' ? 180 : item.id === 'description' ? 4000 : 255,
        });
      input.required = item.required;
      inputMap.set(item.id, input);
      return field(item.label, input);
    }).filter(Boolean));
  }
  renderFields(existing?.values);
  type.addEventListener('change', async () => {
    const value = type.value;
    fields = [];
    renderFields();
    if (!value) return;
    try {
      const found = await call('fields', { typeId: value });
      if (value === type.value) { fields = found; renderFields(); }
    } catch (error) { failure.textContent = error.message; }
  });
  reference.addEventListener('input', () => { sla.replaceChildren(el('option', { value: '' }, 'Load metrics from the reference issue')); });
  const check = button('Load SLA metrics', null);
  check.addEventListener('click', act(check, failure, async () => {
    const key = reference.value;
    const metrics = await call('metrics', { reference: key });
    if (reference.value === key) sla.replaceChildren(...select(metrics, '', 'Select an SLA').childNodes);
  }));
  const save = el('button', { type: 'submit', class: 'primary' }, duplicate ? 'Save variant' : 'Save test');
  const comparison = el('div', { class: 'notice', role: 'status' });
  const form = el('form', {}, field('Test name', name), field('Request type', type), fieldsNode,
    field('Expected queue', queue), field('Synthetic SLA reference issue', reference), check, field('Expected SLA', sla),
    comparison, failure, el('div', { class: 'toolbar' }, save, button('Cancel', () => container.replaceChildren())));
  form.addEventListener('input', () => { compared = false; comparison.textContent = ''; save.textContent = duplicate ? 'Save variant' : 'Save test'; });
  form.addEventListener('submit', act(save, failure, async () => {
    const values = Object.fromEntries([...inputMap].filter(([, input]) => input.value)
      .map(([key, input]) => [key, input.value]));
    if (duplicate && !compared) {
      const changed = [...new Set([...Object.keys(existing.values), ...Object.keys(values)])]
        .filter(id => existing.values[id] !== values[id]).map(id => fields.find(item => item.id === id)?.label ?? id);
      const expectations = [existing.typeId !== type.value && 'request type',
        existing.queueId !== queue.value && 'queue', existing.slaId !== sla.value && 'SLA'].filter(Boolean);
      comparison.textContent = `Changes from source: ${[...changed, ...expectations].join(', ') || 'none'}. Review both expectations before saving.`;
      compared = true;
      save.textContent = 'Confirm variant';
      return;
    }
    await call('saveTest', {
      name: name.value, typeId: type.value, queueId: queue.value, slaId: sla.value,
      reference: reference.value, values,
      ...(duplicate ? { duplicateFrom: existing.id, sourceRevision: existing.revision }
        : existing ? { id: existing.id, revision: existing.revision } : {}),
    });
    await refresh();
  }));
  container.replaceChildren(panel(el('h2', {}, duplicate ? 'Duplicate test' : existing ? 'Edit test' : 'Define a test'), form));
  name.focus();
}

function tests() {
  const failure = notice();
  const editor = el('div');
  const selection = el('span', { class: 'subtle', role: 'status' });
  const openPreview = button('Preview selected tests', null, true);
  function updateSelection() {
    openPreview.disabled = !work.settings?.enabled || state.selected.size === 0 || state.selected.size > 2;
    selection.textContent = `${state.selected.size} selected · up to two per preview`;
  }
  updateSelection();
  openPreview.addEventListener('click', act(openPreview, failure, async () => preview([...state.selected])));
  const rows = work.definitions.map(test => {
    const input = el('input', { type: 'checkbox', checked: state.selected.has(test.id), 'aria-label': `Select ${test.name}` });
    input.addEventListener('change', () => {
      if (input.checked) state.selected.add(test.id);
      else state.selected.delete(test.id);
      updateSelection();
    });
    const actions = ['Edit', 'Duplicate'].map(action => {
      const control = button(action, null);
      control.addEventListener('click', act(control, failure, async () =>
        editTest(editor, await call('loadTest', { id: test.id }), action === 'Duplicate')));
      return control;
    });
    const retire = button('Retire', null);
    retire.addEventListener('click', () => {
      const confirm = button('Confirm retirement', null);
      const err = notice();
      confirm.addEventListener('click', act(confirm, err, async () => {
        await call('retire', { id: test.id, revision: test.revision });
        state.selected.delete(test.id);
        await refresh();
      }));
      editor.replaceChildren(panel(el('h2', {}, `Retire ${test.name}?`),
        subtle('Saved results remain available until they expire.'), confirm, err));
      confirm.focus();
    });
    return [input, test.name, test.queueName, test.slaName,
      work.isAdmin ? el('div', { class: 'toolbar' }, actions, retire) : '—'];
  });
  main.append(el('h1', {}, 'Saved routing tests'),
    subtle('Select two variants to compare routes that differ by one input.'),
    el('div', { class: 'toolbar' }, work.isAdmin && work.settings?.enabled
      ? button('New test', () => editTest(editor)) : null, openPreview, selection),
    failure, panel(rows.length ? table(['Select', 'Test', 'Expected queue', 'Expected SLA', 'Actions'], rows, 'Saved tests')
      : subtle('Enable the test desk and define your first routing test.')), editor);
}

async function preview(ids, changeKey) {
  state.preview = await call('preview', { ids, changeKey });
  state.current = 'Runs';
  render();
  main.focus();
}

function previewPanel(item) {
  const failure = notice();
  const approve = button(`Approve and create ${item.ids.length} Jira request${item.ids.length === 1 ? '' : 's'}`, null, true);
  approve.addEventListener('click', act(approve, failure, async () => {
    const results = await Promise.allSettled(item.ids.map(id => call('approve', { id })));
    for (const outcome of results) if (outcome.status === 'fulfilled') remember(outcome.value);
    const errors = results.flatMap((outcome, index) => outcome.status === 'rejected'
      ? [`${item.runs[index].name}: ${outcome.reason.message}`] : []);
    if (errors.length) {
      failure.textContent = errors.join(' ');
      renderActive();
      schedulePoll();
      return;
    }
    state.preview = null;
    render();
    main.focus();
    schedulePoll();
  }));
  const changes = item.delta ? [...item.delta.fields.map(id => item.runs[0].labels[id]?.field ??
    item.runs[1].labels[id]?.field ?? id), ...item.delta.expectations] : [];
  return panel(el('h2', {}, 'Approve synthetic requests'),
    subtle(`Writes as ${work.actor} to ${work.native.name}. These issues persist. Verify the request fields and expected checkpoints. Preview expires at ${when(item.expiresAt)}.`),
    item.delta ? el('p', { class: 'notice' }, `Differences between variants: ${changes.join(', ') || 'none'}.`) : null,
    el('div', { class: 'grid' }, item.runs.map(run => panel(el('h3', {}, run.name),
      subtle(`${run.queueName} · ${run.slaName} · ${work.observationSeconds}s observation`),
      table(['Field', 'Value'], Object.values(run.labels).map(label => [label.field, label.value]), 'Request payload')))),
    el('div', { class: 'toolbar' }, approve, button('Cancel preview', () => { state.preview = null; render(); main.focus(); })), failure);
}

function remember(run, announce = false) {
  const previous = state.active.get(run.id);
  state.active.set(run.id, { ...run, pollAt: run.pollAt ?? Date.now() + (run.pollAfterMs ?? 0) });
  if (announce && previous?.status !== run.status && ['passed', 'failed', 'inconclusive', 'uncertain'].includes(run.status)) {
    announcement.textContent = `${run.test.name}. ${names[run.status]}.`;
  }
}

function checkpointCell(check) {
  return check ? el('div', {}, badge(check.status), check.reason ? el('small', {}, check.reason) : null,
    check.at ? el('small', {}, when(check.at)) : null) : '—';
}

function runCard(run) {
  const failure = notice();
  const recover = button('Reconcile in Jira', null);
  recover.addEventListener('click', act(recover, failure, async () => {
    const recovered = await call('reconcile', { id: run.id });
    remember(recovered, true);
    main.focus();
    renderActive();
    document.getElementById(`run-${run.id}`)?.focus();
  }));
  const rerun = button('Preview a new run', null);
  rerun.addEventListener('click', act(rerun, failure, async () => preview([run.test.id], run.change?.key)));
  const canRecover = run.mine && ['uncertain', 'creating'].includes(run.status);
  const node = panel(el('div', { class: 'inline' }, el('h3', {}, run.test.name), badge(run.status), nativeIssue(run.issue)),
    subtle(`Revision ${run.test.revision} · ${when(run.admittedAt)} · Observer ${run.actor}`),
    table(['Checkpoint', 'Expected outcome', 'Observation'], [
      ['Request', 'Accepted by JSM', checkpointCell(run.evidence.request)],
      ['Queue membership', run.queueName, checkpointCell(run.evidence.queue)],
      ['Queue filter', 'Jira evaluation of the observed JQL', checkpointCell(run.diagnostic)],
      ['SLA start', run.slaName, checkpointCell(run.evidence.sla)],
    ], 'Run checkpoints'),
    run.filterChanged ? subtle('The observed queue filter changed during this run.') : null,
    run.message ? subtle(run.message) : null, run.marker ? el('code', {}, run.marker) : null,
    canRecover ? subtle('A new approval could create another request. Inspect the existing run first.') : null,
    el('div', { class: 'toolbar' }, canRecover ? recover : null, rerun), failure);
  node.id = `run-${run.id}`;
  node.tabIndex = -1;
  return node;
}

function renderActive() {
  const region = document.querySelector('#run-results');
  if (!region || region.contains(document.activeElement)) return;
  const recent = [...state.active.values()].reverse().slice(0, 20);
  region.replaceChildren(...(recent.length ? recent.map(runCard) : [subtle('Approved runs appear here.')]));
}

const isWaiting = run => run.mine && !run.pollError &&
  (run.status === 'running' || (run.issue && !run.diagnostic));

function schedulePoll() {
  clearTimeout(pollTimer);
  if (polling) return;
  const next = Math.min(...[...state.active.values()].filter(isWaiting).map(run => run.pollAt));
  if (Number.isFinite(next)) pollTimer = setTimeout(poll, Math.max(1200, Math.min(next - Date.now(), 2_147_483_647)));
}

async function poll() {
  if (polling) return;
  polling = true;
  const now = Date.now();
  const running = [...state.active.values()].filter(run => isWaiting(run) && run.pollAt <= now).slice(-4);
  let redactedCard;
  await Promise.all(running.map(async run => {
    try { remember(await call('poll', { id: run.id }), true); }
    catch (error) {
      remember(afterPollFailure(run, error, Date.now()), true);
      const card = document.getElementById(`run-${run.id}`);
      if (card?.contains(document.activeElement)) redactedCard = card.id;
    }
  }));
  polling = false;
  if (redactedCard) main.focus();
  renderActive();
  if (redactedCard) document.getElementById(redactedCard)?.focus();
  schedulePoll();
}

function runs() {
  const failure = notice();
  const load = button('Refresh run history', null);
  load.addEventListener('click', act(load, failure, async () => {
    state.active.clear();
    for (const run of (await call('history')).reverse()) remember(run);
    renderActive();
    schedulePoll();
  }));
  const results = el('div', { id: 'run-results' });
  results.addEventListener('focusout', () => setTimeout(renderActive, 0));
  main.append(el('h1', {}, 'Run evidence'), state.preview ? previewPanel(state.preview) : null,
    load, failure, results);
  renderActive();
}

function comparison(result) {
  const stage = new Map();
  for (const run of result.runs) {
    const key = `${run.change.stage}/${run.test.id}`;
    if (!stage.has(key)) stage.set(key, run);
  }
  const rows = [];
  const definitions = new Map((result.current?.required ?? []).map(test => [test.id, test]));
  for (const run of result.runs) {
    if (!definitions.has(run.test.id)) definitions.set(run.test.id, { ...run.test, optional: true });
  }
  for (const which of ['baseline', 'changed', 'repaired']) {
    for (const test of definitions.values()) {
      const run = stage.get(`${which}/${test.id}`);
      if (test.optional && !run) continue;
      const inputs = Object.values(run?.labels ?? {}).filter(field => field.kind === 'select')
        .map(field => `${field.field} = ${field.value}`).join(' · ');
      const options = run?.optionDifference;
      const baseline = stage.get(`baseline/${test.id}`);
      const filterDetail = options && (options.added.length || options.removed.length)
        ? [options.added.length ? `Added ${options.added.join(', ')}` : '',
          options.removed.length ? `Removed ${options.removed.join(', ')}` : ''].filter(Boolean).join(' · ')
        : run?.filterDiffersFromBaseline ? 'Recorded filter changed since baseline' : null;
      rows.push([[names[which], run?.change.note ? el('small', {}, `Admin note: ${run.change.note}`) : null],
        [test.name, test.optional ? el('small', {}, 'Additional test') : null],
        run ? [inputs || '—', el('small', {}, `Test revision ${run.test.revision} · ${run.actor}`),
          run.test.revision !== test.revision ? el('small', {}, 'Different test revision') : null,
          baseline && baseline.actor !== run.actor ? el('small', {}, 'Different observer from baseline') : null,
          baseline && baseline.test.queueId !== run.test.queueId ? el('small', {}, 'Different queue from baseline') : null] : 'Evidence unavailable',
        run?.queueName ?? '—', checkpointCell(run?.evidence.queue),
        [checkpointCell(run?.diagnostic), filterDetail ? el('small', {}, filterDetail) : null],
        [run?.slaName ?? '—', checkpointCell(run?.evidence.sla)], nativeIssue(run?.issue)]);
    }
  }
  return table(['Stage', 'Test', 'Routing input', 'Expected queue', 'Membership', 'Filter check', 'Expected SLA and start', 'Jira issue'],
    rows, 'Baseline, changed desk and repaired desk');
}

function changeReview() {
  const error = notice();
  const key = el('input', { required: true, placeholder: 'CHG-102', value: state.changeKey });
  const load = el('button', { type: 'submit', class: 'primary' }, 'Open change');
  const lookup = el('form', {}, field('Jira change key', key), load, error);
  lookup.addEventListener('submit', act(load, error, async () => {
    const result = await call('review', { key: key.value });
    state.changeKey = result.key;
    state.review = result;
    render();
    main.focus();
  }));
  const result = state.review;
  main.append(el('h1', {}, 'Change verification'),
    subtle('Attach fresh test-desk observations to a Jira change review.'), panel(lookup));
  if (!result) return;
  if (work.isAdmin) {
    const required = result.current?.required.map(item => item.id) ?? [];
    const first = select(work.definitions, required[0], 'First required route');
    const second = select(work.definitions, required[1], 'Second required route');
    const stage = select(['baseline', 'changed', 'repaired'].map(id => ({ id, name: names[id] })), result.current?.stage ?? 'baseline');
    const applied = el('input', { type: 'datetime-local', required: true,
      value: new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16) });
    const note = el('textarea', { maxLength: 300, placeholder: 'Describe the configuration applied in JSM.' });
    const save = el('button', { type: 'submit', class: 'primary' }, 'Declare verification revision');
    const failure = notice();
    const form = el('form', {}, el('div', { class: 'grid' }, field('Required route', first),
      field('Required control', second), field('Stage', stage), field('Configuration applied at', applied)),
    field('Admin change note', note), save, failure);
    form.addEventListener('submit', act(save, failure, async () => {
      await call('declare', { key: result.key, revision: result.current?.revision ?? 0, ids: [first.value, second.value],
        stage: stage.value, appliedAt: new Date(applied.value).getTime(), note: note.value });
      state.review = await call('review', { key: result.key });
      render();
      main.focus();
    }));
    main.append(panel(el('h2', {}, 'Declare the test configuration'), form));
  }
  if (!result.current) return;
  const current = result.current;
  const failure = notice();
  const start = button('Preview required tests', null, true);
  start.disabled = current.stale;
  start.addEventListener('click', act(start, failure, async () => preview(current.required.map(test => test.id), result.key)));
  const optional = work.definitions.filter(test => !current.required.some(required => required.id === test.id));
  const extra = select(optional, '', 'Select an additional saved test');
  const extraButton = button('Preview additional test', null);
  extraButton.disabled = current.stale || !extra.value;
  extra.addEventListener('change', () => { extraButton.disabled = current.stale || !extra.value; });
  extraButton.addEventListener('click', act(extraButton, failure, async () => preview([extra.value], result.key)));
  main.append(panel(el('div', { class: 'inline' }, el('h2', {}, current.result), nativeIssue({ key: result.key })),
    subtle(`Revision ${current.revision} · ${names[current.stage]} · Recorded applied at ${when(current.appliedAt)}`),
    current.note ? el('p', {}, `Admin note: ${current.note}`) : null,
    current.stale ? subtle('The Jira change or desk settings changed. Declare a fresh revision.') : null,
    table(['Required test', 'Status', 'Evidence'], current.required.map(test => [test.name, badge(test.status), test.reason]),
      'Current verification'), start, optional.length ? field('Additional test', extra) : null,
    optional.length ? extraButton : null, failure),
  panel(el('h2', {}, 'Compare stages'),
    subtle('Open the Jira issues to verify each observation. Reload the change after new runs complete.'), comparison(result)));
}

async function refresh() {
  work = await call('workspace');
  state.selected = new Set([...state.selected].filter(id => work.definitions.some(test => test.id === id)));
  render();
}

async function start() {
  render();
  main.append(subtle('Loading the Jira service project…'));
  try {
    await refresh();
    if (work.settings?.enabled) {
      state.current = 'Tests';
      render();
    }
    for (const run of (await call('history')).reverse()) remember(run);
    schedulePoll();
  } catch (error) {
    main.replaceChildren(el('h1', {}, 'RelayProof setup'), el('p', { class: 'error', role: 'alert' }, error.message),
      button('Retry connection', start, true));
  }
}

view.theme.enable().catch(() => {});
start();
