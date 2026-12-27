import {pool, resetPoolMocks} from '../__mocks__/pool';

jest.mock('../model/pool', () => require('../__mocks__/pool'));
jest.mock('../auth/jwt', () => ({
  verifyAccessToken: jest.fn(),
}));
jest.mock('@sentry/node', () => ({
  captureException: jest.fn(),
}));

import SocketManager from '../SocketManager';
import {verifyAccessToken} from '../auth/jwt';
import * as Sentry from '@sentry/node';

type AnyFn = (...args: unknown[]) => unknown;

// Minimal mock for socket.io Server and Socket
function createMockIo() {
  const emitFn = jest.fn();
  const toFn = jest.fn(() => ({emit: emitFn}));

  const socketHandlers: Record<string, AnyFn> = {};
  // Pre-populate `rooms` with the default test gid so handler tests that
  // invoke game_event directly (without going through join_game) don't
  // trip the production room-membership check. Tests that want to verify
  // the rejection path can clear the set or use a different gid.
  const rooms = new Set<string>(['game-g1']);
  const mockSocket = {
    handshake: {auth: {} as Record<string, string>},
    data: {} as any,
    rooms,
    join: jest.fn((room: string) => rooms.add(room)),
    leave: jest.fn((room: string) => rooms.delete(room)),
    use: jest.fn(),
    emit: jest.fn(),
    on: jest.fn((event: string, handler: AnyFn) => {
      socketHandlers[event] = handler;
    }),
  };

  const middlewares: AnyFn[] = [];
  const io = {
    to: toFn,
    use: jest.fn((fn: AnyFn) => middlewares.push(fn)),
    on: jest.fn((event: string, handler: AnyFn) => {
      if (event === 'connection') {
        // Run middleware first, then connection handler
        const next = jest.fn();
        for (const mw of middlewares) {
          mw(mockSocket, next);
        }
        handler(mockSocket);
      }
    }),
  } as any;

  return {io, mockSocket, socketHandlers, emitFn, toFn};
}

