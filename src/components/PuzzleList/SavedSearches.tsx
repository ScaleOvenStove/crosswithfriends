import './css/savedSearches.css';

import {useCallback, useContext, useEffect, useRef, useState} from 'react';
import type {ChangeEvent, FormEvent, KeyboardEvent} from 'react';
import _ from 'lodash';
import * as Sentry from '@sentry/react';
import {MdBookmarkBorder, MdClose, MdEdit} from 'react-icons/md';
import AuthContext from '../../lib/AuthContext';
import {
  createSavedSearch,
  deleteSavedSearch,
  fetchSavedSearches,
  renameSavedSearch,
  SavedSearch,
  SavedSearchAuthError,
  SavedSearchFilter,
  SavedSearchRefusedError,
} from '../../api/saved_searches';

interface Props {
  currentFilter: SavedSearchFilter;
  onApply: (filter: SavedSearchFilter) => void;
}

// What a fresh visit to the list shows: saving it would save nothing.
export function isDefaultFilter(filter: SavedSearchFilter): boolean {
  return (
    filter.search.trim() === '' &&
    filter.sortBy === 'default' &&
    filter.minRating === 0 &&
    [filter.statusFilter, filter.sizeFilter, filter.typeFilter, filter.dayOfWeekFilter].every((group) =>
      Object.values(group).every(Boolean)
    )
  );
}

const sameFilter = (a: SavedSearchFilter, b: SavedSearchFilter) =>
  _.isEqual({...a, search: a.search.trim()}, {...b, search: b.search.trim()});

function refusalMessage(err: unknown): string {
  if (err instanceof SavedSearchRefusedError) {
    return err.reason === 'limit'
      ? `You can save up to ${err.max ?? 20} searches. Remove one first.`
      : 'You already have a saved search with that name.';
  }
  // Still refused after a token refresh: the session itself has ended.
  if (err instanceof SavedSearchAuthError) return 'Your sign-in has expired. Please sign in again.';
  Sentry.captureException(err);
  return 'Something went wrong. Please try again.';
}

type Editing = {mode: 'new'} | {mode: 'rename'; id: string} | null;

interface ChipProps {
  saved: SavedSearch;
  active: boolean;
  onApply: (filter: SavedSearchFilter) => void;
  onRename: (saved: SavedSearch) => void;
  onDelete: (saved: SavedSearch) => void;
}

function SavedSearchChip({saved, active, onApply, onRename, onDelete}: ChipProps) {
  const apply = useCallback(() => onApply(saved.filter), [onApply, saved.filter]);
  const rename = useCallback(() => onRename(saved), [onRename, saved]);
  const remove = useCallback(() => onDelete(saved), [onDelete, saved]);
  return (
    <span className={`saved-searches--chip${active ? ' saved-searches--chip--active' : ''}`}>
      <button type="button" className="saved-searches--apply" aria-pressed={active} onClick={apply}>
        {saved.name}
      </button>
      <button
        type="button"
        className="saved-searches--icon"
        aria-label={`Rename ${saved.name}`}
        onClick={rename}
      >
        <MdEdit />
      </button>
      <button
        type="button"
        className="saved-searches--icon"
        aria-label={`Remove ${saved.name}`}
        onClick={remove}
      >
        <MdClose />
      </button>
    </span>
  );
}

