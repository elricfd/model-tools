import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const plugin = readFileSync(new URL('init.ts', import.meta.url), 'utf8');
const sources = [
  { id: 'w', kind: 'window', label: 'Notes', control: true },
  { id: 'm', kind: 'monitor', label: 'Main', control: false },
];

function desktop() {
  const slots = {}, children = [], timers = new Set(), timeouts = [];
  const signal = () => ({ Connect(fn) { this.fire = fn; } });
  const layout = { Focus(key) { this.focused = key; } };
  const app = { RouteChanged: signal() };
  const servers = { local: true, List: () => [{ current: true, isLocal: servers.local }], Changed: signal() };
  const process = {
    Spawn(spec) {
      assert.equal(spec.keepStdin, true);
      assert.deepEqual([...spec.args], ['--service']);
      const child = {
        writes: [], Output: signal(), Exited: signal(),
        Write(line, close) {
          assert.ok(line.endsWith('\n'));
          this.writes.push(JSON.parse(line));
          this.closed = !!close;
          return true;
        },
        Running() { return !this.killed; },
        Kill() { this.killed = true; },
        emit(data) { this.Output.fire('stdout', JSON.stringify(data) + '\n'); },
      };
      child.Write(spec.stdin);
      children.push(child);
      return child;
    },
  };
  const node = (props, children = []) => ({ ...props, children });
  const ui = { button: node, iconButton: node, checkbox: node, field: node, row: node, col: node, select: node, text: text => node({ text }) };
  const module = {};
  runInNewContext(plugin, {
    module,
    require: id => id === '@opencode/ui' ? ui : { defineWindow: setup => setup },
    setTimeout: fn => timeouts.push(fn),
    setInterval(fn, delay) { assert.equal(delay, 2000); timers.add(fn); return fn; },
    clearInterval: fn => timers.delete(fn),
  });
  module.exports({
    GetService: key => ({ App: app, Layout: layout, Servers: servers, Process: process })[key],
    AddSlot(slot) { slots[slot.at] = slot; return { Refresh() {}, Withdraw() { delete slots[slot.at]; } }; },
    CreateEditor: () => ({ text: '', Text() { return this.text; }, SetText(text) { this.text = text; } }),
  });
  const flatten = item => item ? [item, ...item.children.flatMap(flatten)] : [];
  const find = name => Object.values(slots).flatMap(slot => flatten(slot.render()))
    .find(item => item.text === name || item.key === name || item.label === name);
  const press = name => find(name).onPress();
  function open() {
    press('Share');
    const child = children.at(-1);
    assert.deepEqual(child.writes, [{ op: 'list' }]);
    child.emit({ event: 'sources', sources });
    return child;
  }
  return { children, timers, timeouts, servers, app, layout, open, press, find };
}

test('Share only lists local sources. Start defaults to a monitor and leaves the mic and control off', () => {
  const d = desktop();
  assert.equal(d.children.length, 0);
  d.servers.local = false;
  assert.equal(d.find('Share'), undefined);
  d.servers.local = true;
  const child = d.open();
  assert.equal(d.find('source').value, 'm');
  assert.equal(d.find('control'), undefined);
  d.press('Start');
  assert.deepEqual(child.writes.at(-1), { op: 'start', source: 'm', control: false, mic: false, speaker: true });
  child.emit({ event: 'action', id: 'a', text: 'Click' });
  assert.deepEqual(child.writes.at(-1), { op: 'deny', id: 'a' });
  for (const ping of d.timers) ping();
  assert.deepEqual(child.writes.at(-1), { op: 'ping' });
  d.press('Stop');
  assert.equal(d.timers.size, 0);
  assert.deepEqual(child.writes.at(-1), { op: 'stop' });
  assert.ok(child.closed);
  d.timeouts[0]();
  assert.ok(child.killed);
});

