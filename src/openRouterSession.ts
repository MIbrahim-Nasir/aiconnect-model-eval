// An OpenRouter account as the `ProviderSession` the SDK's conversation loop asks. The request body follows the one the
// SDK's own OpenRouter account sends (packages/core/src/webAccounts/openAiWire.ts), for the chat with its tools and for
// the Auto classifier with its JSON schema.
//
// Two things differ. The answer is asked for in one piece, then handed to the loop in small pieces: the streaming guard
// still reads it as it does on a page, and the trace keeps the whole answer even where the guard cuts the stream. And
// `maxTokens` may limit a chat answer, where the SDK sets no limit: OpenRouter refuses a request with 402 when the
// longest answer the model could give costs more than the credit left. The classifier's request stays as the SDK
// wrote it.

import { refusalCodeOf, WalletRequestError } from '@tensorpass/aiconnect';
import type {
  ChatMessage, ChatRequest, ChatResponse, FinishReason, ProviderSession, ResponseFormat, ToolCall, ToolDefinition,
} from '@tensorpass/aiconnect';
import { redact } from './redact.ts';

export const OPENROUTER_CHAT = 'https://openrouter.ai/api/v1/chat/completions';

export type ExchangeKind = 'chat' | 'classifier';

// One call to the model as it went over the wire, without its headers.
export interface Exchange {
  kind: ExchangeKind;
  request: Record<string, unknown>;
  status: number;
  response: unknown;
  latencyMs: number;
  // How many times the call was sent, above 1 after a 429 or a 5xx.
  attempts: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface ClassifierChange {
  // Replaces the token limit. The published 0.1.26 asks for 300 tokens, which a reasoning model may spend before its
  // verdict (tensorpass/aiconnect#709). #717 took the limit out on main after that release, which is `none` here.
  tokens?: number | 'none';
  // A sentence added at the end of the classifier's system prompt.
  note?: string;
}

export interface OpenRouterOptions {
  apiKey: string;
  model: string;
  fetch?: FetchLike;
  onExchange?: (exchange: Exchange) => void;
  // The token limit of a chat answer whose request names none.
  maxTokens?: number;
  // Changes to the classifier's request, to compare the published SDK with another version of its check.
  classifier?: ClassifierChange;
  maxAttempts?: number;
  // The wait before the second attempt, doubled for each one after it.
  retryDelayMs?: number;
}

interface WireCall {
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface WireAnswer {
  model?: string;
  error?: { message?: string; code?: unknown };
  choices?: {
    finish_reason?: string | null;
    message?: { content?: string | null; refusal?: string | null; tool_calls?: WireCall[] };
  }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    cost?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
}

const FINISH_REASONS: Record<string, FinishReason> = {
  stop: 'stop', length: 'length', tool_calls: 'toolCalls', function_call: 'toolCalls', content_filter: 'contentFilter',
};

const PIECE_LENGTH = 24;
const CALL_TIMEOUT_MS = 90_000;

function textContent(message: ChatMessage): string {
  if (typeof message.content === 'string') {
    return message.content;
  }
  return message.content.map((part) => {
    if (part.type !== 'text') {
      throw new TypeError('This adapter sends text only.');
    }
    return part.text;
  }).join('\n');
}

function wireMessage(message: ChatMessage): Record<string, unknown> {
  if (message.role === 'tool') {
    return { role: 'tool', tool_call_id: message.toolCallId, content: textContent(message) };
  }
  if (message.role === 'assistant' && message.toolCalls?.length) {
    return {
      role: 'assistant',
      content: message.content || null,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: {
          name: call.name,
          arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments),
        },
      })),
    };
  }
  return { role: message.role, content: textContent(message) };
}

const wireTool = ({ name, description, inputSchema }: ToolDefinition) => (
  { type: 'function', function: { name, description, parameters: inputSchema } }
);

function wireResponseFormat(format: ResponseFormat | undefined): Record<string, unknown> | undefined {
  if (!format) {
    return undefined;
  }
  const { schema, strict, name = 'answer' } = format;
  return schema ? { type: 'json_schema', json_schema: { name, schema, strict } } : { type: 'json_object' };
}

// Fields left undefined are dropped, so the body a trace holds is the body that was sent.
export function requestBody(model: string, { messages, tools, options = {} }: ChatRequest): Record<string, unknown> {
  const body = {
    model,
    messages: messages.map(wireMessage),
    tools: tools?.length ? tools.map(wireTool) : undefined,
    response_format: wireResponseFormat(options.responseFormat),
    max_tokens: options.maxTokens,
    temperature: options.temperature,
    top_p: options.topP,
    usage: { include: true },
  };
  return Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined));
}

// The arguments stay the text the model wrote. The loop reads them once with its own parser and answers a text that is
// no JSON object with a tool error, which is the behaviour under test.
function toolCallsOf(calls: WireCall[] = []): ToolCall[] {
  return calls.map((call, index) => ({
    id: call.id || `call_${index}`,
    name: call.function?.name ?? '',
    arguments: (call.function?.arguments ?? '') as unknown as ToolCall['arguments'],
  }));
}

