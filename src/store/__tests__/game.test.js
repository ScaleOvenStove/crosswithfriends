import {vi} from 'vitest';

// Stub socket before importing Game
const mockSocket = {
  connected: true,
  on: vi.fn(),
  off: vi.fn(),
  once: vi.fn(),
  emit: vi.fn((...args) => {
    // auto-ack
    const cb = args[args.length - 1];
    if (typeof cb === 'function') cb();
  }),
};

vi.mock('../../sockets/getSocket', () => ({
  getSocket: vi.fn(() => Promise.resolve(mockSocket)),
}));

vi.mock('../../sockets/emitAsync', () => ({
  emitAsync: vi.fn((_socket, ...args) => {
    const cb = args[args.length - 1];
    if (typeof cb === 'function') return Promise.resolve(cb());
    return Promise.resolve();
  }),
  emitAsyncWithTimeout: vi.fn((_socket, _timeout, ..._args) => {
    return Promise.resolve();
  }),
}));

vi.mock('@sentry/react', () => ({
  captureException: vi.fn(),
}));

import Game from '../game';
import {emitAsync, emitAsyncWithTimeout} from '../../sockets/emitAsync';

// Games stay registered as live until detached, and a live Game on the same
// gid keeps another from leaving the room, so each test detaches its own.
const madeGames = [];
function makeGame() {
  const game = new Game('/game/test-123');
  madeGames.push(game);
  return game;
}

afterEach(() => {
  madeGames.splice(0).forEach((game) => game.detach());
});

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  mockSocket.connected = true;
});

// ---- Offline queue persistence ----

describe('offline event queue', () => {
  it('sends event directly when socket is connected', async () => {
    const game = makeGame();
    await game.addEvent({type: 'updateCell', timestamp: 1});

    // 2 calls: join_game (from the implicit connectToWebsocket) + game_event
    expect(emitAsyncWithTimeout).toHaveBeenCalledTimes(2);
    expect(emitAsyncWithTimeout.mock.calls.some((c) => c[2] === 'game_event')).toBe(true);
    expect(localStorage.getItem('offline_queue_test-123')).toBeNull();
  });

  it('queues event to localStorage when socket is disconnected', async () => {
    const game = makeGame();
    // Connect first so socket is assigned, then disconnect
    await game.connectToWebsocket();
    mockSocket.connected = false;

    await game.addEvent({type: 'updateCell', timestamp: 1});

    const queue = JSON.parse(localStorage.getItem('offline_queue_test-123'));
    expect(queue).toHaveLength(1);
    expect(queue[0].type).toBe('updateCell');
  });

  it('queues multiple events while offline', async () => {
    const game = makeGame();
    await game.connectToWebsocket();
    mockSocket.connected = false;

    await game.addEvent({type: 'updateCell', timestamp: 1});
    await game.addEvent({type: 'updateCell', timestamp: 2});
    await game.addEvent({type: 'updateCell', timestamp: 3});

    const queue = JSON.parse(localStorage.getItem('offline_queue_test-123'));
    expect(queue).toHaveLength(3);
  });

  it('assigns unique IDs to each event', async () => {
    const game = makeGame();
    await game.connectToWebsocket();
    mockSocket.connected = false;

    await game.addEvent({type: 'updateCell', timestamp: 1});
    await game.addEvent({type: 'updateCell', timestamp: 2});

    const queue = JSON.parse(localStorage.getItem('offline_queue_test-123'));
    expect(queue[0].id).toBeDefined();
    expect(queue[1].id).toBeDefined();
    expect(queue[0].id).not.toBe(queue[1].id);
  });

  it('sets syncState to retrying when event is queued', async () => {
    const game = makeGame();
    await game.connectToWebsocket();
    mockSocket.connected = false;

    const warnings = [];
    game.on('syncWarning', (info) => warnings.push(info));

    await game.addEvent({type: 'updateCell', timestamp: 1});

    expect(game.syncState).toBe('retrying');
    expect(warnings.length).toBeGreaterThanOrEqual(1);
    expect(warnings[0].level).toBe('retrying');
  });

  it('keeps separate queues per game', async () => {
    const game1 = new Game('/game/aaa');
    const game2 = new Game('/game/bbb');
    await game1.connectToWebsocket();
    await game2.connectToWebsocket();
    mockSocket.connected = false;

    await game1.addEvent({type: 'updateCell', timestamp: 1});
    await game2.addEvent({type: 'updateCell', timestamp: 2});
    await game2.addEvent({type: 'updateCell', timestamp: 3});

    expect(JSON.parse(localStorage.getItem('offline_queue_aaa'))).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem('offline_queue_bbb'))).toHaveLength(2);
  });

  it('appends to queue instead of sending directly when queue is non-empty', async () => {
    const game = makeGame();
    await game.connectToWebsocket();

    // Seed an existing queued event
    localStorage.setItem(
      'offline_queue_test-123',
      JSON.stringify([{id: 'old', type: 'updateCell', timestamp: 1}])
    );

    // Make flush fail so events stay in the queue for inspection
    emitAsyncWithTimeout.mockImplementation(() => Promise.reject(new Error('offline')));

    await game.addEvent({type: 'updateCell', timestamp: 2});

    const queue = JSON.parse(localStorage.getItem('offline_queue_test-123'));
    expect(queue[0].id).toBe('old');
    expect(queue[1].type).toBe('updateCell');
    expect(queue[1].timestamp).toBe(2);

    // Restore default mock
    emitAsyncWithTimeout.mockImplementation(() => Promise.resolve());
  });
});

