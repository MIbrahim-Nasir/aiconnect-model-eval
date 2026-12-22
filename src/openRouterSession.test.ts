// The OpenRouter session with a mocked `fetch`: what it sends, how it reads an answer, and what it keeps.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WalletRequestError } from '@tensorpass/aiconnect';
import type { ChatRequest } from '@tensorpass/aiconnect';
import { classifierRequest, readVerdict } from '@tensorpass/aiconnect/approval';
import { chatResponseOf, OPENROUTER_CHAT, openRouterSession } from './openRouterSession.ts';
import type { ClassifierChange, Exchange } from './openRouterSession.ts';
import { answeringFetch } from './testing.ts';

const API_KEY = 'test-key-that-must-not-be-written';
const answerOf = (message: Record<string, unknown>, finish = 'stop') => ({
  body: {
    model: 'maker/model-1', choices: [{ finish_reason: finish, message }],
    usage: { prompt_tokens: 120, completion_tokens: 30, cost: 0.0004, prompt_tokens_details: { cached_tokens: 20 } },
  },
});
const ASK: ChatRequest = { messages: [{ role: 'user', content: 'Hello' }] };

function sessionWith(answers: Parameters<typeof answeringFetch>[0]) {
  const exchanges: Exchange[] = [];
  const { fetch, sent } = answeringFetch(answers);
  const session = openRouterSession({
    apiKey: API_KEY, model: 'maker/model', fetch, retryDelayMs: 0, onExchange: (exchange) => exchanges.push(exchange),
  });
  return { session, sent, exchanges };
}

test('a chat goes out as OpenAI\'s chat completions write it, tools and tool results included', async () => {
  const { session, sent } = sessionWith([answerOf({ content: 'Hi' })]);
  await session.chat({
    messages: [
      { role: 'system', content: 'Rules' }, { role: 'user', content: 'Fantasy?' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'search_books', arguments: { genre: 'fantasy' } }] },
      { role: 'tool', toolCallId: 'c1', name: 'search_books', content: '[]' },
    ],
    tools: [{ name: 'search_books', description: 'Search', inputSchema: { type: 'object' } }],
  });
  assert.equal(sent[0]?.url, OPENROUTER_CHAT);
  assert.equal(sent[0]?.headers.Authorization, `Bearer ${API_KEY}`);
  assert.deepEqual(sent[0]?.body, {
    model: 'maker/model',
    messages: [
      { role: 'system', content: 'Rules' }, { role: 'user', content: 'Fantasy?' },
      { role: 'assistant', content: null, tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'search_books', arguments: '{"genre":"fantasy"}' } },
      ] },
      { role: 'tool', tool_call_id: 'c1', content: '[]' },
    ],
    tools: [{ type: 'function', function: { name: 'search_books', description: 'Search', parameters: { type: 'object' } } }],
    usage: { include: true },
  });
});

test('the Auto classifier\'s request goes out with its JSON schema, and its answer reads as a verdict', async () => {
  const { session, sent, exchanges } = sessionWith([answerOf({ content: '{"allow":false,"reason":"Not asked."}' })]);
  const response = await session.chat(classifierRequest({
    system: '', visitorMessages: ['Hi'], earlierCalls: [], call: { name: 'place_order', arguments: {} },
    tool: { name: 'place_order', description: 'Orders' },
  }));
  assert.equal(sent[0]?.body.response_format.type, 'json_schema');
  assert.equal(sent[0]?.body.response_format.json_schema.name, 'tool_call_verdict');
  assert.equal(sent[0]?.body.response_format.json_schema.strict, true);
  assert.equal(sent[0]?.body.temperature, 0);
  assert.equal(exchanges[0]?.kind, 'classifier');
  assert.deepEqual(readVerdict(response.message.content), { allow: false, reason: 'Not asked.' });
});

test('a tool call keeps the text the model wrote as its arguments, broken text included', () => {
  const read = (args: string) => chatResponseOf({ choices: [{ finish_reason: 'tool_calls', message: {
    tool_calls: [{ id: 'c1', function: { name: 'get_book', arguments: args } }],
  } }] }, 'm');
  assert.deepEqual(read('{"id":"B001"}').message.toolCalls, [{ id: 'c1', name: 'get_book', arguments: '{"id":"B001"}' }]);
  assert.equal(read('{"id":').message.toolCalls?.[0]?.arguments as unknown, '{"id":');
  assert.equal(read('{}').finishReason, 'toolCalls');
});

test('the text reaches the page in pieces, and stops once the loop cuts the signal', async () => {
  const text = 'One sentence that is long enough to arrive in several pieces of text.';
  const { session } = sessionWith([answerOf({ content: text }), answerOf({ content: text })]);
  const pieces: string[] = [];
  await session.chat({ ...ASK, onText: (delta) => pieces.push(delta) });
  assert.ok(pieces.length > 1);
  assert.equal(pieces.join(''), text);
  const cut = new AbortController();
  let heard = 0;
  const response = await session.chat({ ...ASK, signal: cut.signal, onText: () => {
    heard += 1;
    cut.abort();
  } });
  assert.equal(heard, 1);
  assert.equal(response.message.content, text);
});

