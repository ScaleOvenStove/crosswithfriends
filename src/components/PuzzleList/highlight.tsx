import type {ReactNode} from 'react';

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Splits a search box value into the words the server matched on.
export function searchTerms(search: string | undefined): string[] {
  return (search || '').trim().split(/\s+/).filter(Boolean);
}

// Wraps every case-insensitive occurrence of any term in a highlight span,
// longest term first so "times" wins over "t" where both would match. A span,
// not <mark>: Safari on iOS painted <mark> text in its own color in dark mode,
// which made the matched words nearly invisible.
export function highlight(text: string, terms: string[]): ReactNode {
  if (!text || terms.length === 0) return text;
  const sorted = [...new Set(terms.map((t) => t.toLowerCase()))].sort((a, b) => b.length - a.length);
  const re = new RegExp(`(${sorted.map(escapeRegExp).join('|')})`, 'gi');
  const parts = text.split(re);
  if (parts.length === 1) return text;
  return parts.map((part, i) =>
    // split() with one capture group puts the matches at the odd indexes
    i % 2 === 1 ? (
      // eslint-disable-next-line react/no-array-index-key -- parts are positional and never reorder
      <span key={i} className="entry--highlight">
        {part}
      </span>
    ) : (
      part
    )
  );
}
