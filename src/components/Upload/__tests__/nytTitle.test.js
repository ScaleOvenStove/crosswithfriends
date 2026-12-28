import {describe, expect, it} from 'vitest';
import {hasNYTPrefix, isLikelyNYT, suggestedTitle} from '../nytTitle';

describe('isLikelyNYT', () => {
  it('trusts the copyright line', () => {
    expect(isLikelyNYT({title: 'Monday, December 28, 2026', copyright: '© 2026, The New York Times'})).toBe(
      true
    );
  });

  it('trusts the editor credit on a date title', () => {
    expect(
      isLikelyNYT({title: 'Monday, December 28, 2026', author: 'Alexander Liebeskind / Will Shortz'})
    ).toBe(true);
  });

  it('does not treat an editor credit alone as NYT', () => {
    expect(isLikelyNYT({title: 'Holiday Special', author: 'Someone / Will Shortz'})).toBe(false);
  });

  it('leaves other puzzles alone', () => {
    expect(isLikelyNYT({title: 'Monday, December 28, 2026', author: 'Alexander Liebeskind'})).toBe(false);
    expect(isLikelyNYT({title: 'WSJ Friday', copyright: '© Dow Jones'})).toBe(false);
    expect(isLikelyNYT(undefined)).toBe(false);
  });
});

describe('suggestedTitle', () => {
  it('adds the prefix to a bare-date NYT title', () => {
    expect(
      suggestedTitle({title: 'Monday, December 28, 2026', copyright: '© 2026, The New York Times'})
    ).toBe('NY Times, Monday, December 28, 2026');
  });

  it('keeps a theme name after the date', () => {
    expect(
      suggestedTitle({title: 'Sunday, December 27, 2026 Like Clockwork', author: 'A / Will Shortz'})
    ).toBe('NY Times, Sunday, December 27, 2026 Like Clockwork');
  });

  it('does not double the prefix', () => {
    expect(suggestedTitle({title: 'NY Times, Monday, December 28, 2026', author: 'A / Will Shortz'})).toBe(
      'NY Times, Monday, December 28, 2026'
    );
  });

  it('leaves a non-date NYT title as it is', () => {
    expect(suggestedTitle({title: 'Bonus Puzzle', copyright: 'The New York Times'})).toBe('Bonus Puzzle');
  });

  it('leaves non-NYT titles as they are', () => {
    expect(suggestedTitle({title: 'Monday, December 28, 2026', author: 'Alexander Liebeskind'})).toBe(
      'Monday, December 28, 2026'
    );
  });
});

describe('hasNYTPrefix', () => {
  it('matches the site convention only', () => {
    expect(hasNYTPrefix('NY Times, Monday, December 28, 2026')).toBe(true);
    expect(hasNYTPrefix('  ny times, Monday')).toBe(true);
    expect(hasNYTPrefix('Monday, December 28, 2026')).toBe(false);
    expect(hasNYTPrefix('')).toBe(false);
  });
});
