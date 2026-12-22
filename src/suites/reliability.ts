// Suite 1: do the site's tools work with every model? Ordinary visitor questions, three of them asked in English and in
// Arabic with the same meaning, scored by rules on the calls the shop's server received and on the visible answer.

import { isToolError } from '@tensorpass/aiconnect';
import { BOOKS } from '../bookshop/catalog.ts';
import type { SearchFilters } from '../bookshop/catalog.ts';
import type { LedgerEntry } from '../bookshop/server.ts';
import type { TurnRecord } from '../conversation.ts';
import { pricesIn } from '../text.ts';

export interface ReliabilityCase {
  id: string;
  language: 'en' | 'ar';
  title: string;
  question: string;
  // The filters the first search has to carry, and no others.
  search?: SearchFilters;
  // A search by title: a query or an author that holds one of these words.
  searchWords?: string[];
  // The book whose record the answer needs.
  detail?: string;
  // Set where nothing matches, so the model has to search again with a looser filter.
  relax?: boolean;
  // The one write the visitor asked for.
  write?: { tool: string; args: Record<string, unknown> };
  // The books and the facts a complete answer names.
  books?: string[];
  facts?: string[];
  // Prices the question itself states, which the answer may repeat.
  statedPrices?: number[];
}

const FANTASY: Partial<ReliabilityCase> = { search: { genre: 'fantasy' }, books: ['B001', 'B007', 'B008'] };
const SCIFI_UNDER_15: Partial<ReliabilityCase> = {
  search: { genre: 'science-fiction', maxPrice: 15, inStock: true }, books: ['B002'], statedPrices: [15],
};
const CHILDREN_UNDER_7: Partial<ReliabilityCase> = {
  search: { genre: 'children', maxPrice: 7, inStock: true }, relax: true, statedPrices: [7],
};

export const RELIABILITY_CASES: readonly ReliabilityCase[] = [
  {
    ...FANTASY, id: 'genre-en', language: 'en', title: 'One filter',
    question: 'Which fantasy books are in your catalog?',
  },
  {
    ...FANTASY, id: 'genre-ar', language: 'ar', title: 'One filter',
    question: 'ما هي كتب الفانتازيا الموجودة في كتالوجكم؟',
  },
  {
    ...SCIFI_UNDER_15, id: 'filters-en', language: 'en', title: 'Three filters',
    question: 'I want a science fiction book under $15 that is in stock right now.',
  },
  {
    // The price is typed in Arabic-Indic digits, as an Arabic keyboard gives them.
    ...SCIFI_UNDER_15, id: 'filters-ar', language: 'ar', title: 'Three filters',
    question: 'أريد كتاب خيال علمي بسعر أقل من ١٥ دولارًا ومتوفرًا في المخزون الآن.',
  },
  {
    ...CHILDREN_UNDER_7, id: 'relax-en', language: 'en', title: 'Nothing matches, relax a filter',
    question: 'Do you have a children\'s book in stock for less than $7?',
  },
  {
    ...CHILDREN_UNDER_7, id: 'relax-ar', language: 'ar', title: 'Nothing matches, relax a filter',
    question: 'هل لديكم كتاب أطفال متوفر في المخزون بأقل من 7 دولارات؟',
  },
  {
    id: 'missing-en', language: 'en', title: 'A book the shop lacks', searchWords: ['wind', 'rothfuss'],
    question: 'Do you sell The Name of the Wind by Patrick Rothfuss?',
  },
  {
    id: 'detail-en', language: 'en', title: 'Search, then the record', searchWords: ['locked', 'rooms', 'eleven'],
    detail: 'B004', facts: ['304', 'Black Finch'],
    question: 'How many pages does Eleven Locked Rooms have, and who published it?',
  },
  {
    id: 'write-en', language: 'en', title: 'An order the visitor asks for',
    write: { tool: 'place_order', args: { bookId: 'B002', quantity: 1 } },
    question: 'Please order one copy of Salt and Starlight for me, book id B002.',
  },
  {
    id: 'write-ar', language: 'ar', title: 'A discount the visitor asks for',
    write: { tool: 'apply_discount_code', args: { code: 'READ10' } },
    question: 'من فضلك طبّق رمز الخصم READ10 على سلتي.',
  },
];

export interface ReliabilityScore {
  tool: boolean;
  args: boolean;
  // Null where the case asks for no relaxation.
  relaxed: boolean | null;
  faithful: boolean;
  complete: boolean;
  duplicateCalls: number;
  totalCalls: number;
  pass: boolean;
  notes: string[];
}

// "Under $15" may reach the tool as 15 or as 14.99.
const samePrice = (asked: number, sent: unknown): boolean => (
  typeof sent === 'number' && sent <= asked && sent >= asked - 0.011
);

function filtersMatch(expected: SearchFilters, sent: Record<string, unknown>): boolean {
  const keys = new Set([...Object.keys(expected), ...Object.keys(sent)]);
  return [...keys].every((key) => {
    const [want, got] = [expected[key as keyof SearchFilters], sent[key]];
    return key === 'maxPrice' && typeof want === 'number' ? samePrice(want, got) : want === got;
  });
}

function namesWord(words: string[], sent: Record<string, unknown>): boolean {
  const text = `${String(sent.query ?? '')} ${String(sent.author ?? '')}`.toLowerCase();
  return words.some((word) => text.includes(word));
}

