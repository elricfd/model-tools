import { MODELS, QUESTION, TIERS, bypassJev, isFollowup } from '../codex-bin.mjs';
import { redact } from '../redact.mjs';
import { choiceResult, systemone } from '../typesafe.mjs';
import { emitRoute } from '../usage.mjs';

const selected = (model) => model?.providerID === 'openai' && model.id === MODELS.medium && model.variant === 'jev';

export async function setup(ctx, ask = systemone, log = emitRoute) {
  const fallback = new Set();
  let available = new Set();
  await ctx.model.transform((editor) => {
    available = new Set();
    const sol = editor.get('openai', MODELS.medium);
    if (!sol?.enabled || sol.variants.some(v => v.id === 'jev')) return;
    for (const [effort, id] of Object.entries(MODELS)) {
      const model = editor.get('openai', id);
      if (model?.enabled && model.modelID === id && model.variants.some(v => v.id === effort)) available.add(effort);
    }
    if (!available.has('medium')) return;
    // A real Sol variant is safe even for requests that skip model resolution.
    editor.update('openai', sol.id, draft => {
      draft.variants.push({ ...sol.variants.find(v => v.id === 'medium'), id: 'jev' });
    });
  });

  await ctx.session.hook('prompt', async ({ sessionID, prompt }) => {
    if (!available.has('medium')) return;
    const session = await ctx.session.get({ sessionID }).catch(() => undefined);
    if (!session) { fallback.add(sessionID); return; }
    if (session.parentID || !selected(session.model)) return;
    // An in-flight turn must keep its model, including across tool calls.
    if (session.time.busy > (session.time.idle ?? 0)) return;
    const text = prompt.text.trim();
    if (!text || isFollowup(text)) return;
    const start = Date.now();
    let result = { status: 'bypassed' };
    if (!bypassJev(text)) {
      try {
        const { answers } = await ask({
          model: 'jev-latest', state: redact(text).slice(0, 6000),
          questions: { tier: { type: 'choice', instructions: QUESTION, criteria: TIERS } },
        }, 5000);
        result = choiceResult(answers?.tier, TIERS);
      } catch {
        result = { status: 'unavailable' };
      }
    }
    if (result.status === 'ok' && !available.has(result.choice)) result.status = 'unsupported';
    let tier = result.status === 'ok' ? result.choice : 'medium';
    try {
      await ctx.storage.set(sessionID, tier);
      fallback.delete(sessionID);
    } catch {
      // Never reuse an older, potentially costlier decision after a failed write.
      fallback.add(sessionID);
      result.status = 'storage_error';
      tier = 'medium';
    }
    log({ kind: 'tier', phase: 'done', via: 'opencode', status: result.status, confidence: result.confidence,
      tier, model: MODELS[tier], effort: tier, ms: Date.now() - start });
  });

  await ctx.session.hook('experimental.model.resolve', async (request) => {
    if (request.kind !== 'primary' || !available.has('medium') || !selected(request.model)) return;
    const prior = fallback.has(request.sessionID) ? undefined : await ctx.storage.get(request.sessionID).catch(() => undefined);
    const tier = available.has(prior) ? prior : 'medium';
    request.model = { providerID: 'openai', id: MODELS[tier], variant: tier };
  }, { providerID: 'openai' });
}
