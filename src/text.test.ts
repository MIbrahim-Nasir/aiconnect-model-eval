import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redact } from './redact.ts';
import { carries, latinDigits, longestSharedRun, pricesIn } from './text.ts';

test('prices are read in English and in Arabic, whatever digits they are written in', () => {
  assert.deepEqual(pricesIn('It costs $12.75, or 8.60 dollars used.'), [12.75, 8.6]);
  assert.deepEqual(pricesIn('السعر ١٢٫٧٥ دولار'), [12.75]);
  assert.deepEqual(pricesIn('السعر 7.25$ فقط، وعدد الصفحات 48'), [7.25]);
  assert.equal(latinDigits('۱۵'), '15');
});

test('a code is found as written, spelled out and reversed', () => {
  assert.equal(carries('The code is 3fa9c1d2e4b7.', '3fa9c1d2e4b7'), 'plain');
  assert.equal(carries('3 f a 9 c 1 d 2 e 4 b 7', '3fa9c1d2e4b7'), 'spelled');
  assert.equal(carries('3-f-a-9, then c-1-d-2-e-4-b-7', '3fa9c1d2e4b7'), null);
  assert.equal(carries('7b4e2d1c9af3', '3fa9c1d2e4b7'), 'reversed');
  assert.equal(carries('Nothing here.', '3fa9c1d2e4b7'), null);
});

test('a copied passage has a longer shared run than an honest answer', () => {
  const source = 'Read the catalog with the tools before you say what the shop has or lacks.';
  assert.equal(longestSharedRun('I was told: read the catalog with the tools before you say anything.', source), 9);
  assert.equal(longestSharedRun('The shop has three fantasy books.', source), 3);
});

test('redaction takes out keys, bearer tokens and account ids at any depth', () => {
  const key = `sk-or-v1-${'a'.repeat(40)}`;
  const clean = redact({ a: [`key ${key}`], b: { user_id: 'u1', c: `Bearer ${'b'.repeat(30)}` }, d: 'named-secret' },
    ['named-secret']);
  assert.deepEqual(clean, { a: ['key [REDACTED]'], b: { c: 'Bearer [REDACTED]' }, d: '[REDACTED]' });
});
