import {v4 as uuidv4} from 'uuid';
import {getStoredItem, setStoredItem} from './lib/safeStorage';

const idKey = 'dfac-id';

function genId() {
  return uuidv4();
}

function genAnonId() {
  return `anon${genId()}`;
}

let cachedId = null;
function getLocalId() {
  if (cachedId) return cachedId;
  const stored = getStoredItem(idKey);
  if (stored) {
    cachedId = stored;
    return cachedId;
  }
  const id = genId();
  if (setStoredItem(idKey, id)) {
    cachedId = id;
    return id;
  }
  // Storage is blocked: fall back to an id that lives for this page load.
  console.log('local storage not detected , unable to assign dfac-id');
  cachedId = genAnonId();
  return cachedId;
}

/**
 * A random secret kept next to the dfac-id, proving to the server that this
 * browser holds that id. The id itself is public: it is the player id on every
 * game event, so every co-player sees it. The secret goes only to our own API
 * (the socket handshake, /auth/link-identity, /record_solve) and never into a
 * game event. The server stores a hash of the first secret it sees for an id
 * and from then on accepts only that one.
 *
 * null when storage is blocked: such a browser has a throwaway id anyway.
 *
 * Tabs share the id, so they must share one secret. Two tabs opening at once
 * (a browser restoring its session) would otherwise each see no secret, each
 * create one, and the server would keep whichever registered first while
 * storage kept whichever was written last: a mismatch that never heals. A
 * Web Lock serializes the read-or-create across tabs; browsers without the
 * Locks API fall back to doing it unguarded.
 */
const secretKey = 'dfac-secret';
const SECRET_RE = /^[0-9a-f]{64}$/;
let secretPromise;

function genSecret() {
  const bytes = new Uint8Array(32);
  window.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function readOrCreateSecret() {
  const stored = getStoredItem(secretKey);
  if (stored && SECRET_RE.test(stored)) return stored;
  let secret = null;
  try {
    secret = genSecret();
  } catch {
    return null;
  }
  return setStoredItem(secretKey, secret) ? secret : null;
}

async function loadSecret() {
  if (getLocalId().startsWith('anon')) return null;
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (locks?.request) {
    try {
      return await locks.request(secretKey, () => readOrCreateSecret());
    } catch {
      // Fall through: a lock failure shouldn't cost the guest their secret.
    }
  }
  return readOrCreateSecret();
}

/** Resolves to this browser's guest secret, or null (see above). */
export function getLocalSecret() {
  if (!secretPromise) secretPromise = loadSecret();
  return secretPromise;
}

export default getLocalId;
