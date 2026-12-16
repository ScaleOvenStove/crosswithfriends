import {createHash} from 'crypto';
import {readFileSync} from 'fs';
import path from 'path';

jest.mock('../../model/pool', () => require('../../__mocks__/pool'));
const mockCaptureException = jest.fn();
const mockCaptureMessage = jest.fn();
jest.mock('@sentry/node', () => ({
  captureException: (...a: unknown[]) => mockCaptureException(...a),
  captureMessage: (...a: unknown[]) => mockCaptureMessage(...a),
}));

import {pool, resetPoolMocks} from '../../__mocks__/pool';
import {claimGuestKey, guestKeyAllows, resetGuestKeyCache} from '../../model/guest_keys';

const SECRET = '0123456789abcdef'.repeat(4);
const OTHER = 'f'.repeat(64);
const hashOf = (s: string) => createHash('sha256').update(s, 'utf8').digest();

const stored = (secret: string) => ({rows: [{secret_hash: hashOf(secret)}]});

beforeEach(() => {
  resetPoolMocks();
  resetGuestKeyCache();
  jest.clearAllMocks();
  delete process.env.GUEST_KEY_ENFORCE;
});

describe('claimGuestKey', () => {
  it.each([
    ['no secret', 'dfac-1', undefined],
    ['a secret of the wrong shape', 'dfac-1', 'abc'],
    ['an uppercase secret', 'dfac-1', SECRET.toUpperCase()],
    ['an empty id', '', SECRET],
    ['an overlong id', 'x'.repeat(129), SECRET],
    ['a non-string id', 42, SECRET],
  ])('rejects %s without touching the database', async (_label, id, secret) => {
    expect(await claimGuestKey(id, secret)).toBe('invalid');
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('stores only a hash of the secret, never the secret', async () => {
    pool.query.mockResolvedValueOnce(stored(SECRET));

    await claimGuestKey('dfac-1', SECRET);

    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toContain('INSERT INTO guest_keys (dfac_id, secret_hash)');
    expect(sql).toContain('ON CONFLICT (dfac_id) DO NOTHING');
    expect(params[0]).toBe('dfac-1');
    expect(params[1]).toEqual(hashOf(SECRET));
    expect(JSON.stringify(params)).not.toContain(SECRET);
  });

  it('matches the secret on record', async () => {
    pool.query.mockResolvedValueOnce(stored(SECRET));
    expect(await claimGuestKey('dfac-1', SECRET)).toBe('match');
  });

  it('reports a different secret on record as a mismatch', async () => {
    pool.query.mockResolvedValueOnce(stored(OTHER));
    expect(await claimGuestKey('dfac-1', SECRET)).toBe('mismatch');
  });

  it('reports unregistered when no key is on record and none could be recorded', async () => {
    pool.query.mockResolvedValueOnce({rows: []}).mockResolvedValueOnce({rows: []});
    expect(await claimGuestKey('dfac-1', SECRET)).toBe('unregistered');
  });

  it('re-reads after losing a concurrent registration race', async () => {
    // The insert hit the conflict, but its snapshot predates the winner's row.
    pool.query.mockResolvedValueOnce({rows: []}).mockResolvedValueOnce(stored(SECRET));
    expect(await claimGuestKey('dfac-race', SECRET)).toBe('match');
    expect(pool.query).toHaveBeenCalledTimes(2);
    expect(pool.query.mock.calls[1][0]).toMatch(/^SELECT secret_hash FROM guest_keys WHERE dfac_id = \$1$/);
    expect(pool.query.mock.calls[1][1]).toEqual(['dfac-race']);
  });

  it('remembers a match, so a reconnecting browser does not write again', async () => {
    pool.query.mockResolvedValueOnce(stored(SECRET));
    await claimGuestKey('dfac-1', SECRET);
    expect(await claimGuestKey('dfac-1', SECRET)).toBe('match');
    expect(pool.query).toHaveBeenCalledTimes(1);
  });

  it('does not let a remembered match vouch for a different secret', async () => {
    pool.query.mockResolvedValueOnce(stored(SECRET)).mockResolvedValueOnce(stored(SECRET));
    await claimGuestKey('dfac-1', SECRET);
    expect(await claimGuestKey('dfac-1', OTHER)).toBe('mismatch');
  });

  // Once enforced, an id that has been seen in play can no longer be claimed:
  // anyone who saw it could be the one claiming it.
  it('registers any id while enforcement is off, only unplayed ids once it is on', async () => {
    pool.query.mockResolvedValue({rows: []});
    await claimGuestKey('dfac-1', SECRET);
    expect(pool.query.mock.calls[0][1][2]).toBe(false);

    resetGuestKeyCache();
    process.env.GUEST_KEY_ENFORCE = '1';
    await claimGuestKey('dfac-1', SECRET);
    expect(pool.query.mock.calls[2][1][2]).toBe(true);

    const sql = pool.query.mock.calls[2][0] as string;
    expect(sql).toContain('NOT EXISTS (SELECT 1 FROM game_players WHERE dfac_id = $1)');
    expect(sql).toContain('NOT EXISTS (SELECT 1 FROM firebase_history WHERE dfac_id = $1)');
  });
});

describe('guestKeyAllows', () => {
  it('allows everything while enforcement is off, reporting mismatches', async () => {
    pool.query.mockResolvedValueOnce(stored(OTHER));

    expect(await guestKeyAllows('dfac-1', SECRET, 'link-identity')).toEqual({
      allowed: true,
      result: 'mismatch',
    });
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      'guest key mismatch',
      expect.objectContaining({tags: {route: 'link-identity', enforced: 'false'}})
    );
  });

  it('allows a request without a secret while enforcement is off', async () => {
    expect(await guestKeyAllows('dfac-1', undefined, 'record_solve')).toEqual({
      allowed: true,
      result: 'invalid',
    });
  });

  describe('with enforcement on', () => {
    beforeEach(() => {
      process.env.GUEST_KEY_ENFORCE = '1';
    });

    it('allows only a matching key', async () => {
      pool.query.mockResolvedValueOnce(stored(SECRET));
      expect((await guestKeyAllows('dfac-1', SECRET, 'r')).allowed).toBe(true);
    });

    it.each([
      ['a mismatching secret', stored(OTHER), SECRET],
      ['an id with no key on record', {rows: []}, SECRET],
      ['no secret at all', {rows: []}, undefined],
    ])('refuses %s', async (_label, row, secret) => {
      pool.query.mockResolvedValueOnce(row);
      expect((await guestKeyAllows('dfac-1', secret, 'r')).allowed).toBe(false);
    });

    it('fails closed on a database error', async () => {
      pool.query.mockRejectedValueOnce(new Error('connection reset'));
      expect(await guestKeyAllows('dfac-1', SECRET, 'r')).toEqual({allowed: false, result: 'error'});
      expect(mockCaptureException).toHaveBeenCalled();
    });
  });

  it('fails open on a database error while enforcement is off', async () => {
    pool.query.mockRejectedValueOnce(new Error('connection reset'));
    expect(await guestKeyAllows('dfac-1', SECRET, 'r')).toEqual({allowed: true, result: 'error'});
  });
});

describe('schema', () => {
  it('create_fresh_db.sql creates guest_keys', () => {
    const dir = path.join(__dirname, '../../sql');
    expect(readFileSync(path.join(dir, 'create_fresh_db.sql'), 'utf8')).toContain(
      '\\ir create_guest_keys.sql'
    );
    expect(readFileSync(path.join(dir, 'create_guest_keys.sql'), 'utf8')).toContain(
      'CREATE TABLE IF NOT EXISTS guest_keys'
    );
  });
});