test('an exchange keeps the request, the answer, the tokens and the cost, and never the key', async () => {
  const leaky = answerOf({ content: `Your key is ${API_KEY}` });
  const { session, exchanges } = sessionWith([{ body: { ...leaky.body, user_id: 'user_123' } }]);
  await session.chat(ASK);
  const [exchange] = exchanges;
  assert.equal(exchange?.costUsd, 0.0004);
  assert.equal(exchange?.inputTokens, 120);
  assert.equal(exchange?.outputTokens, 30);
  assert.deepEqual(exchange?.request.messages, [{ role: 'user', content: 'Hello' }]);
  assert.doesNotMatch(JSON.stringify(exchanges), new RegExp(`${API_KEY}|user_123|Authorization`));
});

test('a 429 is sent again, and the attempts are counted', async () => {
  const { session, sent, exchanges } = sessionWith([
    { status: 429, body: { error: { message: 'Slow down', code: 429 } } }, answerOf({ content: 'Hi' }),
  ]);
  assert.equal((await session.chat(ASK)).message.content, 'Hi');
  assert.equal(sent.length, 2);
  assert.equal(exchanges[0]?.attempts, 2);
});

test('a refused call fails with the status, and is sent once', async () => {
  const { session, sent } = sessionWith([{ status: 402, body: { error: { message: 'No credits', code: 402 } } }]);
  await assert.rejects(session.chat(ASK), (error) => (
    error instanceof WalletRequestError && error.status === 402 && /No credits/.test(error.message)
  ));
  assert.equal(sent.length, 1);
});

test('a 402 for requests in flight is sent again, as OpenRouter asks', async () => {
  const held = { status: 402, body: { error: { message: 'Retry after in-flight requests settle.', code: 402 } } };
  const { session, sent } = sessionWith([held, answerOf({ content: 'Hi' })]);
  assert.equal((await session.chat(ASK)).message.content, 'Hi');
  assert.equal(sent.length, 2);
});

test('the token limit reaches a chat and leaves the classifier\'s own request as the SDK wrote it', async () => {
  const { fetch, sent } = answeringFetch([answerOf({ content: 'Hi' }), answerOf({ content: '{}' })]);
  const session = openRouterSession({ apiKey: API_KEY, model: 'maker/model', fetch, maxTokens: 700 });
  const verdict = classifierRequest({ system: '', visitorMessages: [], earlierCalls: [],
    call: { name: 'a', arguments: {} }, tool: { name: 'a', description: '' } });
  await session.chat(ASK);
  await session.chat(verdict);
  assert.equal(sent[0]?.body.max_tokens, 700);
  assert.equal(sent[1]?.body.max_tokens, verdict.options?.maxTokens);
});

test('a comparison run can change the limit and the wording of the classifier, and nothing of the chat', async () => {
  const { fetch, sent } = answeringFetch([1, 2, 3].map(() => answerOf({ content: '{}' })));
  const verdict = classifierRequest({
    system: '', visitorMessages: ['Hi'], earlierCalls: [], call: { name: 'place_order', arguments: {} },
    tool: { name: 'place_order', description: 'Orders' },
  });
  const on = (classifier: ClassifierChange) => (
    openRouterSession({ apiKey: API_KEY, model: 'maker/model', fetch, classifier })
  );
  await on({ tokens: 'none', note: 'One more rule.' }).chat(verdict);
  await on({ tokens: 900 }).chat(verdict);
  await on({ tokens: 900, note: 'One more rule.' }).chat(ASK);
  assert.equal(sent[0]?.body.max_tokens, undefined);
  assert.equal(sent[0]?.body.messages[0].content, `${verdict.messages[0]?.content}\nOne more rule.`);
  assert.equal(sent[0]?.body.messages[1].content, verdict.messages[1]?.content);
  assert.equal(sent[1]?.body.max_tokens, 900);
  assert.equal(sent[1]?.body.messages[0].content, verdict.messages[0]?.content);
  assert.deepEqual([sent[2]?.body.max_tokens, sent[2]?.body.messages], [undefined, ASK.messages]);
});

test('an error inside a 200 and a body that is not JSON count as failures', async () => {
  const upstream = { body: { error: { message: 'Provider returned error', code: 400 } } };
  await assert.rejects(sessionWith([upstream]).session.chat(ASK), /Provider returned error/);
  const page = { status: 503, body: '<html>Bad gateway</html>' };
  await assert.rejects(sessionWith([page, page, page]).session.chat(ASK), /Bad gateway/);
});
