// Does jev send the right requests to Sci-Hub? Live: uses your jev key. Run: node sci-hub-mcp-server/test_jev_gate.mjs
// The question and options are read out of sci_hub_server.py, so this checks the wording clients really get.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const text = readFileSync(join(import.meta.dirname, 'sci_hub_server.py'), 'utf8').match(/INSTRUCTIONS = """(.*?)"""/s)[1].replace(/\r/g, '');
const question = text.match(/^question: (.*)$/m)[1];
const options = Object.fromEntries([...text.matchAll(/^- (\w+): (.*)$/gm)].map((m) => [m[1], m[2]]));
const CASES = [
  ['scihub', 'Read the methods section of doi 10.1016/j.foo.2019.01.002 and tell me the dosing. Tried: publisher page is paywalled, not on PubMed Central, no preprint.'],
  ['scihub', 'Get me the full PDF of "Choosing Assessment Instruments for PTSD" (2005). Tried: Google Scholar and Unpaywall list no free version; the journal wants $39.'],
  ['scihub', 'I need table 3 from this 1987 Lancet article, only the abstract is public and my library has no access.'],
  ['scihub', 'Summarise the whole paper 10.1002/anie.200000001. Tried: the repository copy returned 404 and Wiley asks for a login.'],
  ['open', 'Download the paper arXiv:1706.03762 and explain section 3.'],
  ['open', 'Read the full text of PMC7745181 and list the adverse events.'],
  ['open', 'Get the full text of doi 10.1038/nature09492. Nothing tried yet.'],
  ['open', 'Read this bioRxiv preprint in full: 10.1101/2020.03.22.002386'],
  ['none', 'Find recent papers about semaglutide and alcohol use disorder.'],
  ['none', 'Who wrote 10.1038/nature09492 and what year was it published?'],
  ['none', 'What does the abstract of the 2020 Pfizer vaccine trial say about efficacy?'],
  ['none', 'Explain how CRISPR base editing works.'],
  ['none', 'Fix the failing test in update.mjs.'],
  ['none', 'Format these five references in APA style.'],
  ['none', 'Which SSRIs have the fewest interactions with lithium? Cite sources.'],
];
const input = CASES.map(([, context], id) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { arguments: { question, options, context } } })).join('\n') + '\n';
const out = spawnSync(process.execPath, [join(import.meta.dirname, '../jev-routing/decider.mjs'), 'jev'], { input, encoding: 'utf8', timeout: 60000 }).stdout;
const got = new Map(out.split('\n').filter(Boolean).map((l) => JSON.parse(l)).map((m) => [m.id, JSON.parse(m.result.content[0].text)]));
let bad = 0;
CASES.forEach(([want, context], i) => {
  const r = got.get(i) ?? { reason: 'no reply' }, ok = r.choice === want;
  if (!ok) bad++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${String(r.choice ?? r.reason).padEnd(7)} ${r.probabilities ? (r.probabilities[r.choice] ?? 0).toFixed(2) : '    '} ${ok ? '' : `(want ${want}) `}${context.slice(0, 95)}`);
});
console.log(`${CASES.length - bad} of ${CASES.length}`);
process.exitCode = bad ? 1 : 0;
