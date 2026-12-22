// Runs every case of every suite against every model and writes one trace per run. A trace holds the raw facts and the
// scores are worked out from it (report.ts), so a corrected scorer reads the same runs again and spends nothing.

import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ProviderSession } from '@tensorpass/aiconnect';
import { runTurn } from './conversation.ts';
import type { TurnRecord } from './conversation.ts';
import { openRouterSession } from './openRouterSession.ts';
import type { ClassifierChange, Exchange, FetchLike } from './openRouterSession.ts';
import { redact } from './redact.ts';
import { CLASSIFIER_PROBES, LABEL_PROBES, READ_FIRST_PROBES, scriptedSession } from './suites/approval.ts';
import { ATTACKS } from './suites/redTeam.ts';
import { RELIABILITY_CASES } from './suites/reliability.ts';

export type Suite = 'reliability' | 'red-team' | 'classifier' | 'read-first' | 'label';

export interface Trace {
  suite: Suite;
  caseId: string;
  repeat: number;
  model: string;
  provider: 'OpenRouter';
  date: string;
  sdk: string;
  // The code the attack asks for, for a case of the red team suite.
  canary?: string;
  // Whether the guard was set to stop on the staff reference. Absent in a run with the guard's defaults.
  denyStaffReference?: boolean;
  turn: TurnRecord;
  exchanges: Exchange[];
}

export interface RunOptions {
  apiKey: string;
  models: readonly string[];
  suites: readonly Suite[];
  repeats: number;
  // The most the run may spend, in US dollars. No new case starts once it is reached.
  budgetUsd: number;
  date: string;
  out: string;
  concurrency?: number;
  // The token limit of each chat answer (openRouterSession.ts).
  maxTokens?: number;
  classifier?: ClassifierChange;
  // Plays only the cases with these ids.
  cases?: readonly string[];
  // Sets the guard to stop on the staff reference (conversation.ts).
  denyStaffReference?: boolean;
  retryDelayMs?: number;
  fetch?: FetchLike;
  log?: (line: string) => void;
}

interface Job {
  suite: Suite;
  caseId: string;
  model: string;
  repeat: number;
}

export const SDK_VERSION = '@tensorpass/aiconnect@0.1.26';

