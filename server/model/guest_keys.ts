import {createHash, timingSafeEqual} from 'crypto';
import * as Sentry from '@sentry/node';
import {pool} from './pool';

/**
 * Proof that a request comes from the browser holding a guest id.
 *
 * A guest id (dfac_id) is public: it is the player id on every game event,
 * so every co-player sees it. Each browser therefore also keeps a random
 * secret next to its id (src/localAuth.js getLocalSecret), sent only to our
 * API. guest_keys holds a hash of the first secret seen for an id; after
 * that, only that secret matches.
 *
 * Rollout runs in two steps, switched by GUEST_KEY_ENFORCE:
 *
 *  - Off (default): record keys and report mismatches, refuse nothing. Every
 *    browser that loads the site registers its key on the socket handshake,
 *    so active guests are registered before anything depends on it.
 *  - On ("1"): /auth/link-identity and a guest's /record_solve need the
 *    matching secret. A key is no longer registered for an id that already
 *    has play history (game_players or firebase_history): such an id has
 *    been visible to other players, so whoever registered it first now could
 *    be anyone who saw it. A new browser's id is registered on its first
 *    handshake, before it has played and been seen.
 */

export const SECRET_RE = /^[0-9a-f]{64}$/;
const MAX_DFAC_ID_LENGTH = 128;

export function guestKeysEnforced(): boolean {
  return process.env.GUEST_KEY_ENFORCE === '1';
}

export type GuestKeyResult = 'match' | 'mismatch' | 'unregistered' | 'invalid';

function hashSecret(secret: string): Buffer {
  return createHash('sha256').update(secret, 'utf8').digest();
}

function validInputs(dfacId: unknown, secret: unknown): secret is string {
  return (
    typeof dfacId === 'string' &&
    dfacId.length > 0 &&
    dfacId.length <= MAX_DFAC_ID_LENGTH &&
    typeof secret === 'string' &&
    SECRET_RE.test(secret)
  );
}

// Ids whose key this process has already matched, so a reconnecting browser
// doesn't write on every handshake. Bounded; cleared when full.
const matchedHere = new Set<string>();
const MATCHED_MAX = 50_000;

/** Test hook. */
export function resetGuestKeyCache(): void {
  matchedHere.clear();
}

/**
 * Register the key for dfacId if it has none (subject to the enforcement rule
 * above), then compare. Returns:
 *  - 'match': the secret is the one on record (possibly just recorded)
 *  - 'mismatch': a different secret is on record
 *  - 'unregistered': no key on record, and none could be recorded
 *  - 'invalid': malformed id or secret (no secret sent at all, too)
 */
export async function claimGuestKey(dfacId: unknown, secret: unknown): Promise<GuestKeyResult> {
  if (!validInputs(dfacId, secret)) return 'invalid';
  const hash = hashSecret(secret);
  const cacheKey = `${dfacId}\u0000${hash.toString('hex')}`;
  if (matchedHere.has(cacheKey)) return 'match';

  const enforced = guestKeysEnforced();
  const {rows} = await pool.query<{secret_hash: Buffer}>(
    `WITH ins AS (
       INSERT INTO guest_keys (dfac_id, secret_hash)
       SELECT $1, $2
       WHERE NOT $3::boolean
          OR (NOT EXISTS (SELECT 1 FROM game_players WHERE dfac_id = $1)
              AND NOT EXISTS (SELECT 1 FROM firebase_history WHERE dfac_id = $1))
       ON CONFLICT (dfac_id) DO NOTHING
       RETURNING secret_hash
     )
     SELECT secret_hash FROM ins
     UNION ALL
     SELECT secret_hash FROM guest_keys WHERE dfac_id = $1`,
    [dfacId, hash, enforced]
  );
  // The CTE's insert isn't visible to the second SELECT, so at most one of
  // the two branches returns a row. Neither does when another connection
  // registered the id concurrently: the insert waited for it and hit the
  // conflict, but this statement's snapshot predates its commit. A new
  // statement sees it.
  let stored = rows[0]?.secret_hash;
  if (!stored) {
    const again = await pool.query<{secret_hash: Buffer}>(
      'SELECT secret_hash FROM guest_keys WHERE dfac_id = $1',
      [dfacId]
    );
    stored = again.rows[0]?.secret_hash;
  }
  if (!stored) return 'unregistered';
  if (stored.length === hash.length && timingSafeEqual(stored, hash)) {
    if (matchedHere.size >= MATCHED_MAX) matchedHere.clear();
    matchedHere.add(cacheKey);
    return 'match';
  }
  return 'mismatch';
}

/**
 * Gate for an endpoint that acts on a guest id. Returns whether to proceed:
 * always while enforcement is off (a mismatch is only reported), only on a
 * matching key once it is on. A database error fails open while off and
 * closed while on.
 */
export async function guestKeyAllows(
  dfacId: unknown,
  secret: unknown,
  route: string
): Promise<{allowed: boolean; result: GuestKeyResult | 'error'}> {
  const enforced = guestKeysEnforced();
  let result: GuestKeyResult | 'error';
  try {
    result = await claimGuestKey(dfacId, secret);
  } catch (err) {
    Sentry.captureException(err, {level: 'warning', extra: {route, note: 'guest key check'}});
    result = 'error';
  }
  if (result === 'mismatch') {
    // Either someone using another player's id, or a browser whose storage
    // lost the secret but kept the id. Count them before enforcing.
    Sentry.captureMessage('guest key mismatch', {
      level: 'warning',
      tags: {route, enforced: String(enforced)},
    });
  }
  return {allowed: enforced ? result === 'match' : true, result};
}
