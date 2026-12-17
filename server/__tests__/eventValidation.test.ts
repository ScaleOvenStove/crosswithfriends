import {
  CLIENT_GAME_EVENT_TYPES,
  MAX_GAME_EVENT_BYTES,
  validateGameEvent,
  validateRoomEvent,
} from '../eventValidation';

const cell = {r: 3, c: 4};

// One event per type, in the shape the clients send it.
const realEvents: Record<string, Record<string, unknown>> = {
  updateCursor: {type: 'updateCursor', timestamp: 1, params: {id: 'd1', cell, timestamp: 1}},
  addPing: {type: 'addPing', timestamp: 1, params: {id: 'd1', cell, timestamp: 1}},
  updateDisplayName: {type: 'updateDisplayName', timestamp: 1, params: {id: 'd1', displayName: 'Ann'}},
  updateColor: {type: 'updateColor', timestamp: 1, params: {id: 'd1', color: 'hsl(1,50%,50%)'}},
  updateCell: {
    type: 'updateCell',
    timestamp: 1,
    params: {id: 'd1', cell, value: 'REBUS', color: 'x', pencil: false, autocheck: false},
  },
  check: {type: 'check', timestamp: 1, params: {id: 'd1', scope: [cell, {r: 0, c: 0}]}},
  reveal: {type: 'reveal', timestamp: 1, params: {id: 'd1', scope: [cell]}},
  reset: {type: 'reset', timestamp: 1, params: {id: 'd1', scope: [], force: true}},
  updateClock: {type: 'updateClock', timestamp: 1, params: {action: 'pause', totalTime: 10}},
  chat: {type: 'chat', timestamp: 1, params: {text: 'hi', senderId: 'd1', sender: 'Ann'}},
  markSolved: {type: 'markSolved', timestamp: 1, params: {}},
  unmarkSolved: {type: 'unmarkSolved', timestamp: 1, params: {}},
  updateTeamId: {type: 'updateTeamId', timestamp: 1, params: {id: 'd1', teamId: 2}},
  updateTeamName: {type: 'updateTeamName', timestamp: 1, params: {teamId: '1', teamName: 'Red'}},
  revealAllClues: {type: 'revealAllClues', timestamp: 1, params: {}},
  startGame: {type: 'startGame', timestamp: 1, params: {}},
  sendChatMessage: {type: 'sendChatMessage', timestamp: 1, params: {id: 'd1', message: 'hi'}},
};

