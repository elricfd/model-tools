// Measure what Batchwell charges for a repeated large context: if prompt caching is live,
// the second identical prefix comes back with cached_tokens > 0 and a smaller bill.
import { Database } from 'bun:sqlite';

const db = new Database(`${process.env.HOME}/.var/app/com.cherry_ai.CherryStudio/config/CherryStudio/Data/cherrystudio.sqlite`, { readonly: true });
const key = JSON.parse(db.query('select api_keys from user_provider where name=?').get('Batchwell').api_keys).find((k) => k.key).key;

let filler = 'The licence check reads a hardware id and compares it with a signed blob. ';
while (filler.length < 160000) filler += filler.slice(0, 4000);
filler = filler.slice(0, 160000);

const call = async (model, tag) => {
  const t0 = Date.now();
  const res = await fetch('https://api.batchwell.ai/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'system', content: filler }, { role: 'user', content: `Reply with the word ready. ${tag}` }], max_tokens: 32 }),
  });
  const d = await res.json();
  if (!d.usage) return console.log(model, tag, res.status, JSON.stringify(d).slice(0, 200));
  if (tag === 'b') console.log(JSON.stringify(d.usage));
  console.log(`${model.padEnd(42)} ${tag.padEnd(4)} prompt=${d.usage.prompt_tokens} cached=${d.usage.prompt_tokens_details?.cached_tokens ?? '-'} out=${d.usage.completion_tokens} ${Date.now() - t0}ms`);
};

for (const m of ['batchwell/deepseek-v4.1-flash-uncensored', 'batchwell/ergo-uncensored', 'ergo-uncensored']) {
  await call(m, 'a');
  await call(m, 'b');
}
