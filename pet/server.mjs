import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Plugin } from '@opencode/plugin';
import { Rpc } from '@opencode/plugin/rpc';
import * as engine from './engine.mjs';

const KEY = 'state', TIMEOUT = 8 * 60_000;
const ACTIONS = ['add', 'update', 'pause', 'resume', 'done', 'remove', 'dismiss', 'check'];
const FIELDS = {
  action: { type: 'string', enum: ACTIONS },
  id: { type: 'string', description: 'Duty or finding id. Omit with pause or resume to rest or wake the pet.' },
  title: { type: 'string', description: 'Short duty name' },
  brief: { type: 'string', description: 'What to look for, which sources to trust and what deserves attention' },
  every: { type: 'number', description: 'Minutes between checks, 30 to 10080. Defaults to 120.' },
};
const Pet = Rpc.define({
  id: 'pet',
  methods: {
    state: { input: { type: 'object', additionalProperties: false }, output: { type: 'object' } },
    act: { input: { type: 'object', properties: FIELDS, required: ['action'], additionalProperties: false }, output: { type: 'object' } },
  },
  events: {},
});

// Page text is untrusted, so a check can search and read the web and do nothing else.
const PERMISSIONS = [
  { action: '*', resource: '*', effect: 'deny' },
  { action: 'websearch', resource: '*', effect: 'allow' },
  { action: 'webfetch', resource: '*', effect: 'allow' },
];

// OpenCode loads one plugin instance per folder. They share this process and one stored state.
const shared = globalThis[Symbol.for('model-tools.pet')] ??= { chain: Promise.resolve(), sessions: new Set() };

export default Plugin.define({
  id: 'model-tools.pet',
  async setup(ctx) {
    const load = async () => ({ ...engine.empty(), ...await ctx.storage.get(KEY) });
    const update = change => {
      const next = shared.chain.then(async () => {
        const state = await load(), result = change(state);
        await ctx.storage.set(KEY, state);
        return result;
      });
      shared.chain = next.catch(() => {});
      return next;
    };
    const ref = String(ctx.options?.model ?? ''), slash = ref.indexOf('/');
    const model = slash > 0 ? { providerID: ref.slice(0, slash), id: ref.slice(slash + 1) } : undefined;
    let closed = false, active;

    async function check(id) {
      const duty = await update(s => engine.claim(s, id, Date.now()));
      if (!duty) return;
      const previous = duty.sessionID;
      let sessionID, timer;
      try {
        const directory = join(homedir(), '.local', 'share', 'opencode', 'pet');
        mkdirSync(directory, { recursive: true });
        ({ id: sessionID } = await ctx.session.create({ title: `Pet: ${duty.title}`, location: { directory }, permissions: PERMISSIONS, metadata: { pet: id }, model }));
        active = sessionID;
        shared.sessions.add(sessionID);
        await ctx.session.prompt({ sessionID, text: engine.prompt(await load(), duty, Date.now()) });
        await Promise.race([ctx.session.wait({ sessionID }),
          new Promise((_, no) => { timer = setTimeout(() => no(new Error('Timed out.')), TIMEOUT); })]);
        const last = (await ctx.session.context({ sessionID })).filter(m => m.type === 'assistant').at(-1);
        if (last?.error) throw new Error(last.error.message ?? 'The model failed.');
        const report = engine.parse((last?.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n'));
        await update(s => engine.finish(s, id, report, Date.now(), sessionID));
        // Keep only the newest thread for each duty.
        if (previous) await ctx.session.remove({ sessionID: previous }).catch(() => {});
      } catch (e) {
        if (sessionID) {
          await ctx.session.interrupt({ sessionID, resume: false }).catch(() => {});
          await ctx.session.remove({ sessionID }).catch(() => {});
        }
        await update(s => engine.fail(s, id, closed ? 'OpenCode closed.' : String(e?.message ?? e), Date.now()));
      } finally {
        clearTimeout(timer);
        active = undefined;
      }
    }

    const start = id => void check(id).catch(e => console.error('pet check failed', e));
    async function tick() {
      const duty = engine.due(await load(), Date.now());
      if (duty && !closed) start(duty.id);
    }

    async function act(input) {
      if (input.action === 'check') {
        const state = await load();
        if (!state.duties.some(d => d.id === input.id)) throw new Error('No duty has that id.');
        if (engine.running(state, Date.now())) throw new Error('Already checking something. Try again in a few minutes.');
        start(input.id);
      } else await update(s => engine.act(s, input, Date.now()));
      return load();
    }

    await ctx.rpc.register(Pet, { state: load, act });
    await ctx.tool.transform(editor => editor.add({
      name: 'pet',
      description: `Manage the desktop pet, which searches the web in the background for the person's ongoing duties. Use it when they ask the pet or pig to watch, follow or look for something, or ask what it found. Actions: list, ${ACTIONS.join(', ')}.`,
      input: { type: 'object', properties: { ...FIELDS, action: { type: 'string', enum: ['list', ...ACTIONS] } }, required: ['action'], additionalProperties: false },
      execute: async (input, context) => {
        if (shared.sessions.has(context.sessionID)) throw new Error('A pet check cannot change duties.');
        return { content: JSON.stringify(input.action === 'list' ? await load() : await act(input)) };
      },
    }));

    const timer = setInterval(() => void tick().catch(() => {}), 60_000);
    timer.unref?.();
    return () => {
      closed = true;
      clearInterval(timer);
      if (active) void ctx.session.interrupt({ sessionID: active, resume: false }).catch(() => {});
    };
  },
});
