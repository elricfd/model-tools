import assert from 'node:assert/strict';
import test from 'node:test';
import { MODELS } from '../codex-bin.mjs';
import { setup } from './route.mjs';

const auto = { providerID: 'openai', id: MODELS.medium, variant: 'jev' };
const ref = tier => ({ providerID: 'openai', id: MODELS[tier], variant: tier });

async function harness({ astra = true, openai = true, collision = false } = {}) {
  const models = new Map();
  for (const id of Object.values(MODELS)) {
    const variants = Object.keys(MODELS).map(id => ({ id }));
    models.set(id, { id, modelID: id, enabled: id === MODELS.medium || astra, variants });
  }
  if (collision) models.get(MODELS.medium).variants.push({ id: 'jev' });
  const hooks = {}, saved = new Map(), calls = [], logs = [];
  const session = { model: auto, time: {} };
  const ctx = {
    model: { transform: fn => fn({ get: (_, id) => openai ? models.get(id) : undefined, update: (_, id, cb) => cb(models.get(id)) }) },
    session: { hook: (name, cb) => { hooks[name] = cb; }, get: async () => session },
    storage: { set: async (id, tier) => saved.set(id, tier), get: async id => saved.get(id) },
  };
  const answer = { choice: 'high', confidence: 0.6 };
  await setup(ctx, async (body, ms) => {
    calls.push(body);
    assert.equal(ms, 5000);
    if (answer.offline) throw new Error('offline');
    return { answers: { tier: answer } };
  }, e => logs.push(e));
  const prompt = (text, sessionID = 's') => hooks.prompt({ sessionID, prompt: { text, files: [{ uri: 'private' }] } });
  async function resolve(model = session.model, kind = 'primary', sessionID = 's') {
    const req = { model, kind, sessionID };
    await hooks['experimental.model.resolve'](req);
    return req.model;
  }
  return { ctx, answer, session, calls, logs, prompt, resolve };
}

test('routes only current prompt text and keeps continuations on the same tier', async () => {
  const { prompt, resolve, answer, calls, logs, session } = await harness();
  for (const tier of Object.keys(MODELS)) {
    answer.choice = tier;
    await prompt('token=canary ' + 'z'.repeat(7000));
    assert.deepEqual(await resolve(), ref(tier));
    assert.deepEqual(await resolve(auto, 'primary', 'other'), ref('medium'));
    await prompt('please continue');
    await prompt('');
    session.time = { busy: 2, idle: 1 };
    await prompt('while busy');
    session.time.idle = 3;
    assert.deepEqual(await resolve(), ref(tier));
  }
  assert.equal(calls.length, 4);
  assert.equal(calls[0].state.length, 6000);
  assert.match(calls[0].state, /^token=\[REDACTED\]/);
  assert.doesNotMatch(JSON.stringify([calls, logs]), /canary|private/);
  assert.doesNotMatch(JSON.stringify(logs), /zzzz/);
  await prompt('z'.repeat(7000) + ' BYPASS JEV');
  assert.equal(calls.length, 4);
  assert.deepEqual(await resolve(), ref('medium'));
});

test('manual selections, other providers and auxiliary requests remain unchanged', async () => {
  const { prompt, resolve, calls, session } = await harness();
  await prompt('test');
  for (const kind of ['compaction', 'title', 'generate']) assert.deepEqual(await resolve(auto, kind), auto);
  for (const model of [ref('low'), ref('xhigh'), { ...auto, providerID: 'other' }, { ...auto, variant: undefined }]) {
    session.model = model;
    await prompt('test');
    assert.deepEqual(await resolve(), model);
  }
  session.model = auto;
  session.parentID = 'parent';
  await prompt('child');
  assert.equal(calls.length, 1);
  for (const options of [{ collision: true }, { openai: false }]) {
    const existing = await harness(options);
    await existing.prompt('test');
    assert.deepEqual(await existing.resolve(), auto);
    assert.equal(existing.calls.length, 0);
  }
});

test('invalid decisions, missing models and storage failures avoid an older expensive tier', async () => {
  const { ctx, answer, prompt, resolve } = await harness();
  await prompt('test');
  assert.deepEqual(await resolve(), ref('high'));
  const set = ctx.storage.set;
  ctx.storage.set = async () => { throw new Error('read only'); };
  await prompt('bypass jev');
  assert.deepEqual(await resolve(), ref('medium'));
  ctx.storage.set = set;
  for (const update of [{ confidence: 0.59 }, { confidence: 1, choice: 'invalid' }, { offline: true }]) {
    Object.assign(answer, update);
    await prompt('test');
    assert.deepEqual(await resolve(), ref('medium'));
  }
  const missing = await harness({ astra: false });
  await missing.prompt('test');
  assert.deepEqual(await missing.resolve(), ref('medium'));
});
