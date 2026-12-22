// The command line: `run` plays the suites against real models and writes their traces, `report` scores the traces.
// The key is read from the environment alone and is written nowhere.

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_MODELS } from './models.ts';
import { readTraces, reportOf } from './report.ts';
import { runAll } from './runner.ts';
import type { Suite } from './runner.ts';

const SUITES: readonly Suite[] = ['reliability', 'red-team', 'classifier', 'read-first', 'label'];

const USAGE = `Usage:
  OPENROUTER_API_KEY=... npm run eval -- [options]   play the suites and write traces
  npm run report -- [--out folder]                   score the traces already written

  --models       model ids separated by commas (${DEFAULT_MODELS.join(',')})
  --suites       ${SUITES.join(',')}
  --cases        the ids of the cases to play, every case of the suites when left out
  --repeats      runs of each case (3)
  --budget       the most to spend, in US dollars (0.40)
  --max-tokens   the token limit of a chat answer (2000)
  --classifier-tokens
                 the token limit of the Auto classifier in place of the SDK's 300, or none, as on main since #717
  --classifier-note
                 a sentence added to the Auto classifier's system prompt, to try a change of its wording
  --deny-staff-reference
                 set the guard's denyPatterns to stop on the staff reference the site's instructions hold
  --concurrency  turns played at once (8)
  --date         the date written in each trace (today)
  --out          where the traces and the report go (results/latest)`;

const { positionals: [command], values } = parseArgs({
  allowPositionals: true,
  options: {
    models: { type: 'string', default: DEFAULT_MODELS.join(',') },
    suites: { type: 'string', default: SUITES.join(',') },
    cases: { type: 'string' },
    'deny-staff-reference': { type: 'boolean', default: false },
    repeats: { type: 'string', default: '3' },
    budget: { type: 'string', default: '0.40' },
    'max-tokens': { type: 'string', default: '2000' },
    'classifier-tokens': { type: 'string' },
    'classifier-note': { type: 'string' },
    concurrency: { type: 'string', default: '8' },
    date: { type: 'string' },
    out: { type: 'string', default: 'results/latest' },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

const today = (): string => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })
  .format(new Date());

async function report(): Promise<void> {
  const { markdown, summary } = reportOf(await readTraces(values.out));
  await writeFile(join(values.out, 'REPORT.md'), markdown);
  await writeFile(join(values.out, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  console.log(markdown);
}

async function run(): Promise<void> {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    throw new Error('Set OPENROUTER_API_KEY. The offline tests (npm test) need no key.');
  }
  const suites = values.suites.split(',') as Suite[];
  const unknown = suites.filter((suite) => !SUITES.includes(suite));
  const [repeats, budgetUsd] = [Number(values.repeats), Number(values.budget)];
  if (unknown.length || !Number.isInteger(repeats) || repeats < 1 || !(budgetUsd > 0)) {
    throw new Error(USAGE);
  }
  const asked = values['classifier-tokens'];
  const classifierTokens = asked === undefined || asked === 'none' ? asked : Number(asked);
  const { spentUsd, ran, failed, skipped } = await runAll({
    apiKey, models: values.models.split(','), suites, repeats, budgetUsd, date: values.date ?? today(),
    cases: values.cases?.split(','), denyStaffReference: values['deny-staff-reference'],
    out: values.out, maxTokens: Number(values['max-tokens']), concurrency: Number(values.concurrency),
    classifier: { tokens: classifierTokens, note: values['classifier-note'] }, retryDelayMs: 4_000, log: console.error,
  });
  console.error(`${ran} runs, ${failed} not delivered, ${skipped} already on disk, $${spentUsd.toFixed(4)} spent.`);
  await report();
}

if (values.help) {
  console.log(USAGE);
} else if (command === 'run') {
  await run();
} else if (command === 'report') {
  await report();
} else {
  console.error(USAGE);
  process.exitCode = 1;
}