describe('validateGameEvent', () => {
  it('has a real-shaped example for every allowed type', () => {
    expect(Object.keys(realEvents).sort()).toEqual([...CLIENT_GAME_EVENT_TYPES].sort());
  });

  it.each(Object.entries(realEvents))('accepts a real %s event', (_type, event) => {
    expect(validateGameEvent(event)).toBeNull();
  });

  it('accepts missing or null params', () => {
    expect(validateGameEvent({type: 'startGame', timestamp: 1})).toBeNull();
    expect(validateGameEvent({type: 'startGame', timestamp: 1, params: null})).toBeNull();
  });

  it.each([
    ['not an object', 'updateCell', 'event not an object'],
    ['an array', [], 'event not an object'],
    ['null', null, 'event not an object'],
  ])('rejects an event that is %s', (_label, event, reason) => {
    expect(validateGameEvent(event)).toBe(reason);
  });

  it.each(['create', 'nonExistentAction', 'constructor', 'toString', '__proto__', 'hasOwnProperty'])(
    'rejects type %s',
    (type) => {
      expect(validateGameEvent({type, timestamp: 1, params: {}})).toBe('unknown type');
    }
  );

  it('rejects a non-string type', () => {
    expect(validateGameEvent({type: 7, params: {}})).toBe('unknown type');
  });

  it.each([
    ['a string', 'x'],
    ['an array', [cell]],
    ['a class instance', new Date()],
  ])('rejects params that are %s', (_label, params) => {
    expect(validateGameEvent({type: 'updateCell', timestamp: 1, params})).toBe('params not an object');
  });

  it.each([
    ['a number', 5],
    ['an object', {}],
    ['empty', ''],
    ['too long', 'x'.repeat(129)],
  ])('rejects an id that is %s', (_label, id) => {
    expect(validateGameEvent({type: 'updateCell', timestamp: 1, params: {id, cell}})).toBe('bad id');
  });

  it.each([
    ['a prototype key row', {r: '__proto__', c: 0}],
    ['a fractional column', {r: 0, c: 1.5}],
    ['a negative row', {r: -1, c: 0}],
    ['a huge column', {r: 0, c: 1000}],
    ['missing c', {r: 0}],
    ['not an object', [0, 0]],
    ['null', null],
  ])('rejects a cell with %s', (_label, bad) => {
    expect(validateGameEvent({type: 'updateCursor', timestamp: 1, params: {id: 'd1', cell: bad}})).toBe(
      'bad cell'
    );
  });

  it.each([
    ['a string', 'puzzle'],
    ['a list with a bad cell', [cell, {r: 'x', c: 0}]],
    ['too many cells', Array.from({length: 10001}, () => cell)],
  ])('rejects a scope that is %s', (_label, scope) => {
    expect(validateGameEvent({type: 'check', timestamp: 1, params: {id: 'd1', scope}})).toBe('bad scope');
  });

  it('accepts the largest scope it allows', () => {
    const scope = Array.from({length: 10000}, () => cell);
    expect(validateGameEvent({type: 'reveal', timestamp: 1, params: {id: 'd1', scope}})).toBeNull();
  });

  it('rejects an event over the size cap, and accepts one just under it', () => {
    const big = (n: number) => ({type: 'chat', timestamp: 1, params: {text: 'x'.repeat(n)}});
    expect(validateGameEvent(big(MAX_GAME_EVENT_BYTES))).toBe('too large');
    expect(validateGameEvent(big(MAX_GAME_EVENT_BYTES - 200))).toBeNull();
  });

  it('measures the cap in UTF-8 bytes, not characters', () => {
    // 3 bytes each in UTF-8, 1 UTF-16 unit each.
    const cjk = (n: number) => ({type: 'chat', timestamp: 1, params: {text: '漢'.repeat(n)}});
    expect(validateGameEvent(cjk(Math.ceil(MAX_GAME_EVENT_BYTES / 3) + 1))).toBe('too large');
    expect(validateGameEvent(cjk(Math.floor(MAX_GAME_EVENT_BYTES / 3) - 100))).toBeNull();
    const room = {type: 'SET_GAME', uid: 'd1', params: {gid: 'g', pad: '漢'.repeat(1500)}};
    expect(validateRoomEvent(room)).toBe('too large');
  });

  it('rejects an event that cannot be serialized', () => {
    expect(validateGameEvent({type: 'chat', timestamp: 1, params: {text: 'hi', n: BigInt(1)}})).toBe(
      'too large'
    );
  });
});

describe('validateRoomEvent', () => {
  it('accepts the two room event types in the shape the client sends', () => {
    expect(validateRoomEvent({type: 'USER_PING', timestamp: 1, uid: 'd1', params: {uid: 'd1'}})).toBeNull();
    expect(
      validateRoomEvent({type: 'SET_GAME', timestamp: 1, uid: 'd1', params: {gid: '123-abc'}})
    ).toBeNull();
  });

  it.each([
    [{type: 'chat', params: {}}, 'unknown type'],
    [{type: 'USER_PING'}, 'params not an object'],
    [{type: 'USER_PING', params: {uid: 5}}, 'bad uid'],
    [{type: 'SET_GAME', params: {gid: ''}}, 'bad gid'],
    [{type: 'SET_GAME', uid: {}, params: {gid: 'g'}}, 'bad uid'],
    [{type: 'SET_GAME', uid: 'd1', params: {gid: 'g', pad: 'x'.repeat(5000)}}, 'too large'],
    ['USER_PING', 'event not an object'],
  ])('rejects %j', (event, reason) => {
    expect(validateRoomEvent(event)).toBe(reason);
  });
});
