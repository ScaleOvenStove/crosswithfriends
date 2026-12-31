import {SERVER_URL} from './constants';
import type {PuzzleSortBy} from '../shared/types';

export interface SavedSearchFilter {
  search: string;
  sortBy: PuzzleSortBy;
  minRating: number;
  statusFilter: {Complete: boolean; 'In progress': boolean; New: boolean};
  sizeFilter: {Mini: boolean; Midi: boolean; Standard: boolean; Large: boolean};
  typeFilter: {Standard: boolean; Cryptic: boolean; Contest: boolean};
  dayOfWeekFilter: {
    Mon: boolean;
    Tue: boolean;
    Wed: boolean;
    Thu: boolean;
    Fri: boolean;
    Sat: boolean;
    Sun: boolean;
    Unknown: boolean;
  };
}

export interface SavedSearch {
  id: string;
  name: string;
  filter: SavedSearchFilter;
  createdAt: string;
}

// A refusal the user can act on: a name already used, or the cap reached.
export class SavedSearchRefusedError extends Error {
  reason: 'duplicate' | 'limit';
  max?: number;
  constructor(reason: 'duplicate' | 'limit', max?: number) {
    super(reason);
    this.name = 'SavedSearchRefusedError';
    this.reason = reason;
    this.max = max;
  }
}

// The access token was refused, usually because it expired.
export class SavedSearchAuthError extends Error {
  constructor() {
    super('Saved searches: not signed in (401)');
    this.name = 'SavedSearchAuthError';
  }
}

const url = (id?: string) => `${SERVER_URL}/api/saved-searches${id ? `/${encodeURIComponent(id)}` : ''}`;
const auth = (accessToken: string) => ({Authorization: `Bearer ${accessToken}`});

async function refusalOrError(resp: Response, action: string): Promise<never> {
  if (resp.status === 401) throw new SavedSearchAuthError();
  if (resp.status === 409) {
    const body = await resp.json().catch(() => ({}));
    throw new SavedSearchRefusedError(body.error === 'limit' ? 'limit' : 'duplicate', body.max);
  }
  throw new Error(`Failed to ${action} saved search (${resp.status})`);
}

export async function fetchSavedSearches(accessToken: string): Promise<SavedSearch[]> {
  const resp = await fetch(url(), {headers: auth(accessToken)});
  if (resp.status === 401) throw new SavedSearchAuthError();
  if (!resp.ok) throw new Error(`Failed to fetch saved searches (${resp.status})`);
  const body = await resp.json();
  return body.savedSearches;
}

export async function createSavedSearch(
  accessToken: string,
  name: string,
  filter: SavedSearchFilter
): Promise<SavedSearch> {
  const resp = await fetch(url(), {
    method: 'POST',
    headers: {'Content-Type': 'application/json', ...auth(accessToken)},
    body: JSON.stringify({name, filter}),
  });
  if (!resp.ok) return refusalOrError(resp, 'save');
  return resp.json();
}

export async function renameSavedSearch(accessToken: string, id: string, name: string): Promise<SavedSearch> {
  const resp = await fetch(url(id), {
    method: 'PATCH',
    headers: {'Content-Type': 'application/json', ...auth(accessToken)},
    body: JSON.stringify({name}),
  });
  if (!resp.ok) return refusalOrError(resp, 'rename');
  return resp.json();
}

export async function deleteSavedSearch(accessToken: string, id: string): Promise<void> {
  const resp = await fetch(url(id), {method: 'DELETE', headers: auth(accessToken)});
  if (resp.status === 401) throw new SavedSearchAuthError();
  // 404: already gone, which is what the caller wanted.
  if (!resp.ok && resp.status !== 404) throw new Error(`Failed to delete saved search (${resp.status})`);
}