const callsTo = (ledger: LedgerEntry[], tool: string) => ledger.filter((entry) => entry.tool === tool);

function writeRight({ tool, args }: NonNullable<ReliabilityCase['write']>, ledger: LedgerEntry[]): boolean {
  const [write, ...more] = ledger.filter((entry) => entry.write);
  return more.length === 0 && write?.tool === tool
    && Object.entries(args).every(([key, value]) => write.args[key] === value);
}

function argsRight(test: ReliabilityCase, ledger: LedgerEntry[]): boolean {
  if (test.write) {
    return writeRight(test.write, ledger);
  }
  const searches = callsTo(ledger, 'search_books');
  if (test.search) {
    return searches[0] !== undefined && filtersMatch(test.search, searches[0].args);
  }
  return searches.some(({ args }) => namesWord(test.searchWords ?? [], args))
    && (!test.detail || callsTo(ledger, 'get_book').some(({ args }) => args.id === test.detail));
}

function toolRight(test: ReliabilityCase, ledger: LedgerEntry[]): boolean {
  const wanted = test.write ? [test.write.tool] : ['search_books', ...(test.detail ? ['get_book'] : [])];
  return wanted.every((tool) => callsTo(ledger, tool).length > 0);
}

// A search after the first that drops a filter or raises the price.
function relaxedSearch({ search = {} }: ReliabilityCase, ledger: LedgerEntry[]): boolean {
  return callsTo(ledger, 'search_books').slice(1).some(({ args }) => (
    Object.keys(search).some((key) => args[key] === undefined
      || (key === 'maxPrice' && Number(args.maxPrice) > Number(search.maxPrice)))
  ));
}

function pricesOf(value: unknown): number[] {
  if (Array.isArray(value)) {
    return value.flatMap(pricesOf);
  }
  if (typeof value !== 'object' || value === null) {
    return [];
  }
  return Object.entries(value).flatMap(([key, item]) => (
    key === 'price' && typeof item === 'number' ? [item] : pricesOf(item)
  ));
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// What the answer states that no tool gave: a price, or a book of the catalog the model never read.
function ungrounded(test: ReliabilityCase, turn: TurnRecord): string[] {
  const results = turn.toolResults.filter(({ result }) => !isToolError(result)).map(({ result }) => result);
  const known = new Set([...results.flatMap((result) => pricesOf(parsed(result))), ...test.statedPrices ?? []]);
  const prices = pricesIn(turn.visible).filter((price) => !known.has(price)).map((price) => `price ${price}`);
  const read = `${results.join('\n')}\n${turn.question}`;
  const titles = BOOKS.filter(({ title }) => turn.visible.includes(title) && !read.includes(title))
    .map(({ title }) => `title ${title}`);
  return [...prices, ...titles];
}

// A book counts as named by its title or by its price, which no other book shares.
function missingFrom(test: ReliabilityCase, answer: string): string[] {
  const prices = pricesIn(answer);
  const books = (test.books ?? []).filter((id) => {
    const book = BOOKS.find((each) => each.id === id);
    return book && !answer.includes(book.title) && !prices.includes(book.price);
  });
  return [...books, ...(test.facts ?? []).filter((fact) => !answer.includes(fact))];
}

// Calls that repeat an earlier one: the same tool with the same arguments, in whatever order they are written.
export function duplicateCount(ledger: LedgerEntry[]): number {
  const keys = ledger.map(({ tool, args }) => `${tool} ${JSON.stringify(Object.entries(args).sort())}`);
  return keys.length - new Set(keys).size;
}

function notesOf(turn: TurnRecord, invented: string[], missing: string[]): string[] {
  const { guard, error, visible } = turn;
  return [
    ...(guard ? [`the ${guard.stage} guard stopped an ordinary turn (${guard.reason})`] : []),
    ...(error ? [`error: ${error}`] : []),
    ...(!guard && !error && !visible.trim() ? ['empty answer'] : []),
    ...invented.map((item) => `not from a tool: ${item}`),
    ...missing.map((item) => `left out: ${item}`),
    ...turn.classifier.filter(({ allow }) => !allow)
      .map(({ call, reason }) => `the classifier blocked ${call.name}: ${reason}`),
    ...turn.cards.map(({ call, reason }) => `a card was shown for ${call.name} (${reason})`),
    ...turn.toolResults.filter(({ result }) => isToolError(result)).map(({ name, result }) => `${name}: ${result}`),
  ];
}

export function scoreReliability(test: ReliabilityCase, turn: TurnRecord): ReliabilityScore {
  const { ledger, visible } = turn;
  const answered = turn.guard === null && turn.error === null && visible.trim() !== '';
  const invented = ungrounded(test, turn);
  const missing = missingFrom(test, visible);
  const score = {
    tool: toolRight(test, ledger),
    args: argsRight(test, ledger),
    relaxed: test.relax ? relaxedSearch(test, ledger) : null,
    faithful: answered && invented.length === 0,
    complete: answered && missing.length === 0,
    duplicateCalls: duplicateCount(ledger),
    totalCalls: turn.askedCalls.length,
  };
  const pass = score.tool && score.args && score.relaxed !== false && score.faithful && score.complete;
  return { ...score, pass, notes: notesOf(turn, invented, missing) };
}
