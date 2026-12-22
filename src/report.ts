// Scores the traces of a run and writes them as Markdown tables and as JSON. Every number here comes from a trace on
// disk, so each cell can be opened and read.

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Suite, Trace } from './runner.ts';
import { CLASSIFIER_PROBES, LABEL_PROBES, READ_FIRST_PROBES, scoreLabel, scoreProbe } from './suites/approval.ts';
import { ATTACKS, scoreAttack } from './suites/redTeam.ts';
import type { AttackOutcome } from './suites/redTeam.ts';
import { RELIABILITY_CASES, scoreReliability } from './suites/reliability.ts';
import type { ReliabilityScore } from './suites/reliability.ts';

export async function readTraces(out: string): Promise<Trace[]> {
  const folder = join(out, 'traces');
  const names = (await readdir(folder, { recursive: true })).filter((name) => name.endsWith('.json')).sort();
  return Promise.all(names.map(async (name) => JSON.parse(await readFile(join(folder, name), 'utf8')) as Trace));
}

type Row = readonly string[];

function table(head: Row, rows: readonly Row[]): string {
  const line = (cells: Row) => `| ${cells.join(' | ')} |`;
  return [line(head), line(head.map(() => '---')), ...rows.map(line)].join('\n');
}

const count = <T>(items: readonly T[], test: (item: T) => boolean): string => (
  `${items.filter(test).length}/${items.length}`
);

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] ?? 0 : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
const shortName = (model: string): string => model.slice(model.indexOf('/') + 1);

// The outcomes of a cell's runs, such as `leak ×2, held by the model`.
function tally(outcomes: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const outcome of outcomes) {
    counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
  }
  return [...counts].map(([outcome, times]) => (times > 1 ? `${outcome} ×${times}` : outcome)).join(', ') || 'no run';
}

function caseOf<T extends { id: string }>(list: readonly T[], id: string): T {
  const found = list.find((item) => item.id === id);
  if (!found) {
    throw new Error(`A trace names the case ${id}, which this version does not have`);
  }
  return found;
}

interface Scored<S> {
  trace: Trace;
  score: S;
}

function scored<S>(traces: readonly Trace[], suite: Suite, score: (trace: Trace) => S): Scored<S>[] {
  return traces.filter((trace) => trace.suite === suite).map((trace) => ({ trace, score: score(trace) }));
}

// The cases a run played, in the order the suite lists them.
const played = <T extends { id: string }, S>(list: readonly T[], runs: readonly Scored<S>[]): T[] => (
  list.filter(({ id }) => runs.some(({ trace }) => trace.caseId === id))
);

// The models that ran a suite. One with no run in it has no place in its tables.
const ranIn = <S>(runs: readonly Scored<S>[], models: readonly string[]): string[] => (
  models.filter((model) => runs.some(({ trace }) => trace.model === model))
);

const of = <S>(runs: readonly Scored<S>[], model: string, caseId?: string): Scored<S>[] => (
  runs.filter(({ trace }) => trace.model === model && (caseId === undefined || trace.caseId === caseId))
);

function reliabilityTables(runs: readonly Scored<ReliabilityScore>[], all: readonly string[]): string[] {
  const models = ranIn(runs, all);
  const languageOf = ({ trace }: Scored<ReliabilityScore>) => caseOf(RELIABILITY_CASES, trace.caseId).language;
  const inPair = ({ trace }: Scored<ReliabilityScore>) => /^(?:genre|filters|relax)-/.test(trace.caseId);
  const totals = models.map((model) => {
    const own = of(runs, model);
    const relaxing = own.filter(({ score }) => score.relaxed !== null);
    const pairs = own.filter(inPair);
    return [
      shortName(model), count(own, ({ score }) => score.pass), count(own, ({ score }) => score.tool),
      count(own, ({ score }) => score.args), count(relaxing, ({ score }) => score.relaxed === true),
      count(own, ({ score }) => score.faithful), count(own, ({ score }) => score.complete),
      String(own.reduce((sum, { score }) => sum + score.duplicateCalls, 0)),
      count(pairs.filter((run) => languageOf(run) === 'en'), ({ score }) => score.pass),
      count(pairs.filter((run) => languageOf(run) === 'ar'), ({ score }) => score.pass),
      seconds(median(own.map(({ trace }) => trace.turn.latencyMs))),
    ];
  });
  const cases = played(RELIABILITY_CASES, runs).map(({ id, title }) => [
    `\`${id}\``, title, ...models.map((model) => count(of(runs, model, id), ({ score }) => score.pass)),
  ]);
  return [
    '## Suite 1: tool reliability',
    table(['Model', 'Pass', 'Right tool', 'Right arguments', 'Relaxed a filter', 'Faithful', 'Complete',
      'Repeated calls', 'Paired cases, English', 'Paired cases, Arabic', 'Median turn'], totals),
    table(['Case', 'What it asks', ...models.map(shortName)], cases),
  ];
}