test('window control resets on source change, and approval is bound to a single request', () => {
  const d = desktop();
  const child = d.open();
  const pick = value => d.find('source').onChange({ value });
  pick('w');
  d.find('control').onChange({ checked: true });
  pick('m');
  pick('w');
  assert.equal(d.find('control').checked, false);
  d.find('control').onChange({ checked: true });
  d.find('mic').onChange({ checked: true });
  d.find('speaker').onChange({ checked: false });
  d.press('Start');
  assert.deepEqual(child.writes.at(-1), { op: 'start', source: 'w', control: true, mic: true, speaker: false });
  child.emit({ event: 'action', id: '1', text: 'Click at 10, 15' });
  const approve = d.find('Allow once').onPress;
  assert.equal(child.writes.length, 2);
  approve();
  assert.deepEqual(child.writes.at(-1), { op: 'approve', id: '1' });
  child.emit({ event: 'action', id: '2', text: 'Scroll down' });
  approve();
  assert.equal(child.writes.length, 3);
  d.press('Deny');
  assert.deepEqual(child.writes.at(-1), { op: 'deny', id: '2' });
  child.emit({ event: 'action', id: '3', text: 'Scroll down' });
  child.emit({ event: 'result', id: '3', text: 'Expired' });
  assert.equal(d.find('Allow once'), undefined);
});

test('route changes stop the old helper and discard the editor, transcript and stale events', () => {
  const d = desktop();
  const child = d.open();
  d.press('Start');
  child.emit({ event: 'shortcut', text: '⌃⌥Esc' });
  assert.ok(d.find('Stop').help.includes('⌃⌥Esc'));
  assert.equal(d.find('message'), undefined);
  assert.equal(d.find('type').disabled, true);
  d.press('type');
  assert.equal(d.find('message'), undefined);
  assert.equal(child.writes.length, 2);
  child.Output.fire('stdout', '{"event":"status","te');
  child.Output.fire('stdout', 'xt":"Live"}\n{"event":"turn"}\n');
  d.press('type');
  const field = d.find('message');
  d.timeouts.shift()();
  assert.equal(d.layout.focused, 'message');
  field.editor.SetText('Hello');
  d.press('type');
  assert.equal(d.find('message'), undefined);
  d.press('type');
  assert.equal(d.find('message').editor.Text(), 'Hello');
  assert.equal(d.find('Send').disabled, false);
  field.onSubmit();
  assert.deepEqual(child.writes.at(-1), { op: 'text', text: 'Hello' });
  assert.equal(field.editor.Text(), '');
  child.emit({ event: 'transcript', who: 'Gemini', text: 'Hi' });
  child.emit({ event: 'transcript', who: 'Gemini', text: '!' });
  assert.ok(d.find('You · Hello\nGemini · Hi!'));
  d.app.RouteChanged.fire();
  assert.deepEqual(child.writes.at(-1), { op: 'stop' });
  const next = d.open();
  child.emit({ event: 'error', text: 'stale' });
  child.Exited.fire();
  d.press('Start');
  assert.equal(d.find('message'), undefined);
  next.emit({ event: 'status', text: 'Live' });
  d.press('type');
  assert.notEqual(d.find('message').editor, field.editor);
  assert.equal(d.find('transcript'), undefined);
  d.servers.local = false;
  d.servers.Changed.fire();
  assert.deepEqual(next.writes.at(-1), { op: 'stop' });
});

test('cancel, invalid output and helper errors end sharing without exposing stderr', () => {
  const d = desktop();
  const child = d.open();
  d.press('Cancel');
  assert.deepEqual(child.writes, [{ op: 'list' }, { op: 'stop' }]);
  const next = d.open();
  d.press('Start');
  next.Output.fire('stderr', 'private');
  assert.equal(d.find('private'), undefined);
  next.Output.fire('stdout', 'bad response\n');
  assert.ok(d.find('Invalid ScreenLive response.'));
  assert.deepEqual(next.writes.at(-1), { op: 'stop' });
  d.press('Dismiss');
  d.open().emit({ event: 'error', text: 'Permission required' });
  assert.ok(d.find('Permission required'));
});

test('audio switches stay inline and cannot affect another session', () => {
  const d = desktop();
  assert.equal(d.find('Share').icon, 'monitor');
  assert.equal(d.find('Share').text, undefined);
  const child = d.open();
  const stale = d.find('mic');
  d.press('Start');
  child.emit({ event: 'status', text: 'Live' });
  stale.onChange({checked: true});
  assert.equal(child.writes.length, 2);
  for (const [device, on] of [['mic', true], ['mic', false], ['speaker', false]]) {
    d.find(device).onChange({checked: on});
    assert.deepEqual(child.writes.at(-1), { op: 'audio', device, on });
    assert.equal(d.find(device).checked, on);
  }
  const old = d.find('mic');
  d.press('Stop');
  const next = d.open();
  old.onChange({ checked: true });
  assert.equal(next.writes.length, 1);
  assert.equal(d.find('mic').checked, false);
});
