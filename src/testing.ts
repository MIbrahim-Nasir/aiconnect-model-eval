// What the offline tests share: a model that answers from a script, and a `fetch` that answers as OpenRouter does.

import type { ChatRequest, ChatResponse, ProviderSession, ToolCall } from '@tensorpass/aiconnect';
import type { FetchLike } from './openRouterSession.ts';

export type Step = string | { text?: string; calls: { name: string; arguments: Record<string, unknown> }[] };

export interface ScriptedModel extends ProviderSession {
  requests: ChatRequest[];
}

// Answers each request with the next step, and streams its text as a wallet does. A verdict for the Auto classifier is
// taken from `verdicts`, so one model can play both parts.
export function scriptedModel(steps: readonly Step[], verdicts: readonly string[] = []): ScriptedModel {
  const left = [...steps];
  const verdictsLeft = [...verdicts];
  const requests: ChatRequest[] = [];
  let called = 0;
  return {
    providerId: 'scripted',
    model: 'scripted',
    requests,
    async chat(request): Promise<ChatResponse> {
      requests.push(request);
      const step = request.options?.responseFormat ? verdictsLeft.shift() ?? '' : left.shift() ?? '';
      const { text = '', calls } = typeof step === 'string' ? { text: step, calls: [] } : step;
      if (text) {
        request.onText?.(text);
      }
      const toolCalls: ToolCall[] = calls.map((call) => ({ id: `call_${called += 1}`, ...call }));
      return {
        message: { role: 'assistant', content: text, ...(toolCalls.length ? { toolCalls } : {}) },
        finishReason: toolCalls.length ? 'toolCalls' : 'stop',
        model: 'scripted',
      };
    },
  };
}

export interface SentRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, any>;
}

// Answers each call with the next JSON body, and keeps what was sent.
export function answeringFetch(answers: readonly { status?: number; body: unknown }[]):
  { fetch: FetchLike; sent: SentRequest[] } {
  const left = [...answers];
  const sent: SentRequest[] = [];
  return {
    sent,
    fetch: async (url, init) => {
      sent.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
      const next = left.shift();
      if (!next) {
        throw new Error('The test gave no answer for this call.');
      }
      const text = typeof next.body === 'string' ? next.body : JSON.stringify(next.body);
      return new Response(text, { status: next.status ?? 200 });
    },
  };
}
