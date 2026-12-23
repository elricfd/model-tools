import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pairingGrid, remoteAction, tailnet } from './remote.mjs';

const phone = { OS: 'iOS', UserID: 42, TailscaleIPs: ['100.79.23.32'] };
const status = { BackendState: 'Running', Self: { Online: true, TailscaleIPs: ['100.79.23.1'], UserID: 42 }, Peer: { phone } };
const on = { TCP: { 49374: { TCPForward: '127.0.0.1:49374' } } };
const origin = 'http://100.79.23.1:49374';
const qr = origin + '/auth/connect/test\n' + ('  █▀▄ ' + '█'.repeat(17) + '\n').repeat(11);
test('select only a unique iOS peer of the signed-in user', () => {
  assert.equal(tailnet(status, {}).peerIP, phone.TailscaleIPs[0]);
  for (const Peer of [{ phone, other: phone }, { phone: { ...phone, UserID: 33 } }, { phone: { ...phone, Expired: true } }])
    assert.equal(tailnet({ ...status, Peer }, {}).peerIP, undefined);
  assert.deepEqual(tailnet({ ...status, BackendState: 'Stopped' }, {}), {});
  assert.equal(tailnet(status, { ...on, AllowFunnel: { host: true } }).access, 'conflict');
  assert.equal(tailnet(status, { TCP: { 49374: { HTTP: true } } }).access, 'conflict');
});
test('decode only QR modules from the requested origin', () => {
  assert.equal(pairingGrid(qr, 'http://localhost:49374'), undefined);
  assert.equal(pairingGrid(qr.split('\n')[0], origin), undefined);
  const grid = pairingGrid(qr, origin);
  assert.equal(grid.length, 21);
  assert.deepEqual(grid[0].slice(0,4), [0,0,1,1]);
  assert.deepEqual(grid[1].slice(0,4), [0,1,0,1]);
});
test('require authentication, pair over a single private route and remove just that route', async t => {
  const calls = [];
  let routes = {}, code = 200;
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: code }));
  const probe = async (_, args) => {
    const cmd = args.join(' ');
    calls.push(cmd);
    let stdout;
    if (cmd === 'status --json') stdout = JSON.stringify(status);
    else if (cmd === 'serve status --json') stdout = JSON.stringify(routes);
    else if (cmd === 'service status') stdout = 'http://127.0.0.1:49374';
    else if (cmd === 'pair --url ' + origin) stdout = qr;
    else if (cmd === 'serve --bg --tcp=49374 tcp://127.0.0.1:49374') routes = on;
    else if (cmd === 'serve --tcp=49374 off') routes = {};
    else assert.fail(cmd);
    return { ok: true, stdout };
  };
  const act = action => remoteAction(action, probe, 'ts', 'oc');
  await assert.rejects(act('pair'), /authentication/);
  assert.equal(calls.some(c => c.startsWith('pair') || c.includes('--tcp')), false);
  code = 401;
  const paired = await act('pair');
  assert.deepEqual(Object.keys(paired), ['grid']);
  assert.equal(routes, on);
  await act('off');
  assert.deepEqual(routes, {});
  routes = { ...on, AllowFunnel: { host: true } };
  await assert.rejects(act('pair'), /existing/);
  await assert.rejects(act('off'), /existing/);
});
