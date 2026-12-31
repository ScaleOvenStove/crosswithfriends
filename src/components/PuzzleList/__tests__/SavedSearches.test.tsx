import {act} from 'react';
import {createRoot, Root} from 'react-dom/client';
import AuthContext from '../../../lib/AuthContext';
import SavedSearches, {isDefaultFilter} from '../SavedSearches';
import type {SavedSearch, SavedSearchFilter} from '../../../api/saved_searches';

const api = vi.hoisted(() => ({
  fetchSavedSearches: vi.fn(),
  createSavedSearch: vi.fn(),
  renameSavedSearch: vi.fn(),
  deleteSavedSearch: vi.fn(),
}));
vi.mock('../../../api/saved_searches', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../api/saved_searches')>()),
  ...api,
}));
vi.mock('@sentry/react', () => ({captureException: vi.fn()}));

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const allOn = <K extends string>(keys: K[]) =>
  Object.fromEntries(keys.map((k) => [k, true])) as Record<K, boolean>;
const base: SavedSearchFilter = {
  search: '',
  sortBy: 'default',
  minRating: 0,
  statusFilter: allOn(['Complete', 'In progress', 'New']),
  sizeFilter: allOn(['Mini', 'Midi', 'Standard', 'Large']),
  typeFilter: allOn(['Standard', 'Cryptic', 'Contest']),
  dayOfWeekFilter: allOn(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun', 'Unknown']),
};
const nyt: SavedSearchFilter = {...base, search: 'NY Times'};
const savedNyt: SavedSearch = {id: '1', name: 'NYT', filter: nyt, createdAt: '2026-12-29T00:00:00.000Z'};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function renderWith(
  filter: SavedSearchFilter,
  {
    signedIn = true,
    onApply = vi.fn(),
    userId = 'u1' as string,
    token = undefined as string | undefined,
    refreshSession = vi.fn(),
  } = {}
) {
  await act(async () => {
    root.render(
      <AuthContext
        value={{
          isAuthenticated: signedIn,
          accessToken: signedIn ? (token ?? `tok-${userId}`) : null,
          user: signedIn ? {id: userId} : null,
          refreshSession,
        }}
      >
        <SavedSearches currentFilter={filter} onApply={onApply} />
      </AuthContext>
    );
  });
  return onApply;
}

const buttons = () => Array.from(container.querySelectorAll('button'));
const byText = (text: string) => buttons().find((b) => b.textContent?.trim() === text);

describe('isDefaultFilter', () => {
  it('is true only for an untouched list', () => {
    expect(isDefaultFilter(base)).toBe(true);
    expect(isDefaultFilter({...base, search: '  '})).toBe(true);
    expect(isDefaultFilter(nyt)).toBe(false);
    expect(isDefaultFilter({...base, sortBy: 'rating_desc'})).toBe(false);
    expect(isDefaultFilter({...base, sizeFilter: {...base.sizeFilter, Mini: false}})).toBe(false);
  });
});

describe('SavedSearches', () => {
  it('shows nothing to signed-out players', async () => {
    await renderWith(nyt, {signedIn: false});
    expect(container.innerHTML).toBe('');
    expect(api.fetchSavedSearches).not.toHaveBeenCalled();
  });

  it('applies a saved search on click and marks it active', async () => {
    api.fetchSavedSearches.mockResolvedValue([savedNyt]);
    const onApply = await renderWith(base);
    const chip = byText('NYT')!;
    expect(chip.getAttribute('aria-pressed')).toBe('false');
    act(() => chip.click());
    expect(onApply).toHaveBeenCalledWith(nyt);

    await renderWith(nyt, {onApply});
    expect(byText('NYT')!.getAttribute('aria-pressed')).toBe('true');
    // Already saved: no second save button for the same filter.
    expect(byText('Save search')).toBeUndefined();
  });

  it('saves the current filter under a name', async () => {
    api.fetchSavedSearches.mockResolvedValue([]);
    api.createSavedSearch.mockResolvedValue(savedNyt);
    await renderWith(nyt);
    act(() => byText('Save search')!.click());
    const input = container.querySelector('input')!;
    expect(input.value).toBe('NY Times');
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
    });
    expect(api.createSavedSearch).toHaveBeenCalledWith('tok-u1', 'NY Times', nyt);
    expect(byText('NYT')).toBeDefined();
  });

  it('keeps a new save when a slower list read finishes after it', async () => {
    let finishRead!: (list: SavedSearch[]) => void;
    api.fetchSavedSearches
      .mockReturnValueOnce(new Promise((resolve) => (finishRead = resolve)))
      .mockResolvedValue([savedNyt]);
    api.createSavedSearch.mockResolvedValue(savedNyt);
    await renderWith(nyt);
    act(() => byText('Save search')!.click());
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
    });
    expect(byText('NYT')).toBeDefined();
    // The read started before the save, so its empty list is out of date: it
    // is read again instead of replacing the chip.
    await act(async () => finishRead([]));
    expect(api.fetchSavedSearches).toHaveBeenCalledTimes(2);
    expect(byText('NYT')).toBeDefined();
  });

  it('still shows existing searches when an early save is refused', async () => {
    const {SavedSearchRefusedError} = await import('../../../api/saved_searches');
    let finishRead!: (list: SavedSearch[]) => void;
    api.fetchSavedSearches
      .mockReturnValueOnce(new Promise((resolve) => (finishRead = resolve)))
      .mockResolvedValue([savedNyt]);
    api.createSavedSearch.mockRejectedValue(new SavedSearchRefusedError('limit', 20));
    await renderWith({...base, search: 'Minis'});
    act(() => byText('Save search')!.click());
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
    });
    // The first read overlapped the save, so it is read again rather than lost.
    await act(async () => finishRead([savedNyt]));
    expect(api.fetchSavedSearches).toHaveBeenCalledTimes(2);
    expect(byText('NYT')).toBeDefined();
  });

  it('shows a save once when a reload brings it in before the save answers', async () => {
    let finishRead!: (list: SavedSearch[]) => void;
    let finishSave!: (saved: SavedSearch) => void;
    api.fetchSavedSearches
      .mockReturnValueOnce(new Promise((resolve) => (finishRead = resolve)))
      .mockResolvedValue([savedNyt]);
    api.createSavedSearch.mockReturnValue(new Promise((resolve) => (finishSave = resolve)));
    await renderWith(nyt);
    act(() => byText('Save search')!.click());
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
    });
    // The first read lands mid-save: it is held, not applied or re-run yet.
    await act(async () => finishRead([]));
    expect(api.fetchSavedSearches).toHaveBeenCalledTimes(1);
    await act(async () => finishSave(savedNyt));
    expect(api.fetchSavedSearches).toHaveBeenCalledTimes(2);
    expect(buttons().filter((b) => b.textContent?.trim() === 'NYT')).toHaveLength(1);
  });

  it('does not carry a save that answers after sign-out into the next account', async () => {
    let finishSave!: (saved: SavedSearch) => void;
    api.fetchSavedSearches.mockResolvedValue([]);
    api.createSavedSearch.mockReturnValue(new Promise((resolve) => (finishSave = resolve)));
    await renderWith(nyt);
    act(() => byText('Save search')!.click());
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
    });
    await renderWith(nyt, {signedIn: false});
    await act(async () => finishSave(savedNyt));
    // The next account's list is still loading, so nothing else would hide it.
    api.fetchSavedSearches.mockReturnValue(new Promise(() => {}));
    await renderWith(nyt, {userId: 'u2'});
    expect(byText('NYT')).toBeUndefined();
  });

  describe('when the access token has expired', () => {
    it('refreshes it instead of reporting the failed list read, then loads', async () => {
      const Sentry = await import('@sentry/react');
      const {SavedSearchAuthError} = await import('../../../api/saved_searches');
      const refreshSession = vi.fn().mockResolvedValue('tok-new');
      api.fetchSavedSearches.mockRejectedValueOnce(new SavedSearchAuthError()).mockResolvedValue([savedNyt]);
      await renderWith(base, {refreshSession});
      expect(refreshSession).toHaveBeenCalledTimes(1);
      expect(Sentry.captureException).not.toHaveBeenCalled();
      // The context hands out the new token, and the list loads with it.
      await renderWith(base, {refreshSession, token: 'tok-new'});
      expect(api.fetchSavedSearches).toHaveBeenLastCalledWith('tok-new');
      expect(byText('NYT')).toBeDefined();
    });

    it('refreshes and retries a save once', async () => {
      const {SavedSearchAuthError} = await import('../../../api/saved_searches');
      const refreshSession = vi.fn().mockResolvedValue('tok-new');
      api.fetchSavedSearches.mockResolvedValue([]);
      api.createSavedSearch.mockRejectedValueOnce(new SavedSearchAuthError()).mockResolvedValue(savedNyt);
      await renderWith(nyt, {refreshSession});
      act(() => byText('Save search')!.click());
      await act(async () => {
        container
          .querySelector('form')!
          .dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
      });
      expect(api.createSavedSearch).toHaveBeenNthCalledWith(1, 'tok-u1', 'NY Times', nyt);
      expect(api.createSavedSearch).toHaveBeenNthCalledWith(2, 'tok-new', 'NY Times', nyt);
      expect(byText('NYT')).toBeDefined();
      expect(container.querySelector('[role="alert"]')).toBeNull();
    });

    it('does not retry a save into another account after a sign-out', async () => {
      const {SavedSearchAuthError} = await import('../../../api/saved_searches');
      let failSave!: (err: Error) => void;
      const refreshSession = vi.fn().mockResolvedValue('tok-u2-fresh');
      api.fetchSavedSearches.mockResolvedValue([]);
      api.createSavedSearch.mockReturnValueOnce(new Promise((_, reject) => (failSave = reject)));
      await renderWith(nyt, {refreshSession});
      act(() => byText('Save search')!.click());
      await act(async () => {
        container
          .querySelector('form')!
          .dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
      });
      // u1 signs out and u2 signs in before the save's 401 comes back.
      await renderWith(nyt, {signedIn: false, refreshSession});
      await renderWith(nyt, {userId: 'u2', refreshSession});
      await act(async () => failSave(new SavedSearchAuthError()));
      expect(refreshSession).not.toHaveBeenCalled();
      expect(api.createSavedSearch).toHaveBeenCalledTimes(1);
    });

    it('asks the player to sign in again when the session cannot be refreshed', async () => {
      const {SavedSearchAuthError} = await import('../../../api/saved_searches');
      const refreshSession = vi.fn().mockResolvedValue(null);
      api.fetchSavedSearches.mockResolvedValue([]);
      api.createSavedSearch.mockRejectedValue(new SavedSearchAuthError());
      await renderWith(nyt, {refreshSession});
      act(() => byText('Save search')!.click());
      await act(async () => {
        container
          .querySelector('form')!
          .dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
      });
      expect(api.createSavedSearch).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[role="alert"]')!.textContent).toContain('sign in again');
    });
  });

  it('explains a refusal', async () => {
    const {SavedSearchRefusedError} = await import('../../../api/saved_searches');
    api.fetchSavedSearches.mockResolvedValue([]);
    api.createSavedSearch.mockRejectedValue(new SavedSearchRefusedError('limit', 20));
    await renderWith(nyt);
    act(() => byText('Save search')!.click());
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
    });
    expect(container.querySelector('[role="alert"]')!.textContent).toContain('up to 20');
  });

  it('removes a search, and puts it back if the server refuses', async () => {
    api.fetchSavedSearches.mockResolvedValue([savedNyt]);
    api.deleteSavedSearch.mockRejectedValue(new Error('down'));
    await renderWith(base);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Remove NYT"]')!.click();
    });
    expect(api.deleteSavedSearch).toHaveBeenCalledWith('tok-u1', '1');
    expect(byText('NYT')).toBeDefined();
  });

  it('hides the save button on an untouched list', async () => {
    api.fetchSavedSearches.mockResolvedValue([]);
    await renderWith(base);
    expect(container.innerHTML).toBe('');
  });
});
