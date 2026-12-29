import {renderToStaticMarkup} from 'react-dom/server';
import {highlight, searchTerms} from '../highlight';

const html = (text: string, terms: string[]) => renderToStaticMarkup(<>{highlight(text, terms)}</>);

describe('searchTerms', () => {
  it('splits on any whitespace and drops empties', () => {
    expect(searchTerms('  NY   Times ')).toEqual(['NY', 'Times']);
    expect(searchTerms('')).toEqual([]);
    expect(searchTerms(undefined)).toEqual([]);
  });
});

describe('highlight', () => {
  it('marks every term, ignoring case', () => {
    expect(html('NY Times, Monday', ['ny', 'times'])).toBe(
      '<mark class="entry--highlight">NY</mark> <mark class="entry--highlight">Times</mark>, Monday'
    );
  });

  it('marks matches inside words, as the search does', () => {
    expect(html('Penny Dell Publishing', ['ny'])).toBe(
      'Pen<mark class="entry--highlight">ny</mark> Dell Publishing'
    );
  });

  it('prefers the longer term where two overlap', () => {
    expect(html('Times', ['t', 'times'])).toBe('<mark class="entry--highlight">Times</mark>');
  });

  it('treats regex characters literally', () => {
    expect(html('Who? (Mini)', ['(mini)'])).toBe('Who? <mark class="entry--highlight">(Mini)</mark>');
  });

  it('returns the text unchanged with no terms or no match', () => {
    expect(html('Seattle Times', [])).toBe('Seattle Times');
    expect(html('Seattle Times', ['nyt'])).toBe('Seattle Times');
  });
});
