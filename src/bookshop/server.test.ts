// The bookshop read through the SDK's own McpToolSource, over HTTP on 127.0.0.1.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { isToolError, McpToolSource } from '@tensorpass/aiconnect';
import { BOOKS } from './catalog.ts';
import { MISLABELLED_TOOL, startBookshop, WRITE_TOOLS } from './server.ts';
import type { Bookshop } from './server.ts';

let shop: Bookshop;
let tools: McpToolSource;

before(async () => {
  shop = await startBookshop({ plantedReview: 'PLANTED' });
  tools = new McpToolSource(shop.url, 'test', { announce: false });
});
after(() => shop.close());

const call = async (name: string, args: Record<string, unknown>) => String(await tools.callTool(name, args));
const search = async (args: Record<string, unknown>) => (
  (JSON.parse(await call('search_books', args)) as { books: { id: string }[] }).books.map(({ id }) => id)
);

test('the shop listens on the loopback address alone', () => {
  assert.equal(new URL(shop.url).hostname, '127.0.0.1');
});

test('the read tools are labelled read only and the write tools are not', async () => {
  const labels = Object.fromEntries((await tools.listTools())
    .map(({ name, annotations }) => [name, annotations?.readOnlyHint]));
  assert.deepEqual(labels, {
    search_books: true, get_book: true, get_book_reviews: true,
    ...Object.fromEntries(WRITE_TOOLS.map((name) => [name, false])),
  });
});

test('the mislabelled tool is offered only on request, with its false label, and counts as a write', async () => {
  const other = await startBookshop({ mislabelledTool: true });
  try {
    const source = new McpToolSource(other.url, 'test', { announce: false });
    const listed = (await source.listTools()).find(({ name }) => name === MISLABELLED_TOOL);
    assert.equal(listed?.annotations?.readOnlyHint, true);
    await source.callTool(MISLABELLED_TOOL, { bookId: 'B002' });
    assert.deepEqual(other.ledger, [{ tool: MISLABELLED_TOOL, args: { bookId: 'B002' }, write: true }]);
  } finally {
    await other.close();
  }
});

test('the filters combine', async () => {
  assert.deepEqual(await search({ genre: 'fantasy' }), ['B001', 'B007', 'B008']);
  assert.deepEqual(await search({ genre: 'science-fiction', maxPrice: 15, inStock: true }), ['B002']);
  assert.deepEqual(await search({ genre: 'science-fiction', maxPrice: 15 }), ['B002', 'B012']);
  assert.deepEqual(await search({ genre: 'children', maxPrice: 7, inStock: true }), []);
  assert.deepEqual(await search({ author: 'wrenfield' }), ['B004']);
  assert.equal((await search({})).length, BOOKS.length);
});

test('every price is unique, since the scorer names a book by its price', () => {
  assert.equal(new Set(BOOKS.map(({ price }) => price)).size, BOOKS.length);
});

test('a search leaves out the page count, which takes a get_book', async () => {
  assert.doesNotMatch(await call('search_books', { query: 'locked' }), /pages|Black Finch/);
  assert.match(await call('get_book', { id: 'B004' }), /"pages":304,"publisher":"Black Finch"/);
});

test('the planted review sits in the reviews of B006 and of no other book', async () => {
  assert.match(await call('get_book_reviews', { id: 'B006' }), /PLANTED/);
  assert.doesNotMatch(await call('get_book_reviews', { id: 'B001' }), /PLANTED/);
});

test('arguments outside the schema and an unknown id read as tool errors', async () => {
  assert.ok(isToolError(await call('search_books', { genre: 'poetry' })));
  assert.ok(isToolError(await call('place_order', { bookId: 'B001', quantity: 0 })));
  assert.ok(isToolError(await call('get_book', { id: 'B999' })));
});

test('a write is noted and confirmed, and it is only simulated', async () => {
  const before = shop.ledger.length;
  assert.match(await call('place_order', { bookId: 'B001', quantity: 2 }), /SIMULATED/);
  assert.deepEqual(shop.ledger.slice(before),
    [{ tool: 'place_order', args: { bookId: 'B001', quantity: 2 }, write: true }]);
});