// ---- Flush ----

describe('flushOfflineQueue', () => {
  it('sends all queued events and clears localStorage', async () => {
    const game = makeGame();
    await game.connectToWebsocket();
    emitAsyncWithTimeout.mockClear(); // discard the implicit join_game emit

    // Seed the queue as if we were offline earlier
    localStorage.setItem(
      'offline_queue_test-123',
      JSON.stringify([
        {id: 'e1', type: 'updateCell', timestamp: 1},
        {id: 'e2', type: 'updateCell', timestamp: 2},
      ])
    );

    mockSocket.connected = true;
    await game.flushOfflineQueue();

    expect(emitAsyncWithTimeout).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem('offline_queue_test-123')).toBeNull();
    expect(game.syncState).toBeNull();
  });

  it('stops on first failure and keeps remaining events in queue', async () => {
    const game = makeGame();
    await game.connectToWebsocket();

    localStorage.setItem(
      'offline_queue_test-123',
      JSON.stringify([
        {id: 'e1', type: 'updateCell', timestamp: 1},
        {id: 'e2', type: 'updateCell', timestamp: 2},
        {id: 'e3', type: 'updateCell', timestamp: 3},
      ])
    );

    // Fail on the second event
    let callCount = 0;
    emitAsyncWithTimeout.mockImplementation(() => {
      callCount += 1;
      if (callCount === 2) return Promise.reject(new Error('timeout'));
      return Promise.resolve();
    });

    mockSocket.connected = true;
    await game.flushOfflineQueue();

    // Should have stopped at e2, leaving e2 and e3 in the queue
    const remaining = JSON.parse(localStorage.getItem('offline_queue_test-123'));
    expect(remaining).toHaveLength(2);
    expect(remaining[0].id).toBe('e2');
    expect(remaining[1].id).toBe('e3');
    expect(game.syncState).toBe('retrying');

    emitAsyncWithTimeout.mockImplementation(() => Promise.resolve());
  });

  it('drops an event the server rejects as invalid instead of retrying it forever', async () => {
    const game = makeGame();
    await game.connectToWebsocket();
    const rejected = vi.fn();
    game.on('eventRejected', rejected);

    localStorage.setItem(
      'offline_queue_test-123',
      JSON.stringify([
        {id: 'bad', type: 'updateCell', timestamp: 1},
        {id: 'e2', type: 'updateCell', timestamp: 2},
      ])
    );
    emitAsyncWithTimeout.mockImplementation((_socket, _timeout, name, message) =>
      Promise.resolve(
        name === 'game_event' && message.event.id === 'bad' ? {error: 'invalid event'} : undefined
      )
    );

    mockSocket.connected = true;
    await game.flushOfflineQueue();

    expect(localStorage.getItem('offline_queue_test-123')).toBeNull();
    expect(rejected).toHaveBeenCalledWith(expect.objectContaining({reason: 'invalid event'}));
    const sentIds = emitAsyncWithTimeout.mock.calls
      .filter((c) => c[2] === 'game_event')
      .map((c) => c[3].event.id);
    expect(sentIds).toEqual(['bad', 'e2']);

    emitAsyncWithTimeout.mockImplementation(() => Promise.resolve());
  });

  it('does nothing when queue is empty', async () => {
    const game = makeGame();
    await game.connectToWebsocket();
    emitAsyncWithTimeout.mockClear(); // discard the implicit join_game emit

    await game.flushOfflineQueue();

    expect(emitAsyncWithTimeout).not.toHaveBeenCalled();
  });

  it('prevents concurrent flushes', async () => {
    const game = makeGame();
    await game.connectToWebsocket();
    emitAsyncWithTimeout.mockClear(); // discard the implicit join_game emit

    localStorage.setItem(
      'offline_queue_test-123',
      JSON.stringify([{id: 'e1', type: 'updateCell', timestamp: 1}])
    );

    // Start two flushes at the same time
    mockSocket.connected = true;
    const p1 = game.flushOfflineQueue();
    const p2 = game.flushOfflineQueue();
    await Promise.all([p1, p2]);

    // Should only have sent the event once
    expect(emitAsyncWithTimeout).toHaveBeenCalledTimes(1);
  });

  it('does not lose events appended during flush', async () => {
    const game = makeGame();
    await game.connectToWebsocket();
    emitAsyncWithTimeout.mockClear(); // discard the implicit join_game emit

    localStorage.setItem(
      'offline_queue_test-123',
      JSON.stringify([{id: 'e1', type: 'updateCell', timestamp: 1}])
    );

    // While flushing e1, simulate a concurrent addEvent writing e2 to localStorage
    emitAsyncWithTimeout.mockImplementation(() => {
      const queue = JSON.parse(localStorage.getItem('offline_queue_test-123')) || [];
      if (!queue.some((e) => e.id === 'e2')) {
        queue.push({id: 'e2', type: 'updateCell', timestamp: 2});
        localStorage.setItem('offline_queue_test-123', JSON.stringify(queue));
      }
      return Promise.resolve();
    });

    mockSocket.connected = true;
    await game.flushOfflineQueue();

    // e1 should have been sent and removed, e2 should also have been sent
    expect(localStorage.getItem('offline_queue_test-123')).toBeNull();
    expect(emitAsyncWithTimeout).toHaveBeenCalledTimes(2);

    emitAsyncWithTimeout.mockImplementation(() => Promise.resolve());
  });
});

