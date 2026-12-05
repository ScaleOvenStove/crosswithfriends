import {describe, it, expect, vi, beforeEach, afterEach} from 'vitest';
import * as Sentry from '@sentry/react';
import {createGame, fetchGameModeration} from '../create_game';

vi.mock('@sentry/react', () => ({captureException: vi.fn()}));

describe('createGame', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
    vi.mocked(Sentry.captureException).mockClear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const respond = (body: unknown, ok = true, status = 200) =>
    vi.mocked(fetch).mockResolvedValue({ok, status, json: async () => body} as Response);

  const req = {gid: 'g1', pid: 'p1', dfac_id: 'd1'};

  it('returns the response body on success', async () => {
    respond({gid: 'g1'});
    await expect(createGame(req)).resolves.toEqual({gid: 'g1'});
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  // Deleted or merged puzzles are expected; reporting them flooded Sentry
  // (JAVASCRIPT-REACT-5G) without anything to fix.
  it('rejects with the server message on 404 without reporting to Sentry', async () => {
    respond({error: 'Puzzle not found: p1'}, false, 404);
    await expect(createGame(req)).rejects.toMatchObject({
      message: 'Puzzle not found: p1',
      puzzleNotFound: true,
    });
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('marks 429 as rate limited without reporting to Sentry', async () => {
    respond({error: 'Too many requests'}, false, 429);
    await expect(createGame(req)).rejects.toMatchObject({rateLimited: true});
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('reports other HTTP failures to Sentry', async () => {
    respond({error: 'boom'}, false, 500);
    await expect(createGame(req)).rejects.toThrow('boom');
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  });
});

describe('fetchGameModeration', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const respondText = (text: string, ok = true, status = 200) =>
    vi.mocked(fetch).mockResolvedValue({ok, status, text: async () => text} as Response);

  it('returns the state with restrictions filled in', async () => {
    respondText(
      JSON.stringify({locked: true, kickedDfacIds: [], isOwner: false, restrictions: {check: true}})
    );
    await expect(fetchGameModeration('g1')).resolves.toEqual({
      locked: true,
      kickedDfacIds: [],
      isOwner: false,
      restrictions: {check: true, reveal: false, reset: false},
    });
  });

  it('asks the browser not to serve the request from cache', async () => {
    respondText('{}');
    await fetchGameModeration('g1', 'tok');
    const init = vi.mocked(fetch).mock.calls[0][1] as RequestInit;
    expect(init.cache).toBe('no-store');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });

  // Sentry JAVASCRIPT-REACT-5A: Firefox delivered a 200 with an empty body,
  // and resp.json() threw "JSON.parse: unexpected end of data".
  it('returns null for a 200 with an empty body instead of throwing', async () => {
    respondText('');
    await expect(fetchGameModeration('g1')).resolves.toBeNull();
  });

  it('returns null for a non-JSON body (proxy error page)', async () => {
    respondText('<html>Service Unavailable</html>');
    await expect(fetchGameModeration('g1')).resolves.toBeNull();
  });

  it('returns null for a non-OK response', async () => {
    respondText('{"error":"nope"}', false, 500);
    await expect(fetchGameModeration('g1')).resolves.toBeNull();
  });
});
