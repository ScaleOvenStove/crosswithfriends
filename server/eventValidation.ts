// Shape checks for events clients send over the socket (game_event,
// room_event). Persisted events are stored for good and replayed to every
// later joiner, so anything accepted here is served back forever: an unknown
// type, a prototype-named type ('constructor', 'toString') that the client's
// `type in reducers` lookup would accept, a cell with non-integer coordinates,
// or a multi-megabyte payload.
//
// The checks are structural, not per-type schemas: regular and fencing games
// share type names with different params (teamId is a number in one and a
// string in another). The limits sit well above everything clients actually
// send: over 4.6M prod events from 14 days (Dec 2026) none would be rejected.
// The largest grid seen was 69x69, the largest scope 4,761 cells, the largest
// non-create event 75 KB.
//
// Returns null when the event is acceptable, otherwise a short reason for
// logs. Callers ack every rejection as 'invalid event', which the client
// treats as terminal (drops it from its offline queue instead of retrying).

// Types the clients send over game_event. 'create' is not here: it is
// HTTP-only and the socket handler rejects it with its own error first.
export const CLIENT_GAME_EVENT_TYPES = new Set([
  // regular games (src/lib/reducers/game.js)
  'updateCursor',
  'addPing',
  'updateDisplayName',
  'updateColor',
  'updateCell',
  'check',
  'reveal',
  'reset',
  'updateClock',
  'chat',
  'markSolved',
  'unmarkSolved',
  // fencing games (src/shared/fencingGameEvents/allEventDefs.ts)
  'updateTeamId',
  'updateTeamName',
  'revealAllClues',
  'startGame',
  'sendChatMessage',
]);

export const ROOM_EVENT_TYPES = new Set(['USER_PING', 'SET_GAME']);

export const MAX_GAME_EVENT_BYTES = 256 * 1024;
export const MAX_ROOM_EVENT_BYTES = 4 * 1024;
const MAX_ID_LENGTH = 128;
const MAX_COORD = 999;
const MAX_SCOPE_CELLS = 10000;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function isCoord(v: unknown): boolean {
  return Number.isInteger(v) && (v as number) >= 0 && (v as number) <= MAX_COORD;
}

function isCell(v: unknown): boolean {
  return isPlainObject(v) && isCoord(v.r) && isCoord(v.c);
}

function isShortString(v: unknown): boolean {
  return typeof v === 'string' && v.length > 0 && v.length <= MAX_ID_LENGTH;
}

// Serialized size in UTF-8 bytes (what is stored and sent; a string's length
// counts UTF-16 units, so CJK text would get ~3x the cap), or Infinity when it
// can't be serialized (a cycle can't arrive over the wire, but a BigInt or a
// getter that throws shouldn't crash the handler either).
function jsonSize(v: unknown): number {
  try {
    const json = JSON.stringify(v);
    return json === undefined ? 0 : Buffer.byteLength(json, 'utf8');
  } catch {
    return Infinity;
  }
}

export function validateGameEvent(event: unknown): string | null {
  if (!isPlainObject(event)) return 'event not an object';
  if (typeof event.type !== 'string' || !CLIENT_GAME_EVENT_TYPES.has(event.type)) return 'unknown type';
  const {params} = event;
  if (params !== undefined && params !== null) {
    if (!isPlainObject(params)) return 'params not an object';
    if ('id' in params && !isShortString(params.id)) return 'bad id';
    if ('cell' in params && !isCell(params.cell)) return 'bad cell';
    if ('scope' in params) {
      const {scope} = params;
      if (!Array.isArray(scope) || scope.length > MAX_SCOPE_CELLS || !scope.every(isCell)) return 'bad scope';
    }
  }
  if (jsonSize(event) > MAX_GAME_EVENT_BYTES) return 'too large';
  return null;
}

export function validateRoomEvent(event: unknown): string | null {
  if (!isPlainObject(event)) return 'event not an object';
  if (typeof event.type !== 'string' || !ROOM_EVENT_TYPES.has(event.type)) return 'unknown type';
  const {params} = event;
  if (!isPlainObject(params)) return 'params not an object';
  if (event.type === 'USER_PING' && !isShortString(params.uid)) return 'bad uid';
  if (event.type === 'SET_GAME' && !isShortString(params.gid)) return 'bad gid';
  if ('uid' in event && event.uid !== undefined && !isShortString(event.uid)) return 'bad uid';
  if (jsonSize(event) > MAX_ROOM_EVENT_BYTES) return 'too large';
  return null;
}