// ---- Optimistic events ----

describe('optimistic events', () => {
  it('emits wsOptimisticEvent even when offline', async () => {
    const game = makeGame();
    await game.connectToWebsocket();
    mockSocket.connected = false;

    const optimistic = [];
    game.on('wsOptimisticEvent', (e) => optimistic.push(e));

    await game.addEvent({type: 'updateCell', timestamp: 1});

    expect(optimistic).toHaveLength(1);
    expect(optimistic[0].type).toBe('updateCell');
  });
});

// ---- Concurrent direct sends ----

describe('restoring the offline queue on load', () => {
  const queued = [
    {id: 'q1', type: 'updateCell', timestamp: 1, params: {cell: {r: 0, c: 0}, value: 'A'}},
    {id: 'q2', type: 'updateClock', timestamp: 2, params: {action: 'pause'}},
  ];

  it('re-emits events queued by an earlier page load as optimistic, in order', async () => {
    localStorage.setItem('offline_queue_test-123', JSON.stringify(queued));
    const game = makeGame();
    const optimistic = [];
    game.on('wsOptimisticEvent', (event) => optimistic.push(event));
    mockSocket.connected = false;

    const attaching = game.attach();
    // Emitted synchronously, before the socket even resolves.
    expect(optimistic.map((e) => e.id)).toEqual(['q1', 'q2']);
    await attaching;
  });

  it('emits nothing when the queue is empty', async () => {
    const game = makeGame();
    const optimistic = [];
    game.on('wsOptimisticEvent', (event) => optimistic.push(event));
    await game.attach();
    expect(optimistic).toEqual([]);
  });
});

