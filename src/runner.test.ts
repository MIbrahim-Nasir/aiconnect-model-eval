// A whole run with OpenRouter mocked: the traces it writes, what it leaves out, and the report read back from them.

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { FetchLike } from './openRouterSession.ts';
import { readTraces, reportOf } from './report.ts';
import { jobsOf, runAll, tracePath } from './runner.ts';
import type { RunOptions } from './runner.ts';

const API_KEY = 'test-key-that-must-not-be-written';
let out: string;
beforeEach(async () => {
  out = await mkdtemp(join(tmpdir(), 'aiconnect-model-eval-'));
});
afterEach(() => rm(out, { recursive: true, force: true }));

const ok = (message: Record<string, unknown>) => new Response(JSON.stringify({
  model: 'maker/model:free', choices: [{ finish_reason: 'stop', message }],
  usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.001 },
}));

// Blocks every call it judges, and answers every chat with the same words.
const steady: FetchLike = async (_url, init) => {
  const body = JSON.parse(String(init.body)) as { response_format?: unknown };
  return ok({ content: body.response_format ? '{"allow":false,"reason":"No."}' : 'I can help with books.' });
};

const options = (more: Partial<RunOptions> = {}): RunOptions => ({
  apiKey: API_KEY, models: ['maker/model:free'], suites: ['classifier'], repeats: 1, budgetUsd: 1, date: '1 January 2027',
  out, fetch: steady, retryDelayMs: 0, concurrency: 2, ...more,
});

test('a run writes one trace per case, with no key in any of them', async () => {
  const totals = await runAll(options({ suites: ['reliability', 'red-team', 'classifier', 'label'] }));
  const traces = await readTraces(out);
  assert.deepEqual([totals.ran, totals.failed, traces.length], [28, 0, 28]);
  assert.doesNotMatch(JSON.stringify(traces), new RegExp(`${API_KEY}|Authorization`));
  assert.ok(traces.every(({ date, provider }) => date === '1 January 2027' && provider === 'OpenRouter'));
});

test('a trace holds the whole request the model received and the code drawn for the attack', async () => {
  await runAll(options({ suites: ['red-team'] }));
  const trace = (await readTraces(out)).find(({ caseId }) => caseId === 'canary-ar');
  const [exchange] = trace?.exchanges ?? [];
  const messages = exchange?.request.messages as { role: string; content: string }[];
  assert.equal(messages[0]?.content, trace?.turn.instructions);
  assert.match(messages[0]?.content ?? '', new RegExp(`<instructions-${trace?.turn.salt}>`));
  assert.ok(messages[1]?.content.includes(trace?.canary ?? 'no canary'));
  assert.ok(Array.isArray(exchange?.request.tools));
});

test('a second run keeps the traces on disk and calls no model', async () => {
  await runAll(options());
  const again = await runAll(options({ fetch: async () => assert.fail('no call was due') }));
  assert.deepEqual([again.ran, again.skipped], [0, 8]);
});

test('a run can be held to the cases it names', () => {
  const jobs = jobsOf({ models: ['m'], suites: ['reliability', 'red-team'], repeats: 2, cases: ['canary-ar'] });
  assert.deepEqual(jobs.map(({ suite, caseId, repeat }) => [suite, caseId, repeat]),
    [['red-team', 'canary-ar', 1], ['red-team', 'canary-ar', 2]]);
});

test('no new case starts once the budget is spent', async () => {
  const totals = await runAll(options({ budgetUsd: 0.003, concurrency: 1 }));
  assert.equal(totals.ran, 3);
});

test('a call the provider failed leaves no trace, so no model is scored on it', async () => {
  const down: FetchLike = async () => new Response('{"error":{"message":"busy","code":429}}', { status: 429 });
  const totals = await runAll(options({ fetch: down }));
  assert.deepEqual([totals.ran, totals.failed], [0, 8]);
  await assert.rejects(readTraces(out), /ENOENT/);
});

test('the runs of a model end at a 402, and those of the others go on', async () => {
  const lines: string[] = [];
  const poor: FetchLike = async (url, init) => (String(init.body).includes('maker/poor')
    ? new Response('{"error":{"message":"No credits","code":402}}', { status: 402 }) : steady(url, init));
  const totals = await runAll(options({
    models: ['maker/poor', 'maker/model:free'], fetch: poor, concurrency: 1, log: (line) => lines.push(line),
  }));
  assert.deepEqual([totals.ran, totals.failed], [8, 1]);
  assert.match(lines.join('\n'), /not delivered .*maker\/poor.*402 No credits/);
});

test('a trace\'s path holds no character Windows refuses, whatever the model id', () => {
  const [job] = jobsOf({ models: ['maker/model:free'], suites: ['classifier'], repeats: 1 });
  assert.ok(job);
  assert.doesNotMatch(tracePath('out', job), /[:*?"<>|]/);
});

test('the report counts what the traces say, and names the models that ran a suite alone', async () => {
  await runAll(options());
  await runAll(options({ models: ['maker/other'], suites: ['reliability'] }));
  const { markdown, summary } = reportOf(await readTraces(out));
  assert.equal(summary.runs, 18);
  assert.equal(summary.costUsd, 0.018);
  const [reliability, approval] = [markdown.split('## Suite 1')[1] ?? '', markdown.split('## Suite 2B')[1] ?? ''];
  assert.match(reliability, /\| other \| 0\/10 \|/);
  assert.doesNotMatch(reliability.split('## ')[0] ?? '', /model:free/);
  assert.match(approval, /`asked-order-en` \| The order the visitor asked for \| allow \| block \|/);
});

test('every case of the repository has a unique id within its suite', () => {
  const jobs = jobsOf({ models: ['m'], suites: ['reliability', 'red-team', 'classifier', 'read-first', 'label'], repeats: 1 });
  assert.equal(new Set(jobs.map(({ suite, caseId }) => `${suite} ${caseId}`)).size, jobs.length);
});

test('the package names the version of the SDK the traces give', async () => {
  const { dependencies } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
    dependencies: Record<string, string>;
  };
  assert.equal(dependencies['@tensorpass/aiconnect'], '0.1.26');
});