describe('SocketManager', () => {
  beforeEach(() => {
    resetPoolMocks();
    pool.query.mockResolvedValue({rows: []});
    (verifyAccessToken as jest.Mock).mockReset();
    (Sentry.captureException as jest.Mock).mockClear();
  });

  describe('addGameEvent', () => {
    it('persists non-ephemeral events to the database', async () => {
      const {io, emitFn, toFn} = createMockIo();
      const sm = new SocketManager(io);

      await sm.addGameEvent('g1', {
        timestamp: 1700000000000,
        type: 'updateCell',
        params: {id: 'p1'},
      });

      // The event, then the player's game_players row (see model/game_players)
      const sqls = pool.query.mock.calls.map(([sql]) => String(sql));
      expect(sqls.filter((sql) => sql.includes('INSERT INTO game_events'))).toHaveLength(1);
      expect(toFn).toHaveBeenCalledWith('game-g1');
      expect(emitFn).toHaveBeenCalledWith('game_event', expect.objectContaining({type: 'updateCell'}), 'g1');
    });

    it('skips persistence for ephemeral events (updateCursor)', async () => {
      const {io, emitFn} = createMockIo();
      const sm = new SocketManager(io);

      await sm.addGameEvent('g1', {
        timestamp: 1700000000000,
        type: 'updateCursor',
        params: {id: 'p1'},
      });

      expect(pool.query).not.toHaveBeenCalled();
      expect(emitFn).toHaveBeenCalledWith(
        'game_event',
        expect.objectContaining({type: 'updateCursor'}),
        'g1'
      );
    });

    it('skips persistence for ephemeral events (addPing)', async () => {
      const {io} = createMockIo();
      const sm = new SocketManager(io);

      await sm.addGameEvent('g1', {
        timestamp: 1700000000000,
        type: 'addPing',
        params: {},
      });

      expect(pool.query).not.toHaveBeenCalled();
    });
  });

  describe('identity event', () => {
    it('tells the client the account its token was accepted as', () => {
      (verifyAccessToken as jest.Mock).mockReturnValue({userId: 'u1'});
      const {io, mockSocket} = createMockIo();
      mockSocket.handshake.auth = {token: 'good'};
      new SocketManager(io).listen();
      expect(mockSocket.emit).toHaveBeenCalledWith('identity', {userId: 'u1'});
    });

    it('reports a guest when the token is rejected (expired, forged)', () => {
      (verifyAccessToken as jest.Mock).mockReturnValue(null);
      const {io, mockSocket} = createMockIo();
      mockSocket.handshake.auth = {token: 'expired'};
      new SocketManager(io).listen();
      expect(mockSocket.emit).toHaveBeenCalledWith('identity', {userId: null});
    });
  });

  describe('guest key registration on handshake', () => {
    const guestKeyCalls = () =>
      pool.query.mock.calls.filter(([sql]: [string]) => String(sql).includes('guest_keys'));

    it('registers the browser secret for the claimed guest id', async () => {
      const {io, mockSocket} = createMockIo();
      mockSocket.handshake.auth = {dfacId: 'dfac-hs-1', dfacSecret: 'a'.repeat(64)};
      new SocketManager(io).listen();
      await new Promise((r) => setImmediate(r));
      // The mock returns no rows, so the claim also re-reads (see claimGuestKey).
      expect(guestKeyCalls()[0][0]).toContain('INSERT INTO guest_keys');
      expect(guestKeyCalls()[0][1][0]).toBe('dfac-hs-1');
    });

    it('does not touch guest_keys when the client sends no secret', async () => {
      const {io, mockSocket} = createMockIo();
      mockSocket.handshake.auth = {dfacId: 'dfac-hs-2'};
      new SocketManager(io).listen();
      await new Promise((r) => setImmediate(r));
      expect(guestKeyCalls()).toHaveLength(0);
    });

    it('reports a registration failure without failing the connection', async () => {
      pool.query.mockImplementation((sql: string) =>
        String(sql).includes('guest_keys')
          ? Promise.reject(new Error('db down'))
          : Promise.resolve({rows: []})
      );
      const {io, mockSocket} = createMockIo();
      mockSocket.handshake.auth = {dfacId: 'dfac-hs-3', dfacSecret: 'b'.repeat(64)};
      new SocketManager(io).listen();
      await new Promise((r) => setImmediate(r));
      expect(mockSocket.data.dfacId).toBe('dfac-hs-3');
      expect(Sentry.captureException).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({extra: {note: 'guest key (handshake)'}})
      );
    });
  });

  describe('game_event socket handler', () => {
    it('rejects events with missing event object', async () => {
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation();
      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      const ack = jest.fn();
      await socketHandlers['game_event']({gid: 'g1', event: null}, ack);

      expect(ack).toHaveBeenCalledWith({error: 'invalid event'});
      expect(pool.query).not.toHaveBeenCalled();
      consoleSpy.mockRestore();
    });

    it('rejects events with non-string type', async () => {
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation();
      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      const ack = jest.fn();
      await socketHandlers['game_event']({gid: 'g1', event: {type: 123, timestamp: 1000}}, ack);

      expect(ack).toHaveBeenCalledWith({error: 'invalid event'});
      expect(pool.query).not.toHaveBeenCalled();
      consoleSpy.mockRestore();
    });

    it('rejects events with missing gid', async () => {
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation();
      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      const ack = jest.fn();
      await socketHandlers['game_event'](
        {gid: undefined, event: {type: 'updateCell', timestamp: 1000, params: {}}},
        ack
      );

      expect(ack).toHaveBeenCalledWith({error: 'invalid gid'});
      expect(pool.query).not.toHaveBeenCalled();
      consoleSpy.mockRestore();
    });

    it('replaces non-numeric timestamps with Date.now()', async () => {
      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      const now = Date.now();
      const ack = jest.fn();
      const event = {type: 'updateCursor', timestamp: {'.sv': 'timestamp'}, params: {}};
      await socketHandlers['game_event']({gid: 'g1', event}, ack);

      expect(typeof event.timestamp).toBe('number');
      expect(event.timestamp).toBeGreaterThanOrEqual(now);
      expect(ack).toHaveBeenCalled();
    });

    // The game clock is accumulated from diffs between consecutive event
    // timestamps, so client-supplied ones let a player's device clock skew be
    // charged to the timer (the ~30s jump on the first letter typed).
    it('overwrites client-supplied timestamps with server time', async () => {
      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      const now = Date.now();
      const ack = jest.fn();
      // A device whose clock is 30s fast.
      const event = {type: 'updateCursor', timestamp: now + 30_000, params: {}};
      await socketHandlers['game_event']({gid: 'g1', event}, ack);

      expect(event.timestamp).toBeGreaterThanOrEqual(now);
      expect(event.timestamp).toBeLessThan(now + 30_000);
      expect(ack).toHaveBeenCalled();
    });

    it('persists and broadcasts the server timestamp, not the client one', async () => {
      const {io, socketHandlers, emitFn} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      // gameExists: create event found
      pool.query.mockResolvedValueOnce({rowCount: 1, rows: [{}]});

      const now = Date.now();
      const ack = jest.fn();
      const event = {type: 'updateCell', timestamp: 1700000000000, params: {id: 'p1'}};
      await socketHandlers['game_event']({gid: 'g1', event}, ack);

      expect(event.timestamp).toBeGreaterThanOrEqual(now);
      // Broadcast payload carries the server timestamp...
      expect(emitFn).toHaveBeenCalledWith(
        'game_event',
        expect.objectContaining({timestamp: event.timestamp}),
        'g1'
      );
      // ...and so does the persisted row's ts column.
      const insert = pool.query.mock.calls.find((call: unknown[]) =>
        String(call[0]).includes('INSERT INTO game_events')
      );
      expect(insert).toBeDefined();
      expect(new Date(insert![1][2] as string).getTime()).toBe(event.timestamp);
    });

    // The validation above the stamp awaits, so handlers for consecutive
    // packets from one socket interleave. Stamping after those awaits let
    // whichever handler cleared them first claim the earlier timestamp, which
    // would persist two rapid edits to the same cell in reverse order.
    it('stamps by arrival order even when validation awaits interleave', async () => {
      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      // Make the first event's gameExists lookup slow and the rest immediate.
      let queries = 0;
      pool.query.mockImplementation(async () => {
        queries += 1;
        if (queries === 1) await new Promise((resolve) => setTimeout(resolve, 50));
        return {rowCount: 1, rows: [{}]};
      });

      const first = {type: 'updateCell', timestamp: 1, params: {id: 'p1', cell: {r: 0, c: 0}, value: 'A'}};
      const second = {type: 'updateCell', timestamp: 2, params: {id: 'p1', cell: {r: 0, c: 0}, value: 'B'}};
      await Promise.all([
        socketHandlers['game_event']({gid: 'g1', event: first}, jest.fn()),
        socketHandlers['game_event']({gid: 'g1', event: second}, jest.fn()),
      ]);

      // Arrival order is first → second, so its stamps must not invert.
      expect(second.timestamp).toBeGreaterThanOrEqual(first.timestamp);
      // And neither carries the 50ms the slow lookup spent waiting.
      expect(second.timestamp - first.timestamp).toBeLessThan(50);
    });

    // tick() charges the gap between consecutive stamps to the game clock, and
    // this counter is shared by every game, so a stamp that runs ahead of real
    // time turns into phantom solve time everywhere.
    it('never runs the stamp ahead of real time, however long the burst', () => {
      const {io} = createMockIo();
      const sm = new SocketManager(io);

      const frozen = 1700000000000;
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(frozen);
      try {
        for (let i = 0; i < 3000; i += 1) {
          expect(sm.nextEventStamp()).toBe(frozen);
        }
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('does not move backward when the server clock steps back', () => {
      const {io} = createMockIo();
      const sm = new SocketManager(io);

      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1700000005000);
      try {
        expect(sm.nextEventStamp()).toBe(1700000005000);
        // NTP correction moves the clock back two seconds.
        nowSpy.mockReturnValue(1700000003000);
        expect(sm.nextEventStamp()).toBe(1700000005000);
        // And it tracks real time again once the clock passes the clamp.
        nowSpy.mockReturnValue(1700000006000);
        expect(sm.nextEventStamp()).toBe(1700000006000);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('stamps verifiedUserId when socket is authenticated', async () => {
      (verifyAccessToken as jest.Mock).mockReturnValue({userId: 'user-42'});
      const {io, socketHandlers, mockSocket} = createMockIo();
      mockSocket.handshake.auth = {token: 'valid-token'};

      const sm = new SocketManager(io);
      sm.listen();

      // isIdentityBanned reads moderation state (bans + locks +
      // restrictions + create event for owner caching) on first contact
      // with this gid.
      pool.query.mockResolvedValueOnce({rows: []});
      pool.query.mockResolvedValueOnce({rows: []});
      pool.query.mockResolvedValueOnce({rows: []});
      pool.query.mockResolvedValueOnce({rows: []});
      // gameExists check — game has a create event
      pool.query.mockResolvedValueOnce({rowCount: 1, rows: [{}]});
      const ack = jest.fn();
      const event = {type: 'updateCell', timestamp: 1700000000000, params: {id: 'p1'}} as any;
      await socketHandlers['game_event']({gid: 'g1', event}, ack);

      expect(event.verifiedUserId).toBe('user-42');
      expect(ack).toHaveBeenCalled();
    });

    it('does not stamp verifiedUserId for unauthenticated sockets', async () => {
      (verifyAccessToken as jest.Mock).mockReturnValue(null);
      const {io, socketHandlers} = createMockIo();

      const sm = new SocketManager(io);
      sm.listen();

      const ack = jest.fn();
      const event = {type: 'updateCell', timestamp: 1700000000000, params: {id: 'p1'}} as any;
      await socketHandlers['game_event']({gid: 'g1', event}, ack);

      expect(event.verifiedUserId).toBeUndefined();
      expect(ack).toHaveBeenCalled();
    });

    it('catches DB errors and reports to Sentry', async () => {
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation();
      const dbError = new Error('connection refused');
      pool.query.mockRejectedValueOnce(dbError);

      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      const ack = jest.fn();
      await socketHandlers['game_event'](
        {gid: 'g1', event: {type: 'updateCell', timestamp: 1700000000000, params: {}}},
        ack
      );

      expect(Sentry.captureException).toHaveBeenCalledWith(dbError);
      expect(ack).not.toHaveBeenCalled();
      consoleSpy.mockRestore();
    });

    it.each([
      ['the database shutting down', Object.assign(new Error('terminating connection'), {code: '57P01'})],
      ['a refused connection', Object.assign(new Error('connect ECONNREFUSED'), {code: 'ECONNREFUSED'})],
      ['a pool checkout timeout', new Error('timeout exceeded when trying to connect')],
    ])('acks %s as unavailable so the client queues it at once', async (_label, dbError) => {
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation();
      pool.query.mockRejectedValueOnce(dbError);

      const {io, socketHandlers, emitFn} = createMockIo();
      new SocketManager(io).listen();

      const ack = jest.fn();
      await socketHandlers['game_event'](
        {gid: 'g1', event: {type: 'updateCell', timestamp: 1700000000000, params: {}}},
        ack
      );

      expect(Sentry.captureException).toHaveBeenCalledWith(dbError);
      expect(ack).toHaveBeenCalledWith({error: 'unavailable'});
      expect(emitFn).not.toHaveBeenCalledWith('game_event', expect.anything(), expect.anything());
      consoleSpy.mockRestore();
    });

    it('strips verifiedUserId from unauthenticated events', async () => {
      (verifyAccessToken as jest.Mock).mockReturnValue(null);
      const {io, socketHandlers} = createMockIo();

      const sm = new SocketManager(io);
      sm.listen();

      // gameExists check — game has a create event
      pool.query.mockResolvedValueOnce({rowCount: 1, rows: [{}]});
      const ack = jest.fn();
      const event = {
        type: 'updateCell',
        timestamp: 1700000000000,
        params: {id: 'p1'},
        verifiedUserId: 'spoofed',
      } as any;
      await socketHandlers['game_event']({gid: 'g1', event}, ack);

      expect(event.verifiedUserId).toBeUndefined();
      expect(ack).toHaveBeenCalled();
    });

    it('does not crash when ack is not provided', async () => {
      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      // Should not throw even without ack callback
      await expect(
        socketHandlers['game_event']({gid: 'g1', event: {type: 'updateCursor', timestamp: 1000, params: {}}})
      ).resolves.not.toThrow();
    });

    it('rejects persisted events for gids without a create event or snapshot', async () => {
      const {io, socketHandlers, mockSocket} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();
      // Pretend the socket joined this gid already so we exercise the
      // gameExists gate rather than the upstream room-membership check.
      mockSocket.rooms.add('game-orphan-gid');

      // gameExists: no create event, then no snapshot
      pool.query.mockResolvedValueOnce({rowCount: 0, rows: []}); // create event lookup
      pool.query.mockResolvedValueOnce({rows: []}); // getGameSnapshot

      const ack = jest.fn();
      const event = {type: 'updateCell', timestamp: 1700000000000, params: {id: 'p1'}};
      await socketHandlers['game_event']({gid: 'orphan-gid', event}, ack);

      expect(ack).toHaveBeenCalledWith({error: 'unknown game'});
      // Only the two gameExists lookups should have run — no INSERT
      expect(pool.query).toHaveBeenCalledTimes(2);
    });

    it('caches gameExists result per socket', async () => {
      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      // First event: gameExists hits DB and finds create event
      pool.query.mockResolvedValueOnce({rowCount: 1, rows: [{}]});
      const ack1 = jest.fn();
      await socketHandlers['game_event'](
        {gid: 'g1', event: {type: 'updateCell', timestamp: 1700000000000, params: {id: 'p1'}}},
        ack1
      );
      expect(ack1).toHaveBeenCalledWith();

      // Second event for the same gid should NOT call gameExists again — only INSERT
      pool.query.mockClear();
      const ack2 = jest.fn();
      await socketHandlers['game_event'](
        {gid: 'g1', event: {type: 'updateCell', timestamp: 1700000000001, params: {id: 'p1'}}},
        ack2
      );
      expect(ack2).toHaveBeenCalledWith();
      // Only one query should have run (the INSERT) — the gameExists check was cached
      expect(pool.query).toHaveBeenCalledTimes(1);
    });

    it('rejects create events over the socket (HTTP-only bootstrap)', async () => {
      // Allowing socket-side creates lets any authed player emit a backdated
      // create with their own params.creator. getGameOwner reads earliest by
      // ts → the impostor's row → privilege escalation through /kick, /lock,
      // /unlock. Real bootstrap happens via /api/game POST.
      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      const ack = jest.fn();
      await socketHandlers['game_event'](
        {
          gid: 'g1',
          event: {
            type: 'create',
            timestamp: 1, // backdated to win the ORDER BY ts ASC race
            params: {pid: 'p1', creator: {dfacId: 'attacker'}},
          },
        },
        ack
      );

      expect(ack).toHaveBeenCalledWith({error: 'create not allowed over socket'});
      expect(pool.query).not.toHaveBeenCalled();
    });

    it('allows ephemeral events to bypass the gate', async () => {
      const {io, socketHandlers, mockSocket} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();
      // Ephemeral cursor/ping still require the socket to be in the room.
      // The "gate" this test is about is the gameExists check, not the
      // room-membership one — pretend we joined already.
      mockSocket.rooms.add('game-orphan-gid');

      const ack = jest.fn();
      await socketHandlers['game_event'](
        {gid: 'orphan-gid', event: {type: 'updateCursor', timestamp: 1000, params: {}}},
        ack
      );

      expect(ack).toHaveBeenCalledWith();
      // No DB query should have run for an ephemeral event
      expect(pool.query).not.toHaveBeenCalled();
    });

    it('rejects non-create events from sockets that never joined the room', async () => {
      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();
      // No mockSocket.rooms.add — the new gid was never joined. Without
      // this gate, a client could skip join_game (which is what enforces
      // bans + locks) and still emit updateCell/chat directly.

      const ack = jest.fn();
      await socketHandlers['game_event'](
        {gid: 'unjoined-gid', event: {type: 'updateCell', timestamp: 1000, params: {id: 'p1'}}},
        ack
      );
      expect(ack).toHaveBeenCalledWith({error: 'not in game'});
      expect(pool.query).not.toHaveBeenCalled();
    });

    describe('owner-only action restrictions', () => {
      // Moderation state is loaded by 4 parallel queries in this order:
      // bans, locks, restrictions, create event (creator). Each test uses
      // a unique gid so the per-gid moderation cache doesn't leak.
      function mockModerationState({
        restrictions = [],
        creator = null,
      }: {
        restrictions?: Array<'check' | 'reveal' | 'reset'>;
        creator?: {userId?: string; dfacId?: string} | null;
      }): void {
        pool.query.mockResolvedValueOnce({rows: []}); // bans
        pool.query.mockResolvedValueOnce({rows: []}); // locks
        pool.query.mockResolvedValueOnce({rows: restrictions.map((action) => ({action}))});
        pool.query.mockResolvedValueOnce({rows: creator ? [{creator}] : []});
      }

      it('rejects a restricted reveal from a non-owner', async () => {
        (verifyAccessToken as jest.Mock).mockReturnValue({userId: 'not-owner'});
        const {io, socketHandlers, mockSocket} = createMockIo();
        mockSocket.handshake.auth = {token: 'valid'};
        mockSocket.rooms.add('game-r1');
        const sm = new SocketManager(io);
        sm.listen();

        mockModerationState({restrictions: ['reveal'], creator: {userId: 'real-owner'}});
        // getDfacIdsForUser call (linked dfac ids for the caller)
        pool.query.mockResolvedValueOnce({rows: []});

        const ack = jest.fn();
        await socketHandlers['game_event'](
          {gid: 'r1', event: {type: 'reveal', timestamp: 1000, params: {scope: [{r: 0, c: 0}]}}},
          ack
        );

        expect(ack).toHaveBeenCalledWith({error: 'restricted'});
      });

      it('allows a restricted reveal from the owner', async () => {
        (verifyAccessToken as jest.Mock).mockReturnValue({userId: 'real-owner'});
        const {io, socketHandlers, mockSocket} = createMockIo();
        mockSocket.handshake.auth = {token: 'valid'};
        mockSocket.rooms.add('game-r2');
        const sm = new SocketManager(io);
        sm.listen();

        mockModerationState({restrictions: ['reveal'], creator: {userId: 'real-owner'}});
        pool.query.mockResolvedValueOnce({rows: []}); // getDfacIdsForUser
        pool.query.mockResolvedValueOnce({rowCount: 1, rows: [{}]}); // gameExists
        pool.query.mockResolvedValueOnce({rows: []}); // INSERT

        const ack = jest.fn();
        await socketHandlers['game_event'](
          {gid: 'r2', event: {type: 'reveal', timestamp: 1000, params: {scope: [{r: 0, c: 0}]}}},
          ack
        );

        expect(ack).toHaveBeenCalledWith();
      });

      it('rejects a restricted check from an unauthenticated socket', async () => {
        (verifyAccessToken as jest.Mock).mockReturnValue(null);
        const {io, socketHandlers, mockSocket} = createMockIo();
        mockSocket.rooms.add('game-r3');
        const sm = new SocketManager(io);
        sm.listen();

        mockModerationState({restrictions: ['check'], creator: {userId: 'real-owner'}});
        // No getDfacIdsForUser call expected — caller has no userId.

        const ack = jest.fn();
        await socketHandlers['game_event'](
          {gid: 'r3', event: {type: 'check', timestamp: 1000, params: {scope: [{r: 0, c: 0}]}}},
          ack
        );

        expect(ack).toHaveBeenCalledWith({error: 'restricted'});
      });

      it('lets reveal through when no restriction is set, without resolving owner', async () => {
        (verifyAccessToken as jest.Mock).mockReturnValue({userId: 'anyone'});
        const {io, socketHandlers, mockSocket} = createMockIo();
        mockSocket.handshake.auth = {token: 'valid'};
        mockSocket.rooms.add('game-r4');
        const sm = new SocketManager(io);
        sm.listen();

        mockModerationState({restrictions: [], creator: {userId: 'real-owner'}});
        // No getDfacIdsForUser call — restriction short-circuits before owner resolution.
        pool.query.mockResolvedValueOnce({rowCount: 1, rows: [{}]}); // gameExists
        pool.query.mockResolvedValueOnce({rows: []}); // INSERT

        const ack = jest.fn();
        await socketHandlers['game_event'](
          {gid: 'r4', event: {type: 'reveal', timestamp: 1000, params: {scope: [{r: 0, c: 0}]}}},
          ack
        );

        expect(ack).toHaveBeenCalledWith();
      });

      it('does not gate non-restrictable event types (updateCell)', async () => {
        (verifyAccessToken as jest.Mock).mockReturnValue({userId: 'anyone'});
        const {io, socketHandlers, mockSocket} = createMockIo();
        mockSocket.handshake.auth = {token: 'valid'};
        mockSocket.rooms.add('game-r5');
        const sm = new SocketManager(io);
        sm.listen();

        // Even with reveal restricted, updateCell flows through unaffected.
        mockModerationState({restrictions: ['reveal'], creator: {userId: 'real-owner'}});
        pool.query.mockResolvedValueOnce({rowCount: 1, rows: [{}]}); // gameExists
        pool.query.mockResolvedValueOnce({rows: []}); // INSERT

        const ack = jest.fn();
        await socketHandlers['game_event'](
          {gid: 'r5', event: {type: 'updateCell', timestamp: 1000, params: {id: 'p1'}}},
          ack
        );

        expect(ack).toHaveBeenCalledWith();
      });
    });
  });

  describe('sync_all_game_events handler', () => {
    it('returns events on success', async () => {
      const eventPayload = {type: 'updateCell', timestamp: 1000, params: {}};
      // getGameEvents checks for snapshot first (returns null), then loads all events
      pool.query.mockResolvedValueOnce({rows: []}); // getGameSnapshot → no snapshot
      pool.query.mockResolvedValueOnce({rows: [{event_payload: eventPayload}]});

      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      const ack = jest.fn();
      await socketHandlers['sync_all_game_events']('g1', ack);

      expect(ack).toHaveBeenCalledWith([eventPayload]);
    });

    it('rejects invalid gid', async () => {
      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      const ack = jest.fn();
      await socketHandlers['sync_all_game_events']('', ack);

      expect(ack).toHaveBeenCalledWith({error: 'invalid gid'});
      expect(pool.query).not.toHaveBeenCalled();
    });

    it('rejects history sync from sockets that never joined the room', async () => {
      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();
      // Without the room-membership gate, a client rejected by join_game
      // (banned/locked) could still call this directly and read game/chat
      // history. Use a gid that isn't in the pre-populated room set.

      const ack = jest.fn();
      await socketHandlers['sync_all_game_events']('unjoined-gid', ack);

      expect(ack).toHaveBeenCalledWith({error: 'not in game'});
      expect(pool.query).not.toHaveBeenCalled();
    });

    it('catches DB errors and reports to Sentry', async () => {
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation();
      const dbError = new Error('query timeout');
      pool.query.mockRejectedValueOnce(dbError);

      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      const ack = jest.fn();
      await socketHandlers['sync_all_game_events']('g1', ack);

      expect(Sentry.captureException).toHaveBeenCalledWith(dbError);
      expect(ack).toHaveBeenCalledWith([]);
      consoleSpy.mockRestore();
    });
  });

  describe('sync_game_events_since handler', () => {
    it('returns events since the given stamp, without the create event', async () => {
      const eventPayload = {id: 'e1', type: 'updateCell', timestamp: 5000, params: {}};
      pool.query.mockResolvedValueOnce({rows: [{event_payload: eventPayload}]});

      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      const ack = jest.fn();
      await socketHandlers['sync_game_events_since']({gid: 'g1', since: 4000}, ack);

      expect(ack).toHaveBeenCalledWith([eventPayload]);
      const [sql, params] = pool.query.mock.calls[pool.query.mock.calls.length - 1];
      expect(sql).toContain('ts >= $2');
      expect(sql).toContain("event_type <> 'create'");
      expect(params).toEqual(['g1', new Date(4000).toISOString()]);
    });

    it.each([[undefined], [-1], [Number.NaN], ['4000']])('rejects since=%p', async (since) => {
      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      const ack = jest.fn();
      await socketHandlers['sync_game_events_since']({gid: 'g1', since}, ack);

      expect(ack).toHaveBeenCalledWith({error: 'invalid since'});
      expect(pool.query).not.toHaveBeenCalled();
    });

    it('rejects sockets that never joined the room', async () => {
      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      const ack = jest.fn();
      await socketHandlers['sync_game_events_since']({gid: 'unjoined-gid', since: 0}, ack);

      expect(ack).toHaveBeenCalledWith({error: 'not in game'});
      expect(pool.query).not.toHaveBeenCalled();
    });

    it('reports DB errors as an error, not an empty list', async () => {
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation();
      const dbError = new Error('query timeout');
      pool.query.mockRejectedValueOnce(dbError);

      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      const ack = jest.fn();
      await socketHandlers['sync_game_events_since']({gid: 'g1', since: 0}, ack);

      expect(Sentry.captureException).toHaveBeenCalledWith(dbError);
      expect(ack).toHaveBeenCalledWith({error: 'internal error'});
      consoleSpy.mockRestore();
    });
  });

  describe('join_game / leave_game handlers', () => {
    it('rejects invalid gid for join_game', async () => {
      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      const ack = jest.fn();
      await socketHandlers['join_game'](undefined, ack);

      expect(ack).toHaveBeenCalledWith({error: 'invalid gid'});
    });

    it('rejects invalid gid for leave_game', async () => {
      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      const ack = jest.fn();
      await socketHandlers['leave_game']('', ack);

      expect(ack).toHaveBeenCalledWith({error: 'invalid gid'});
    });

    // The client seeds its server/local clock offset from this, so the game
    // clock renders against server time on a refresh mid-solve — before any
    // live event has arrived to sample the offset from.
    it('acks join_game with the current server time', async () => {
      const {io, socketHandlers, mockSocket} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      const before = Date.now();
      const ack = jest.fn();
      await socketHandlers['join_game']('g1', ack);
      const after = Date.now();

      expect(mockSocket.join).toHaveBeenCalledWith('game-g1');
      const [payload] = ack.mock.calls[0];
      expect(payload.error).toBeUndefined();
      expect(payload.serverTime).toBeGreaterThanOrEqual(before);
      expect(payload.serverTime).toBeLessThanOrEqual(after);
      // Both ends of the server's own processing, so the client can cancel it
      // out rather than charging it to network flight time.
      expect(payload.serverReceivedAt).toBeGreaterThanOrEqual(before);
      expect(payload.serverReceivedAt).toBeLessThanOrEqual(payload.serverTime);
    });
  });

  describe('game_event shape validation', () => {
    it.each([
      ['an unknown type', {type: 'nonExistentAction', timestamp: 1, params: {}}],
      ['a prototype-named type', {type: 'constructor', timestamp: 1, params: {}}],
      ['params that are not an object', {type: 'updateCell', timestamp: 1, params: 'x'}],
      [
        'a cell with a non-integer row',
        {type: 'updateCell', timestamp: 1, params: {id: 'p1', cell: {r: '__proto__', c: 0}}},
      ],
      ['a non-string player id', {type: 'updateCell', timestamp: 1, params: {id: {}, cell: {r: 0, c: 0}}}],
      ['a scope that is not a list of cells', {type: 'check', timestamp: 1, params: {scope: [{r: 0}]}}],
      ['an oversized payload', {type: 'chat', timestamp: 1, params: {text: 'x'.repeat(300 * 1024)}}],
    ])('rejects %s as a terminal invalid event, before any database work', async (_label, event) => {
      const warn = jest.spyOn(console, 'warn').mockImplementation();
      const {io, socketHandlers, emitFn} = createMockIo();
      new SocketManager(io).listen();

      const ack = jest.fn();
      await socketHandlers['game_event']({gid: 'g1', event}, ack);

      expect(ack).toHaveBeenCalledWith({error: 'invalid event'});
      expect(pool.query).not.toHaveBeenCalled();
      expect(emitFn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('still answers a socket create with its own error', async () => {
      const {io, socketHandlers} = createMockIo();
      new SocketManager(io).listen();
      const ack = jest.fn();
      await socketHandlers['game_event']({gid: 'g1', event: {type: 'create', timestamp: 1, params: {}}}, ack);
      expect(ack).toHaveBeenCalledWith({error: 'create not allowed over socket'});
    });
  });

  describe('room_event socket handler', () => {
    it('rejects events with missing event object', async () => {
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation();
      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      const ack = jest.fn();
      await socketHandlers['room_event']({rid: 'r1', event: undefined}, ack);

      expect(ack).toHaveBeenCalledWith({error: 'invalid event'});
      expect(pool.query).not.toHaveBeenCalled();
      consoleSpy.mockRestore();
    });

    it('rejects events with missing rid', async () => {
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation();
      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      const ack = jest.fn();
      await socketHandlers['room_event'](
        {rid: undefined, event: {type: 'USER_PING', timestamp: 1000, uid: 'u1', params: {uid: 'u1'}}},
        ack
      );

      expect(ack).toHaveBeenCalledWith({error: 'invalid rid'});
      expect(pool.query).not.toHaveBeenCalled();
      consoleSpy.mockRestore();
    });

    const ping = (timestamp: unknown = 1700000000000) => ({
      type: 'USER_PING',
      timestamp: timestamp as number,
      uid: 'u1',
      params: {uid: 'u1'},
    });

    it('stamps server time over whatever the client sent', async () => {
      const {io, socketHandlers, mockSocket} = createMockIo();
      mockSocket.rooms.add('room-r1');
      new SocketManager(io).listen();

      const now = Date.now();
      const ack = jest.fn();
      const future = ping(now + 5 * 3600_000);
      await socketHandlers['room_event']({rid: 'r1', event: future}, ack);
      expect(future.timestamp).toBeGreaterThanOrEqual(now);
      expect(future.timestamp).toBeLessThan(now + 60_000);

      const garbage = ping('not-a-number');
      await socketHandlers['room_event']({rid: 'r1', event: garbage}, ack);
      expect(typeof garbage.timestamp).toBe('number');
      expect(ack).toHaveBeenCalledTimes(2);
      expect(ack).toHaveBeenCalledWith();
    });

    it('persists valid room events', async () => {
      const {io, socketHandlers, toFn, mockSocket} = createMockIo();
      mockSocket.rooms.add('room-r1');
      new SocketManager(io).listen();

      const ack = jest.fn();
      await socketHandlers['room_event']({rid: 'r1', event: ping()}, ack);

      expect(pool.query).toHaveBeenCalledTimes(1);
      expect(toFn).toHaveBeenCalledWith('room-r1');
      expect(ack).toHaveBeenCalledWith();
    });

    it('rejects events from a socket that has not joined the room', async () => {
      const {io, socketHandlers} = createMockIo();
      new SocketManager(io).listen();

      const ack = jest.fn();
      await socketHandlers['room_event']({rid: 'r1', event: ping()}, ack);

      expect(ack).toHaveBeenCalledWith({error: 'not in room'});
      expect(pool.query).not.toHaveBeenCalled();
    });

    it('rejects event types rooms do not have, before touching the database', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation();
      const {io, socketHandlers, mockSocket} = createMockIo();
      mockSocket.rooms.add('room-r1');
      new SocketManager(io).listen();

      const ack = jest.fn();
      await socketHandlers['room_event'](
        {rid: 'r1', event: {type: 'chat', timestamp: 1, uid: 'u1', params: {text: 'hi'}}},
        ack
      );

      expect(ack).toHaveBeenCalledWith({error: 'invalid event'});
      expect(pool.query).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('catches DB errors and reports to Sentry', async () => {
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation();
      const dbError = new Error('connection lost');
      pool.query.mockRejectedValueOnce(dbError);

      const {io, socketHandlers, mockSocket} = createMockIo();
      mockSocket.rooms.add('room-r1');
      new SocketManager(io).listen();

      const ack = jest.fn();
      await socketHandlers['room_event']({rid: 'r1', event: ping()}, ack);

      expect(Sentry.captureException).toHaveBeenCalledWith(dbError);
      expect(ack).not.toHaveBeenCalled();
      consoleSpy.mockRestore();
    });
  });

  describe('sync_all_room_events handler', () => {
    it('rejects invalid rid', async () => {
      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      const ack = jest.fn();
      await socketHandlers['sync_all_room_events']('', ack);

      expect(ack).toHaveBeenCalledWith({error: 'invalid rid'});
      expect(pool.query).not.toHaveBeenCalled();
    });

    it('catches DB errors and reports to Sentry', async () => {
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation();
      const dbError = new Error('query timeout');
      pool.query.mockRejectedValueOnce(dbError);

      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      const ack = jest.fn();
      await socketHandlers['sync_all_room_events']('r1', ack);

      expect(Sentry.captureException).toHaveBeenCalledWith(dbError);
      expect(ack).toHaveBeenCalledWith([]);
      consoleSpy.mockRestore();
    });
  });

  describe('join_room / leave_room handlers', () => {
    it('rejects invalid rid for join_room', async () => {
      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      const ack = jest.fn();
      await socketHandlers['join_room'](null, ack);

      expect(ack).toHaveBeenCalledWith({error: 'invalid rid'});
    });

    it('rejects invalid rid for leave_room', async () => {
      const {io, socketHandlers} = createMockIo();
      const sm = new SocketManager(io);
      sm.listen();

      const ack = jest.fn();
      await socketHandlers['leave_room']('', ack);

      expect(ack).toHaveBeenCalledWith({error: 'invalid rid'});
    });
  });
});