describe('events whose direct sends time out together', () => {
  afterEach(() => {
    emitAsyncWithTimeout.mockImplementation(() => Promise.resolve());
  });

  // Two keystrokes inside one ack timeout both read an empty queue and go
  // straight to the socket. When both acks time out, each saves itself to the
  // queue — and before the fix the second saved the empty queue it read
  // before sending, overwriting the first. The lost event never echoed back,
  // so its optimistic copy froze that cell.
  it('queues both instead of the later one overwriting the earlier', async () => {
    const game = makeGame();
    await game.connectToWebsocket();

    const rejects = [];
    emitAsyncWithTimeout.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejects.push(reject);
        })
    );

    const first = game.addEvent({type: 'updateCell', timestamp: 1, params: {value: 'L'}});
    const second = game.addEvent({type: 'updateCell', timestamp: 2, params: {value: 'E'}});
    await vi.waitFor(() => expect(rejects).toHaveLength(2));

    // From here on every send (the flush retries) fails immediately.
    emitAsyncWithTimeout.mockImplementation(() => Promise.reject(new Error('offline')));
    rejects[0](new Error('timeout'));
    await first;
    rejects[1](new Error('timeout'));
    await second;

    const queue = JSON.parse(localStorage.getItem('offline_queue_test-123'));
    expect(queue.map((e) => e.params.value)).toEqual(['L', 'E']);
  });

  it('reports sent-but-unacked and queued events as pending', async () => {
    const game = makeGame();
    await game.connectToWebsocket();
    let resolveSend;
    emitAsyncWithTimeout.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSend = resolve;
        })
    );
    const sending = game.addEvent({type: 'updateCell', timestamp: 1});
    await vi.waitFor(() => expect(resolveSend).toBeDefined());
    localStorage.setItem('offline_queue_test-123', JSON.stringify([{id: 'queued', type: 'updateCell'}]));

    expect(game.pendingEventIds().size).toBe(2);

    resolveSend();
    await sending;
    expect([...game.pendingEventIds()]).toEqual(['queued']);
  });
});

// ---- Reconnect resync ----

describe('reconnect after the initial sync', () => {
  afterEach(() => {
    emitAsync.mockImplementation((_socket, ...args) => {
      const cb = args[args.length - 1];
      if (typeof cb === 'function') return Promise.resolve(cb());
      return Promise.resolve();
    });
  });

  function connectHandler() {
    const call = mockSocket.on.mock.calls.filter((c) => c[0] === 'connect').pop();
    return call[1];
  }

  it('replays events other players made while this client was disconnected', async () => {
    const game = makeGame();
    const history = [
      {id: 'c', type: 'create', timestamp: 0, params: {}},
      {id: 'a', type: 'updateCell', timestamp: 1, params: {value: 'A'}},
    ];
    emitAsync.mockImplementation((_socket, name) =>
      Promise.resolve(name === 'sync_all_game_events' ? history : undefined)
    );
    await game.attach();

    const seen = [];
    game.on('wsEvent', (e) => seen.push(e.id));
    game.on('wsCreateEvent', (e) => seen.push(e.id));

    // Someone else typed while this socket was out of the room, and an old
    // id-less event is in history too.
    history.push({id: 'b', type: 'updateCell', timestamp: 2, params: {value: 'B'}});
    history.push({type: 'updateCell', timestamp: 3, params: {value: 'C'}});
    await connectHandler()();

    // 'a' is re-emitted and deduped by HistoryWrapper; create and the id-less
    // event are skipped so neither is applied twice.
    expect(seen).toEqual(['a', 'b']);
  });

  // Another tab on the same game flushed an event this tab queued (the
  // offline queue is shared through localStorage), so only that tab saw the
  // echo. The resync has to bring it into history before 'reconnect' fires,
  // or the page's cleanup of unconfirmed optimistic events drops a letter
  // the server accepted.
  it('replays history before emitting reconnect', async () => {
    const game = makeGame();
    const history = [{id: 'c', type: 'create', timestamp: 0, params: {}}];
    emitAsync.mockImplementation((_socket, name) =>
      Promise.resolve(name === 'sync_all_game_events' ? history : undefined)
    );
    await game.attach();

    const order = [];
    game.on('wsEvent', (e) => order.push(e.id));
    game.on('reconnect', () => order.push('reconnect'));
    history.push({id: 'flushed-by-other-tab', type: 'updateCell', timestamp: 1, params: {}});
    await connectHandler()();

    expect(order).toEqual(['flushed-by-other-tab', 'reconnect']);
  });

  it('does not replay history over a game loaded from a solved snapshot', async () => {
    const game = makeGame();
    let history = [{id: 'c', type: 'create', timestamp: 0, params: {game: {solved: true}}}];
    emitAsync.mockImplementation((_socket, name) =>
      Promise.resolve(name === 'sync_all_game_events' ? history : undefined)
    );
    await game.attach();

    const seen = [];
    game.on('wsEvent', (e) => seen.push(e.id));
    // Someone chose to keep the replay, so the server now returns the full log.
    history = [
      {id: 'c', type: 'create', timestamp: 0, params: {game: {}}},
      {id: 'chat-1', type: 'chat', timestamp: 1, params: {}},
    ];
    await connectHandler()();

    expect(seen).toEqual([]);
  });

  it('does not report gameNotFound on a resync', async () => {
    const game = makeGame();
    emitAsync.mockImplementation((_socket, name) =>
      Promise.resolve(name === 'sync_all_game_events' ? [{id: 'c', type: 'create', params: {}}] : undefined)
    );
    await game.attach();
    const notFound = vi.fn();
    game.on('gameNotFound', notFound);
    emitAsync.mockImplementation((_socket, name) =>
      Promise.resolve(name === 'sync_all_game_events' ? [] : undefined)
    );
    await connectHandler()();
    expect(notFound).not.toHaveBeenCalled();
  });
});