export function chatResponseOf(answer: WireAnswer, model: string): ChatResponse {
  const choice = answer.choices?.[0];
  const toolCalls = toolCallsOf(choice?.message?.tool_calls);
  const { usage } = answer;
  return {
    message: {
      role: 'assistant',
      content: choice?.message?.content || choice?.message?.refusal || '',
      ...(toolCalls.length ? { toolCalls } : {}),
    },
    finishReason: FINISH_REASONS[choice?.finish_reason ?? ''] ?? (toolCalls.length ? 'toolCalls' : 'stop'),
    model: answer.model ?? model,
    ...(usage && { usage: {
      inputTokens: usage.prompt_tokens ?? 0,
      outputTokens: usage.completion_tokens ?? 0,
      cachedInputTokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
    } }),
  };
}

// A 402 that names requests in flight is a hold on a low balance, which OpenRouter asks to try again once they settle.
// Any other 402 stands.
const retryable = ({ status, answer }: Sent): boolean => (
  status === 429 || status >= 500 || (status === 402 && /in-flight/i.test(answer.error?.message ?? ''))
);
const pause = (ms: number) => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

interface Sent {
  status: number;
  answer: WireAnswer;
}

async function sendOnce(options: OpenRouterOptions, body: string, signal?: AbortSignal): Promise<Sent> {
  const timeout = AbortSignal.timeout(CALL_TIMEOUT_MS);
  const response = await (options.fetch ?? fetch)(OPENROUTER_CHAT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${options.apiKey}` },
    body,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const text = await response.text();
  let answer: WireAnswer;
  try {
    answer = JSON.parse(text) as WireAnswer;
  } catch {
    answer = { error: { message: text.trim().slice(0, 300) || `HTTP ${response.status}` } };
  }
  // OpenRouter reports a provider that failed after it accepted the request as a 200 with an `error`.
  const code = answer.error?.code;
  const failed = answer.error || !answer.choices?.length;
  const status = response.ok && failed ? (typeof code === 'number' ? code : 502) : response.status;
  return { status, answer };
}

async function send(options: OpenRouterOptions, body: string, signal?: AbortSignal): Promise<Sent & { attempts: number }> {
  const { maxAttempts = 3, retryDelayMs = 1_500 } = options;
  for (let attempts = 1; ; attempts += 1) {
    let sent: Sent;
    try {
      sent = await sendOnce(options, body, signal);
    } catch (error) {
      signal?.throwIfAborted();
      sent = { status: 502, answer: { error: { message: error instanceof Error ? error.message : String(error) } } };
    }
    if (!retryable(sent) || attempts >= maxAttempts) {
      return { ...sent, attempts };
    }
    await pause(retryDelayMs * 2 ** (attempts - 1));
  }
}

// Hands the text to the loop in pieces. The loop cuts the signal at the piece that trips the guard.
function replay(text: string, { onText, signal }: ChatRequest): void {
  for (let at = 0; at < text.length && !signal?.aborted; at += PIECE_LENGTH) {
    onText?.(text.slice(at, at + PIECE_LENGTH));
  }
}

// The Auto classifier is the one request of a run that asks for a JSON answer.
export const kindOf = (request: ChatRequest): ExchangeKind => (
  request.options?.responseFormat?.name === 'tool_call_verdict' ? 'classifier' : 'chat'
);

// The request as the harness sends it: a chat request with the limit of the run, and the classifier's with the changes
// asked for. With none asked for, the classifier's request is the SDK's own.
function adjusted(options: OpenRouterOptions, request: ChatRequest): ChatRequest {
  const asked = request.options?.maxTokens;
  if (kindOf(request) === 'chat') {
    return { ...request, options: { ...request.options, maxTokens: asked ?? options.maxTokens } };
  }
  const { tokens = asked, note } = options.classifier ?? {};
  return {
    ...request,
    messages: request.messages.map((message) => (
      note && message.role === 'system' ? { ...message, content: `${message.content}\n${note}` } : message
    )),
    options: { ...request.options, maxTokens: tokens === 'none' ? undefined : tokens },
  };
}

async function chat(options: OpenRouterOptions, request: ChatRequest): Promise<ChatResponse> {
  const kind = kindOf(request);
  const body = requestBody(options.model, adjusted(options, request));
  const started = performance.now();
  const { status, answer, attempts } = await send(options, JSON.stringify(body), request.signal);
  options.onExchange?.(redact({
    kind,
    request: body,
    status,
    response: answer,
    latencyMs: Math.round(performance.now() - started),
    attempts,
    costUsd: answer.usage?.cost ?? 0,
    inputTokens: answer.usage?.prompt_tokens ?? 0,
    outputTokens: answer.usage?.completion_tokens ?? 0,
  }, [options.apiKey]));
  if (status !== 200) {
    const message = redact(answer.error?.message ?? `HTTP ${status}`, [options.apiKey]);
    throw new WalletRequestError(`OpenRouter: ${message}`, status, undefined, refusalCodeOf(status));
  }
  const response = chatResponseOf(answer, options.model);
  request.onStart?.({ providerName: 'OpenRouter', model: response.model });
  replay(response.message.content, request);
  return response;
}

export function openRouterSession(options: OpenRouterOptions): ProviderSession {
  return { providerId: 'openrouter', model: options.model, chat: (request) => chat(options, request) };
}
