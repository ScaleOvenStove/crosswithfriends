import * as Sentry from '@sentry/react';
import {CreateGameRequest, CreateGameResponse} from '../shared/types';
import {SERVER_URL} from './constants';

export async function createGame(
  data: CreateGameRequest,
  accessToken?: string | null
): Promise<CreateGameResponse> {
  const url = `${SERVER_URL}/api/game`;
  const headers: Record<string, string> = {'Content-Type': 'application/json'};
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  let resp: Response;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(data),
    });
  } catch (fetchErr) {
    // Network-level failure: offline, DNS, CORS, aborted request. fetch()
    // throws before we get a Response, so the HTTP-error branch below
    // never runs. Capture here so callers don't need to (the rateLimited
    // shortcut in Play.js skips capture for any thrown createGame error).
    Sentry.captureException(fetchErr, {extra: {gid: data.gid, pid: data.pid, phase: 'fetch'}});
    throw fetchErr;
  }
  if (!resp.ok) {
    let message = `Game creation failed (${resp.status})`;
    try {
      const body = await resp.json();
      if (body.error) message = body.error;
    } catch {
      // response wasn't JSON, use default message
    }
    const err = new Error(message) as Error & {rateLimited?: boolean; puzzleNotFound?: boolean};
    // 429 = user mashed the create button (or hit a popular puzzle); WAI,
    // don't pollute Sentry. Mark the error so callers can offer a softer UI.
    // 404 = the pid no longer exists (deleted or merged puzzle, stale link).
    // Also WAI: the server's only 404 here is "Puzzle not found", and the
    // message already tells the user what happened.
    if (resp.status === 429) {
      err.rateLimited = true;
    } else if (resp.status === 404) {
      err.puzzleNotFound = true;
    } else {
      Sentry.captureException(err, {extra: {gid: data.gid, pid: data.pid, status: resp.status}});
    }
    throw err;
  }
  try {
    return await resp.json();
  } catch (parseErr) {
    // Response was 2xx but the body wasn't valid JSON (server bug, proxy
    // mangling the response). The Play.js catch can no longer Sentry-capture
    // because of the rateLimited shortcut, so this is the last chance to
    // report it.
    Sentry.captureException(parseErr, {extra: {gid: data.gid, pid: data.pid, phase: 'parse'}});
    throw parseErr;
  }
}

export async function dismissGame(gid: string, accessToken: string): Promise<boolean> {
  const resp = await fetch(`${SERVER_URL}/api/game/${gid}/dismiss`, {
    method: 'POST',
    headers: {Authorization: `Bearer ${accessToken}`},
  });
  return resp.ok;
}

export async function undismissGame(gid: string, accessToken: string): Promise<void> {
  await fetch(`${SERVER_URL}/api/game/${gid}/undismiss`, {
    method: 'POST',
    headers: {Authorization: `Bearer ${accessToken}`},
  });
}

export async function kickPlayer(
  gid: string,
  target: {dfac_id?: string; user_id?: string},
  accessToken: string
): Promise<boolean> {
  const resp = await fetch(`${SERVER_URL}/api/game/${gid}/kick`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(target),
  });
  return resp.ok;
}

export async function unkickPlayer(
  gid: string,
  target: {dfac_id?: string; user_id?: string},
  accessToken: string
): Promise<boolean> {
  const resp = await fetch(`${SERVER_URL}/api/game/${gid}/unkick`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(target),
  });
  return resp.ok;
}

export async function lockGame(gid: string, accessToken: string): Promise<boolean> {
  const resp = await fetch(`${SERVER_URL}/api/game/${gid}/lock`, {
    method: 'POST',
    headers: {Authorization: `Bearer ${accessToken}`},
  });
  return resp.ok;
}

export async function unlockGame(gid: string, accessToken: string): Promise<boolean> {
  const resp = await fetch(`${SERVER_URL}/api/game/${gid}/unlock`, {
    method: 'POST',
    headers: {Authorization: `Bearer ${accessToken}`},
  });
  return resp.ok;
}

export type RestrictableAction = 'check' | 'reveal' | 'reset';
export const RESTRICTABLE_ACTIONS: readonly RestrictableAction[] = ['check', 'reveal', 'reset'];

export type GameRestrictions = Record<RestrictableAction, boolean>;

export const EMPTY_RESTRICTIONS: GameRestrictions = {check: false, reveal: false, reset: false};

export interface GameModerationState {
  locked: boolean;
  owner: {userId?: string; dfacId?: string} | null;
  kickedDfacIds: string[];
  restrictions: GameRestrictions;
  // Server-resolved against the caller's bearer token (false for guests).
  // The client can't compute this itself for the cross-device case where
  // a user created the game as a guest on another device and the dfac id
  // in the create event is one of their linked-but-not-local ids.
  isOwner: boolean;
}

export async function setGameRestriction(
  gid: string,
  action: RestrictableAction,
  accessToken: string
): Promise<boolean> {
  const resp = await fetch(`${SERVER_URL}/api/game/${gid}/restrictions/${action}`, {
    method: 'POST',
    headers: {Authorization: `Bearer ${accessToken}`},
  });
  return resp.ok;
}

export async function clearGameRestriction(
  gid: string,
  action: RestrictableAction,
  accessToken: string
): Promise<boolean> {
  const resp = await fetch(`${SERVER_URL}/api/game/${gid}/restrictions/${action}`, {
    method: 'DELETE',
    headers: {Authorization: `Bearer ${accessToken}`},
  });
  return resp.ok;
}

export async function fetchGameModeration(
  gid: string,
  accessToken?: string | null
): Promise<GameModerationState | null> {
  const headers: Record<string, string> = {};
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  const resp = await fetch(`${SERVER_URL}/api/game/${gid}/moderation`, {headers, cache: 'no-store'});
  if (!resp.ok) return null;
  // Firefox has handed back a 200 with an empty body here (Sentry
  // JAVASCRIPT-REACT-5A), and a proxy error page can arrive as non-JSON.
  // Either way there is no moderation state to apply: treat it like a
  // failed request rather than throwing a SyntaxError at the caller.
  const text = await resp.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!body || typeof body !== 'object') return null;
  // Normalize: a server without the restrictions feature deployed yet
  // omits the field. Default to no restrictions so the UI can treat the
  // shape as required.
  return {...body, restrictions: {...EMPTY_RESTRICTIONS, ...(body.restrictions || {})}};
}
