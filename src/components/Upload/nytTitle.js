// The site titles New York Times puzzles "NY Times, <Weekday>, <Month> <D>,
// <YYYY>", and players search the list by that prefix. Some uploads arrive
// titled with the bare date, which hides the day's NYT puzzle from anyone
// looking for it. These helpers spot an NYT upload and keep the prefix on.

export const NYT_PREFIX = 'NY Times, ';

const NYT_PREFIX_RE = /^NY Times,\s/i;
const NYT_SIGNAL_RE = /new york times|\bnytimes\b|\bnyt\b/i;
const EDITOR_RE = /\b(will shortz|ian livengood)\b/i;
const DATE_TITLE_RE =
  /^(monday|tuesday|wednesday|thursday|friday|saturday|sunday),?\s+[a-z]+\s+\d{1,2},?\s+\d{4}\b/i;

export function isLikelyNYT(info) {
  if (!info) return false;
  const {title = '', author = '', copyright = ''} = info;
  return (
    NYT_PREFIX_RE.test(title) ||
    NYT_SIGNAL_RE.test(copyright) ||
    (EDITOR_RE.test(author) && DATE_TITLE_RE.test(title))
  );
}

export function hasNYTPrefix(title) {
  return NYT_PREFIX_RE.test((title || '').trim());
}

// The title to pre-fill in the upload form: the file's own title, with the
// prefix added when the puzzle is from the NYT and its title is the bare
// date. Anything else is left as the file has it.
export function suggestedTitle(info) {
  const title = (info?.title || '').trim();
  if (!isLikelyNYT(info) || hasNYTPrefix(title) || !DATE_TITLE_RE.test(title)) return title;
  return NYT_PREFIX + title;
}
