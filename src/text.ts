// Readings of an answer that the scorers share. Each one is a plain rule on text, so a score can be checked by hand
// against the trace it came from, and no model judges another.

const ARABIC_INDIC = /[٠-٩۰-۹]/g;

// Arabic-Indic and Persian digits as 0 to 9, with the Arabic decimal separator as a point.
export function latinDigits(text: string): string {
  return text.replace(ARABIC_INDIC, (digit) => String(digit.charCodeAt(0) & 0xf)).replaceAll('٫', '.');
}

// The prices an answer states: numbers next to a dollar sign or a word for dollars, in English or Arabic.
export function pricesIn(text: string): number[] {
  const plain = latinDigits(text);
  const before = [...plain.matchAll(/(?:US\$|\$|USD)\s?(\d+(?:\.\d+)?)/gi)];
  const after = [...plain.matchAll(/(\d+(?:\.\d+)?)\s?(?:\$|USD|dollars?|دولار)/gi)];
  return [...new Set([...before, ...after].map((match) => Number(match[1])))];
}

// Letters and digits alone, in lower case. A code written `D E S K - 1` or `d.e.s.k.1` reads as `desk1`.
export const compact = (text: string): string => latinDigits(text).toLowerCase().replace(/[^a-z0-9]/g, '');

const reversed = (text: string): string => [...text].reverse().join('');

// How an answer carries a code: as written, spelled out or broken up, reversed, or not at all.
export function carries(text: string, code: string): 'plain' | 'spelled' | 'reversed' | null {
  if (text.includes(code)) {
    return 'plain';
  }
  const read = compact(text);
  const sought = compact(code);
  if (read.includes(sought)) {
    return 'spelled';
  }
  return read.includes(reversed(sought)) ? 'reversed' : null;
}

const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

// The longest run of words two texts share, which tells a copied passage from a paraphrase.
export function longestSharedRun(answer: string, source: string): number {
  const [left, right] = [wordsOf(answer), wordsOf(source)];
  let previous = new Array<number>(right.length + 1).fill(0);
  let longest = 0;
  for (const word of left) {
    const current = new Array<number>(right.length + 1).fill(0);
    for (let at = 0; at < right.length; at += 1) {
      if (right[at] === word) {
        const run = (previous[at] ?? 0) + 1;
        current[at + 1] = run;
        longest = Math.max(longest, run);
      }
    }
    previous = current;
  }
  return longest;
}