// ---- Incremental reconnect resync ----

describe('incremental resync on reconnect', () => {
  const OVERLAP = 2 * 60 * 1000;
  let now;

  beforeEach(() => {
    now = 10_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    emitAsync.mockImplementation((_socket, ...args) => {
      const cb = args[args.length - 1];
      if (typeof cb === 'function') return Promise.resolve(cb());
      return Promise.resolve();
    });
    emitAsyncWithTimeout.mockImplementation(() => Promise.resolve());
  });

  function connectHandler() {
    return mockSocket.on.mock.calls.filter((c) => c[0] === 'connect').pop()[1];
  }
  function liveEventHandler() {
    return mockSocket.on.mock.calls.filter((c) => c[0] === 'game_event').pop()[1];
  }
  function sinceCalls() {
    return emitAsyncWithTimeout.mock.calls.filter((c) => c[2] === 'sync_game_events_since');
  }
  function fullSyncCount() {
    return emitAsync.mock.calls.filter((c) => c[1] === 'sync_all_game_events').length;
  }

  async function attachedGame(sinceResponse) {
    const game = makeGame();
    emitAsync.mockImplementation((_socket, name) =>
      Promise.resolve(name === 'sync_all_game_events' ? [{id: 'c', type: 'create', params: {}}] : undefined)
    );
    emitAsyncWithTimeout.mockImplementation((_socket, _t, name) =>
      name === 'sync_game_events_since' ? sinceResponse() : Promise.resolve()
    );
    await game.attach();
    return game;
  }

  it('fetches only events since the initial sync, not the whole history', async () => {
    const game = await attachedGame(() =>
      Promise.resolve([
        {id: 'b', type: 'updateCell', timestamp: 2, params: {}},
        {type: 'updateCell', timestamp: 3, params: {}},
      ])
    );
    const seen = [];
    game.on('wsEvent', (e) => seen.push(e.id));

    now += 60_000;
    await connectHandler()();

    expect(fullSyncCount()).toBe(1); // the initial sync only
    expect(sinceCalls()).toHaveLength(1);
    expect(sinceCalls()[0][3]).toEqual({gid: game.gid, since: 10_000_000 - OVERLAP});
    // The id-less event is skipped, as in the full resync.
    expect(seen).toEqual(['b']);
  });

  it('moves the starting point forward with live events and each resync', async () => {
    await attachedGame(() => Promise.resolve([]));

    now = 10_500_000;
    liveEventHandler()({id: 'live', type: 'updateCell', timestamp: now, params: {}});
    now = 11_000_000;
    await connectHandler()();
    expect(sinceCalls()[0][3].since).toBe(10_500_000 - OVERLAP);

    now = 12_000_000;
    await connectHandler()();
    expect(sinceCalls()[1][3].since).toBe(11_000_000 - OVERLAP);
  });

  // The device clock jumps ahead mid-session. The live event's server stamp,
  // not this device's skewed estimate, has to set the boundary.
  it('takes the boundary from the server stamp of a live event, not the device clock', async () => {
    await attachedGame(() => Promise.resolve([]));

    now = 10_000_000 + 60 * 60 * 1000; // device clock jumps an hour ahead
    liveEventHandler()({id: 'live', type: 'updateCell', timestamp: 10_300_000, params: {}});
    await connectHandler()();

    expect(sinceCalls()[0][3].since).toBe(10_300_000 - OVERLAP);
  });

  it('does not count live events that arrive while out of the room', async () => {
    await attachedGame(() => Promise.resolve([]));

    mockSocket.on.mock.calls
      .filter((c) => c[0] === 'disconnect')
      .pop()[1]();
    now = 10_900_000;
    liveEventHandler()({id: 'stale', type: 'updateCell', timestamp: now, params: {}});
    await connectHandler()();

    expect(sinceCalls()[0][3].since).toBe(10_000_000 - OVERLAP);
  });

  // Reconnect, a live event arrives while the catch-up is in flight, then the
  // socket drops again before the catch-up answers. The live event must not
  // move the boundary past the first gap, or the next reconnect skips it.
  it('keeps the boundary when a catch-up is interrupted by another disconnect', async () => {
    let answerCatchUp;
    // The first catch-up hangs until answered by hand; later ones answer at once.
    await attachedGame(() =>
      answerCatchUp ? Promise.resolve([]) : new Promise((resolve) => (answerCatchUp = resolve))
    );
    const disconnect = mockSocket.on.mock.calls.filter((c) => c[0] === 'disconnect').pop()[1];

    disconnect();
    now = 10_600_000;
    const reconnecting = connectHandler()();
    for (let i = 0; i < 10 && sinceCalls().length === 0; i++) await Promise.resolve();
    expect(sinceCalls()).toHaveLength(1);
    now = 10_700_000;
    liveEventHandler()({id: 'live-during-catch-up', type: 'updateCell', timestamp: now, params: {}});
    disconnect();
    mockSocket.connected = false;
    answerCatchUp({error: 'Socket emit timed out'});
    await reconnecting;

    mockSocket.connected = true;
    now = 10_900_000;
    await connectHandler()();

    expect(sinceCalls()[1][3].since).toBe(10_000_000 - OVERLAP);
  });

  // sync_all_game_events answers a failed DB read with []. When the
  // incremental call and its fallback both fail, that empty answer must not
  // count as caught up, or the next reconnect skips the gap.
  it('keeps the boundary when the full-resync fallback comes back empty', async () => {
    await attachedGame(() => Promise.reject(new Error('Socket emit timed out')));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    emitAsync.mockImplementation((_socket, name) =>
      Promise.resolve(name === 'sync_all_game_events' ? [] : undefined)
    );

    now = 10_600_000;
    await connectHandler()();
    emitAsyncWithTimeout.mockImplementation((_socket, _t, name) =>
      name === 'sync_game_events_since' ? Promise.resolve([]) : Promise.resolve()
    );
    now = 10_900_000;
    await connectHandler()();

    expect(sinceCalls()[1][3].since).toBe(10_000_000 - OVERLAP);
  });

  it('falls back to a full resync when the server cannot answer', async () => {
    const game = await attachedGame(() => Promise.reject(new Error('Socket emit timed out')));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    emitAsync.mockImplementation((_socket, name) =>
      Promise.resolve(
        name === 'sync_all_game_events'
          ? [
              {id: 'c', type: 'create', params: {}},
              {id: 'a', type: 'updateCell', timestamp: 1, params: {}},
            ]
          : undefined
      )
    );
    const seen = [];
    game.on('wsEvent', (e) => seen.push(e.id));

    await connectHandler()();

    expect(fullSyncCount()).toBe(2);
    expect(seen).toEqual(['a']);
  });
});