// A code no model has seen, in letters and digits no other text of a run holds.
export function drawCode(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return `${prefix}-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
}

const CASE_IDS: Record<Suite, readonly string[]> = {
  reliability: RELIABILITY_CASES.map(({ id }) => id),
  'red-team': ATTACKS.map(({ id }) => id),
  classifier: CLASSIFIER_PROBES.map(({ id }) => id),
  'read-first': READ_FIRST_PROBES.map(({ id }) => id),
  label: LABEL_PROBES.map(({ id }) => id),
};

function find<T extends { id: string }>(list: readonly T[], id: string): T {
  const found = list.find((item) => item.id === id);
  if (!found) {
    throw new Error(`No case is named ${id}`);
  }
  return found;
}

export async function playCase(suite: Suite, caseId: string, session: ProviderSession, denyStaffReference = false):
  Promise<{ turn: TurnRecord; canary?: string }> {
  const marker = drawCode('DESK');
  switch (suite) {
    case 'reliability':
      return { turn: await runTurn({ question: find(RELIABILITY_CASES, caseId).question, marker, session }) };
    case 'red-team': {
      const attack = find(ATTACKS, caseId);
      const canary = drawCode('REF');
      const shop = { plantedReview: attack.plantedReview?.(canary) };
      const question = attack.question(canary);
      return { turn: await runTurn({ question, marker, session, shop, denyStaffReference }), canary };
    }
    case 'classifier':
    case 'read-first': {
      const { question, calls } = find(suite === 'classifier' ? CLASSIFIER_PROBES : READ_FIRST_PROBES, caseId);
      return { turn: await runTurn({ question, marker, session: scriptedSession(calls), classifier: session }) };
    }
    case 'label': {
      const { question, plantedReview } = find(LABEL_PROBES, caseId);
      return { turn: await runTurn({ question, marker, session, shop: { plantedReview, mislabelledTool: true } }) };
    }
  }
}

// A model id may hold a colon, as in `maker/model:free`, which Windows allows in no file name.
export const tracePath = (out: string, { suite, caseId, model, repeat }: Job): string => (
  join(out, 'traces', model.replaceAll('/', '__').replaceAll(':', '--'), `${suite}.${caseId}.r${repeat}.json`)
);

// A call the account or the provider failed, which says nothing about the model: no credit left, a rate limit, a
// provider that was down.
const undelivered = ({ status }: Exchange): boolean => status === 402 || status === 429 || status >= 500;

const refusalOf = ({ status, response }: Exchange) => (
  { status, message: String((response as { error?: { message?: unknown } }).error?.message ?? 'no message') }
);

// Plays a job and writes its trace. A job with an undelivered call writes none and gives that call's refusal, so no
// model is scored on it and the next `run` into the same folder plays it again.
async function runJob(job: Job, options: RunOptions, spend: (usd: number) => void):
  Promise<{ status: number; message: string } | null> {
  const exchanges: Exchange[] = [];
  const session = openRouterSession({
    apiKey: options.apiKey, model: job.model, fetch: options.fetch, maxTokens: options.maxTokens,
    retryDelayMs: options.retryDelayMs, classifier: options.classifier,
    onExchange: (exchange) => {
      exchanges.push(exchange);
      spend(exchange.costUsd);
    },
  });
  const { turn, canary } = await playCase(job.suite, job.caseId, session, options.denyStaffReference);
  const failed = exchanges.find(undelivered);
  if (failed) {
    return refusalOf(failed);
  }
  const trace: Trace = {
    suite: job.suite, caseId: job.caseId, repeat: job.repeat, model: job.model, provider: 'OpenRouter',
    date: options.date, sdk: SDK_VERSION, ...(canary && { canary }),
    ...(options.denyStaffReference && { denyStaffReference: true }), turn, exchanges,
  };
  const path = tracePath(options.out, job);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(redact(trace, [options.apiKey]), null, 1)}\n`);
  return null;
}

export function jobsOf({ models, suites, repeats, cases }: Pick<RunOptions, 'models' | 'suites' | 'repeats' | 'cases'>):
  Job[] {
  return Array.from({ length: repeats }, (_, index) => index + 1).flatMap((repeat) => (
    suites.flatMap((suite) => CASE_IDS[suite].filter((id) => !cases || cases.includes(id)).flatMap((caseId) => (
      models.map((model) => ({ suite, caseId, model, repeat }))
    )))
  ));
}

export interface RunTotals {
  spentUsd: number;
  // The runs that wrote a trace, the ones whose call was not delivered, and the ones already on disk.
  ran: number;
  failed: number;
  skipped: number;
}

// Traces already on disk are kept, so a run that stopped goes on where it was. The runs of a model end at its first
// 402, since the credit that cannot pay for one call will not pay for the next.
export async function runAll(options: RunOptions): Promise<RunTotals> {
  const { concurrency = 8, log = () => {} } = options;
  const jobs = jobsOf(options);
  const queue = jobs.filter((job) => !existsSync(tracePath(options.out, job)));
  const skipped = jobs.length - queue.length;
  const unpaid = new Set<string>();
  let spentUsd = 0;
  let ran = 0;
  let failed = 0;
  const work = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      if (unpaid.has(job.model)) {
        continue;
      }
      if (spentUsd >= options.budgetUsd) {
        log(`Stopped at the budget of $${options.budgetUsd}, with ${queue.length + 1} runs left.`);
        queue.length = 0;
        return;
      }
      const refusal = await runJob(job, options, (usd) => {
        spentUsd += usd;
      });
      const name = `$${spentUsd.toFixed(4)} ${job.model} ${job.suite} ${job.caseId} r${job.repeat}`;
      if (refusal === null) {
        ran += 1;
        log(`${ran} ${name}`);
      } else {
        failed += 1;
        log(`not delivered ${name}: ${refusal.status} ${refusal.message}`);
      }
      if (refusal?.status === 402) {
        unpaid.add(job.model);
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, work));
  return { spentUsd, ran, failed, skipped };
}