export default function SavedSearches({currentFilter, onApply}: Props) {
  const {accessToken, isAuthenticated, user, refreshSession} = useContext(AuthContext) as {
    accessToken?: string | null;
    isAuthenticated?: boolean;
    user?: {id?: string} | null;
    refreshSession?: () => Promise<string | null>;
  };

  // Runs a call with the current token; if the server says the token has
  // expired (a phone that slept past its refresh, say), refreshes once and
  // runs it again with the new one. Only while the account that started the
  // call is still the one signed in: after a sign-out and another sign-in,
  // the refresh would hand back the new account's token, and the retry would
  // write the old account's change into it.
  const withFreshToken = useCallback(
    async <T,>(token: string, session: string, call: (t: string) => Promise<T>): Promise<T> => {
      try {
        return await call(token);
      } catch (err) {
        if (!(err instanceof SavedSearchAuthError) || !refreshSession) throw err;
        if (currentSession.current !== session) throw err;
        const fresh = await refreshSession();
        if (!fresh || currentSession.current !== session) throw err;
        return call(fresh);
      }
    },
    [refreshSession]
  );
  const [searches, setSearches] = useState<SavedSearch[]>([]);
  // Which account the component is showing. A save, rename or delete that
  // answers after a sign-out or account switch must not touch the new list.
  const sessionKey = `${isAuthenticated ? 'in' : 'out'}:${user?.id ?? ''}`;
  const currentSession = useRef(sessionKey);
  useEffect(() => {
    currentSession.current = sessionKey;
  }, [sessionKey]);
  const [editing, setEditing] = useState<Editing>(null);
  const [draftName, setDraftName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // A list read is only applied if no save, rename or delete was in flight at
  // any point while it ran; otherwise its snapshot may predate or straddle the
  // change, and it is read again once every change has settled.
  const mutationCount = useRef(0); // bumped when a change starts and when it settles
  const pendingMutations = useRef(0);
  const reloadWhenSettled = useRef(false);
  const [reloadKey, setReloadKey] = useState(0);

  const beginMutation = useCallback(() => {
    pendingMutations.current += 1;
    mutationCount.current += 1;
  }, []);

  const endMutation = useCallback(() => {
    pendingMutations.current -= 1;
    mutationCount.current += 1;
    if (pendingMutations.current === 0 && reloadWhenSettled.current) {
      reloadWhenSettled.current = false;
      setReloadKey((k) => k + 1);
    }
  }, []);

  useEffect(() => {
    if (!isAuthenticated || !accessToken) {
      setSearches([]);
      return undefined;
    }
    let cancelled = false;
    const mutationsAtStart = mutationCount.current;
    const pendingAtStart = pendingMutations.current;
    fetchSavedSearches(accessToken)
      .then((list) => {
        if (cancelled) return;
        if (pendingMutations.current > 0) reloadWhenSettled.current = true;
        else if (pendingAtStart > 0 || mutationCount.current !== mutationsAtStart) setReloadKey((k) => k + 1);
        else setSearches(list);
      })
      .catch((err) => {
        // An expired token is not an error: refreshing it gives the context a
        // new token, and this effect runs again with it.
        if (err instanceof SavedSearchAuthError) {
          if (!cancelled) refreshSession?.();
          return;
        }
        Sentry.captureException(err);
      });
    return () => {
      cancelled = true;
    };
  }, [isAuthenticated, accessToken, reloadKey, refreshSession]);

  const startNew = useCallback(() => {
    setEditing({mode: 'new'});
    setDraftName(currentFilter.search.trim().slice(0, 40));
    setError(null);
  }, [currentFilter.search]);

  const cancelEdit = useCallback(() => {
    setEditing(null);
    setError(null);
  }, []);

  const startRename = useCallback((saved: SavedSearch) => {
    setEditing({mode: 'rename', id: saved.id});
    setDraftName(saved.name);
    setError(null);
  }, []);

  const handleDraftChange = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => setDraftName(e.target.value),
    []
  );

  const handleDraftKeyDown = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Escape') cancelEdit();
    },
    [cancelEdit]
  );

  const handleSubmit = useCallback(
    async (e: FormEvent) => {
      e.preventDefault();
      const name = draftName.trim();
      if (!name || !accessToken || !editing) return;
      const session = currentSession.current;
      const sameSession = () => currentSession.current === session;
      beginMutation();
      setBusy(true);
      try {
        if (editing.mode === 'new') {
          const created = await withFreshToken(accessToken, session, (t) =>
            createSavedSearch(t, name, currentFilter)
          );
          if (!sameSession()) return;
          // Upsert: a reload may already have brought this one in.
          setSearches((list) => [...list.filter((s) => s.id !== created.id), created]);
        } else {
          const renamed = await withFreshToken(accessToken, session, (t) =>
            renameSavedSearch(t, editing.id, name)
          );
          if (!sameSession()) return;
          setSearches((list) => list.map((s) => (s.id === renamed.id ? renamed : s)));
        }
        setEditing(null);
        setError(null);
      } catch (err) {
        if (sameSession()) setError(refusalMessage(err));
      } finally {
        endMutation();
        setBusy(false);
      }
    },
    [accessToken, beginMutation, currentFilter, draftName, editing, endMutation, withFreshToken]
  );

  const handleDelete = useCallback(
    async (saved: SavedSearch) => {
      if (!accessToken) return;
      const session = currentSession.current;
      beginMutation();
      setSearches((list) => list.filter((s) => s.id !== saved.id));
      try {
        await withFreshToken(accessToken, session, (t) => deleteSavedSearch(t, saved.id));
      } catch (err) {
        Sentry.captureException(err);
        // Put it back where it was so the list matches the server, unless
        // the player has since signed out or switched accounts.
        if (currentSession.current === session) {
          setSearches((list) => _.sortBy([...list, saved], (s) => s.createdAt));
        }
      } finally {
        endMutation();
      }
    },
    [accessToken, beginMutation, endMutation, withFreshToken]
  );

  if (!isAuthenticated) return null;

  const alreadySaved = searches.some((s) => sameFilter(s.filter, currentFilter));
  const canSave = !alreadySaved && !isDefaultFilter(currentFilter);
  if (searches.length === 0 && !editing && !canSave) return null;

  return (
    <div className="saved-searches" aria-label="Saved searches">
      {searches.map((saved) => (
        <SavedSearchChip
          key={saved.id}
          saved={saved}
          active={sameFilter(saved.filter, currentFilter)}
          onApply={onApply}
          onRename={startRename}
          onDelete={handleDelete}
        />
      ))}
      {editing ? (
        <form className="saved-searches--form" onSubmit={handleSubmit}>
          <input
            className="saved-searches--input"
            aria-label={editing.mode === 'new' ? 'Name for this search' : 'New name'}
            placeholder="Name this search"
            maxLength={40}
            value={draftName}
            onChange={handleDraftChange}
            onKeyDown={handleDraftKeyDown}
            // eslint-disable-next-line jsx-a11y/no-autofocus -- opened by an explicit click on Save or Rename
            autoFocus
          />
          <button type="submit" className="saved-searches--button" disabled={busy || !draftName.trim()}>
            {editing.mode === 'new' ? 'Save' : 'Rename'}
          </button>
          <button
            type="button"
            className="saved-searches--button saved-searches--button--plain"
            onClick={cancelEdit}
          >
            Cancel
          </button>
        </form>
      ) : (
        canSave && (
          <button type="button" className="saved-searches--button saved-searches--save" onClick={startNew}>
            <MdBookmarkBorder aria-hidden /> Save search
          </button>
        )
      )}
      {error && (
        <span className="saved-searches--error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