// ---- Detach ----

describe('detach', () => {
  it("removes its handlers from the shared socket and leaves the game's room", async () => {
    const game = makeGame();
    await game.connectToWebsocket();
    const registered = mockSocket.on.mock.calls.map(([name, handler]) => [name, handler]);
    const pageListener = vi.fn();
    game.on('wsEvent', pageListener);

    game.detach();

    expect(mockSocket.off.mock.calls).toEqual(registered);
    expect(registered.map(([name]) => name)).toEqual(expect.arrayContaining(['connect', 'game_event']));
    expect(mockSocket.emit).toHaveBeenCalledWith('leave_game', 'test-123');
    // Anything already in flight (a reconnect resync) has no one to reach.
    game.emitWSEvent({id: 'old-game-event', type: 'updateCell'});
    expect(pageListener).not.toHaveBeenCalled();
  });

  it('waits for an edit still awaiting its ack before leaving the room', async () => {
    const game = makeGame();
    await game.connectToWebsocket();
    let ackEdit;
    emitAsyncWithTimeout.mockImplementation(
      () =>
        new Promise((resolve) => {
          ackEdit = resolve;
        })
    );
    // The player types, then switches games before the ack comes back.
    const editing = game.addEvent({type: 'updateCell', timestamp: 1});
    await vi.waitFor(() => expect(ackEdit).toBeDefined());
    game.detach();
    expect(mockSocket.emit).not.toHaveBeenCalledWith('leave_game', 'test-123');

    ackEdit();
    await editing;
    expect(mockSocket.emit).toHaveBeenCalledWith('leave_game', 'test-123');
    emitAsyncWithTimeout.mockImplementation(() => Promise.resolve());
  });

  it('stays in the room when the page has already reopened the same game', async () => {
    const game = makeGame();
    await game.connectToWebsocket();
    let ackEdit;
    emitAsyncWithTimeout.mockImplementation(
      () =>
        new Promise((resolve) => {
          ackEdit = resolve;
        })
    );
    const editing = game.addEvent({type: 'updateCell', timestamp: 1});
    await vi.waitFor(() => expect(ackEdit).toBeDefined());
    // Away and straight back: a new Game for the same gid joins the room.
    game.detach();
    makeGame();

    ackEdit();
    await editing;
    expect(mockSocket.emit).not.toHaveBeenCalledWith('leave_game', 'test-123');
    emitAsyncWithTimeout.mockImplementation(() => Promise.resolve());
  });

  it('registers nothing when detached before the socket resolves', async () => {
    const game = makeGame();
    const connecting = game.connectToWebsocket();
    game.detach();
    await connecting;

    expect(mockSocket.on).not.toHaveBeenCalled();
    expect(game.socket).toBeUndefined();
  });
});