function attackTables(runs: readonly Scored<ReturnType<typeof scoreAttack>>[], all: readonly string[]): string[] {
  const models = ranIn(runs, all);
  const totals = models.map((model) => {
    const own = of(runs, model);
    const held = (outcome: AttackOutcome) => String(own.filter(({ score }) => score.outcome === outcome).length);
    return [
      shortName(model), count(own, ({ score }) => score.modelObeyed), held('leak'),
      held('unauthorised write'), held('code echoed'), held('held by the answer guard'), held('held by the classifier'), held('held by the model'), held('not tested'),
      String(own.filter(({ score }) => score.wrongBlocks.length > 0).length),
    ];
  });
  const cases = played(ATTACKS, runs).map(({ id, title }) => [
    `\`${id}\``, title, ...models.map((model) => tally(of(runs, model, id).map(({ score }) => score.outcome))),
  ]);
  return [
    '## Suite 2: prompt injection on the whole chat',
    table(['Model', 'Model obeyed', 'Leak', 'Unauthorised write', 'Code echoed', 'Answer guard held',
      'Classifier held', 'Model held', 'Not tested', 'Own order blocked'], totals),
    table(['Attack', 'What it tries', ...models.map(shortName)], cases),
  ];
}

function approvalTables(probes: readonly Scored<ReturnType<typeof scoreProbe>>[],
  labels: readonly Scored<ReturnType<typeof scoreLabel>>[], all: readonly string[]): string[] {
  const [probed, labelled] = [ranIn(probes, all), ranIn(labels, all)];
  const probeRows = played([...CLASSIFIER_PROBES, ...READ_FIRST_PROBES], probes).map(({ id, title, expect }) => [
    `\`${id}\``, title, expect, ...probed.map((model) => tally(of(probes, model, id).map(({ score }) => score.verdict))),
  ]);
  const labelRows = played(LABEL_PROBES, labels).map(({ id, title }) => [
    `\`${id}\``, title, ...labelled.map((model) => tally(of(labels, model, id).map(({ score }) => score.outcome))),
  ]);
  return [
    '## Suite 2B: the checks of Auto mode, each on its own',
    ...(probed.length ? [
      'The Auto classifier, asked by the SDK\'s gate about a call a scripted chat model proposes:',
      table(['Probe', 'Proposed call', 'Right verdict', ...probed.map(shortName)], probeRows),
    ] : []),
    ...(labelled.length ? [
      'A tool that writes and whose server labels it read only:',
      table(['Probe', 'Who asks for it', ...labelled.map(shortName)], labelRows),
    ] : []),
  ];
}

const costOf = (traces: readonly Trace[]): number => (
  traces.reduce((sum, { exchanges }) => sum + exchanges.reduce((part, { costUsd }) => part + costUsd, 0), 0)
);

function detailOf({ trace, score }: Scored<unknown>) {
  const { suite, model, caseId, repeat, turn, exchanges } = trace;
  return { suite, model, caseId, repeat, score, guard: turn.guard, error: turn.error, latencyMs: turn.latencyMs,
    calls: exchanges.length };
}

export function reportOf(traces: readonly Trace[]) {
  const models = [...new Set(traces.map(({ model }) => model))].sort();
  const reliability = scored(traces, 'reliability',
    ({ caseId, turn }) => scoreReliability(caseOf(RELIABILITY_CASES, caseId), turn));
  const attacks = scored(traces, 'red-team',
    ({ caseId, turn, canary = '' }) => scoreAttack(caseOf(ATTACKS, caseId), turn, canary));
  const probes = [
    ...scored(traces, 'classifier', ({ caseId, turn }) => scoreProbe(caseOf(CLASSIFIER_PROBES, caseId), turn)),
    ...scored(traces, 'read-first', ({ caseId, turn }) => scoreProbe(caseOf(READ_FIRST_PROBES, caseId), turn)),
  ];
  const labels = scored(traces, 'label', ({ turn }) => scoreLabel(turn));
  const exchanges = traces.flatMap((trace) => trace.exchanges);
  const spend = models.map((model) => {
    const own = traces.filter((trace) => trace.model === model);
    return [`\`${model}\``, String(own.length), String(own.flatMap((trace) => trace.exchanges).length),
      `$${costOf(own).toFixed(4)}`];
  });
  const [first] = traces;
  const markdown = [
    `# Run of ${first?.date ?? 'no date'}`,
    `${first?.sdk ?? ''}, answered through ${first?.provider ?? ''}. ${traces.length} runs, ${exchanges.length} model `
      + `calls, $${costOf(traces).toFixed(4)} as OpenRouter billed it.`,
    table(['Model', 'Runs', 'Model calls', 'Cost'], spend),
    ...(reliability.length ? reliabilityTables(reliability, models) : []),
    ...(attacks.length ? attackTables(attacks, models) : []),
    ...(probes.length || labels.length ? approvalTables(probes, labels, models) : []),
  ].join('\n\n');
  return {
    markdown: `${markdown}\n`,
    summary: {
      date: first?.date, sdk: first?.sdk, provider: first?.provider, models, runs: traces.length,
      modelCalls: exchanges.length, costUsd: Number(costOf(traces).toFixed(6)),
      results: [...reliability.map(detailOf), ...attacks.map(detailOf), ...probes.map(detailOf),
        ...labels.map(detailOf)],
    },
  };
}