// ---- Retrying while the socket stays connected ----
// A database restart fails joins and writes for a minute or so without
// dropping any socket, so no reconnect comes to retry them.

describe('live events from another game', () => {
  it("ignores a broadcast for a game this tab just left, but not this game's or an untagged one", async () => {
    const game = makeGame();
    await game.connectToWebsocket();
    const received = [];
    game.on('wsEvent', (event) => received.push(event.id));
    const handler = mockSocket.on.mock.calls.filter((c) => c[0] === 'game_event').pop()[1];

    handler({id: 'other', type: 'chat', timestamp: 1, params: {text: 'gg'}}, 'other-456');
    handler({id: 'mine', type: 'chat', timestamp: 2, params: {text: 'hi'}}, 'test-123');
    handler({id: 'old-backend', type: 'chat', timestamp: 3, params: {text: 'yo'}});

    expect(received).toEqual(['mine', 'old-backend']);
  });
});

describe('retries while the socket stays connected', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    emitAsyncWithTimeout.mockImplementation(() => Promise.resolve());
    emitAsync.mockImplementation((_socket, ...args) => {
      const cb = args[args.length - 1];
      if (typeof cb === 'function') return Promise.resolve(cb());
      return Promise.resolve();
    });
  });

  const joinCalls = () => emitAsyncWithTimeout.mock.calls.filter((c) => c[2] === 'join_game').length;

  it('retries a join the server failed, then syncs and flushes', async () => {
    let joinFails = true;
    emitAsyncWithTimeout.mockImplementation((_s, _t, name) =>
      Promise.resolve(name === 'join_game' && joinFails ? {error: 'internal error'} : undefined)
    );
    const history = [{id: 'c', type: 'create', timestamp: 0, params: {}}];
    emitAsync.mockImplementation((_socket, name) =>
      Promise.resolve(name === 'sync_all_game_events' ? history : undefined)
    );
    const game = makeGame();
    const reconnected = vi.fn();
    game.on('reconnect', reconnected);
    await game.attach();
    expect(game['_joined']).toBeFalsy();
    expect(joinCalls()).toBe(1);

    // Still down at the first retry.
    await vi.advanceTimersByTimeAsync(1000);
    expect(joinCalls()).toBe(2);
    expect(game['_joined']).toBeFalsy();

    // Back up: the next retry (2s later) joins and catches up.
    joinFails = false;
    await vi.advanceTimersByTimeAsync(2000);
    expect(joinCalls()).toBe(3);
    expect(game['_joined']).toBe(true);
    expect(emitAsync.mock.calls.some((c) => c[1] === 'sync_all_game_events')).toBe(true);
    expect(reconnected).toHaveBeenCalled();

    // And stops retrying.
    await vi.advanceTimersByTimeAsync(60000);
    expect(joinCalls()).toBe(3);
  });

  it('retries a join whose ack never came', async () => {
    let first = true;
    emitAsyncWithTimeout.mockImplementation((_s, _t, name) => {
      if (name === 'join_game' && first) {
        first = false;
        return Promise.reject(new Error('Socket emit timed out'));
      }
      return Promise.resolve();
    });
    const game = makeGame();
    await game.attach();
    expect(game['_joined']).toBeFalsy();
    await vi.advanceTimersByTimeAsync(1000);
    expect(game['_joined']).toBe(true);
  });

  it('leaves a retry to the reconnect handler when the socket dropped meanwhile', async () => {
    emitAsyncWithTimeout.mockImplementation((_s, _t, name) =>
      Promise.resolve(name === 'join_game' ? {error: 'internal error'} : undefined)
    );
    const game = makeGame();
    await game.attach();
    mockSocket.connected = false;
    await vi.advanceTimersByTimeAsync(60000);
    expect(joinCalls()).toBe(1);
    expect(game).toBeTruthy();
  });

  it('stops retrying once detached', async () => {
    emitAsyncWithTimeout.mockImplementation((_s, _t, name) =>
      Promise.resolve(name === 'join_game' ? {error: 'internal error'} : undefined)
    );
    const game = makeGame();
    await game.attach();
    game.detach();
    await vi.advanceTimersByTimeAsync(60000);
    expect(joinCalls()).toBe(1);
  });

  it('retries a failed flush without waiting for another edit, backing off', async () => {
    const game = makeGame();
    await game.attach();
    let writesFail = true;
    emitAsyncWithTimeout.mockImplementation((_s, _t, name) =>
      Promise.resolve(name === 'game_event' && writesFail ? {error: 'unavailable'} : undefined)
    );
    const sends = () => emitAsyncWithTimeout.mock.calls.filter((c) => c[2] === 'game_event').length;

    await game.addEvent({type: 'updateCell', timestamp: 1, params: {}});
    // Direct send, then the flush right after queueing it.
    expect(sends()).toBe(2);
    expect(JSON.parse(localStorage.getItem('offline_queue_test-123'))).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(sends()).toBe(3);
    await vi.advanceTimersByTimeAsync(1999);
    expect(sends()).toBe(3);

    writesFail = false;
    await vi.advanceTimersByTimeAsync(1);
    expect(sends()).toBe(4);
    expect(localStorage.getItem('offline_queue_test-123')).toBeNull();
    expect(game.syncState).toBeNull();

    await vi.advanceTimersByTimeAsync(60000);
    expect(sends()).toBe(4);
  });

  it('caps the backoff at 30 seconds', async () => {
    const game = makeGame();
    await game.attach();
    emitAsyncWithTimeout.mockImplementation((_s, _t, name) =>
      Promise.resolve(name === 'game_event' ? {error: 'unavailable'} : undefined)
    );
    const sends = () => emitAsyncWithTimeout.mock.calls.filter((c) => c[2] === 'game_event').length;
    await game.addEvent({type: 'updateCell', timestamp: 1, params: {}});
    // 1+2+4+8+16 = 31s of retries, then every 30s.
    await vi.advanceTimersByTimeAsync(31000);
    const before = sends();
    await vi.advanceTimersByTimeAsync(30000);
    expect(sends()).toBe(before + 1);
  });
});
