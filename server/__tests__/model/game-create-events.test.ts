import {pool, resetPoolMocks} from '../../__mocks__/pool';

jest.mock('../../model/pool', () => require('../../__mocks__/pool'));
jest.mock('../../model/puzzle', () => ({getPuzzle: jest.fn()}));
jest.mock('../../model/game_snapshot', () => ({getGameSnapshot: jest.fn()}));

import {addInitialGameEvent, getGameEvents, getGameInfo} from '../../model/game';
import {getPuzzle} from '../../model/puzzle';
import {getGameSnapshot} from '../../model/game_snapshot';
import {makeGrid} from '../../gameUtils';

const mockGetPuzzle = getPuzzle as jest.Mock;
const mockGetSnapshot = getGameSnapshot as jest.Mock;

// 2x2 puzzle whose bottom-right cell is an image (flat index 3, empty text).
const IMAGES = {3: 'data:image/png;base64,AAAA'};
const imagePuzzle = {
  info: {title: 'Pictures'},
  grid: [
    ['A', 'B'],
    ['C', ''],
  ],
  clues: {across: [], down: []},
  images: IMAGES,
};
const plainPuzzle = {
  ...imagePuzzle,
  images: {},
  grid: [
    ['A', 'B'],
    ['C', 'D'],
  ],
};

const imageGrid = [
  [{value: ''}, {value: ''}],
  [{value: ''}, {value: '', isImage: true}],
];

function createEvent(game: any, extra: any = {}) {
  return {
    user: '',
    timestamp: 1700000000000,
    type: 'create',
    params: {pid: 'p1', version: 1, creator: {userId: 'owner'}, ...(game ? {game} : {}), ...extra},
  };
}

// What addInitialGameEvent's one pre-write check returns when the puzzle
// exists and the gid is free.
const CAN_CREATE = {puzzle_exists: true, game_exists: false};

beforeEach(() => {
  resetPoolMocks();
  mockGetPuzzle.mockReset();
  mockGetSnapshot.mockReset();
});

// iPUZ imagebg can sit on a cell that also holds a letter; makeGrid flags only
// empty-solution cells as isImage, so the grid alone can't reveal these.
const letterImagePuzzle = {...plainPuzzle, images: {0: 'data:image/png;base64,BBBB'}};

// The full body addInitialGameEvent used to store, built the same way it was.
function legacyBody(puzzle: any) {
  const gridObject = makeGrid(puzzle.grid, puzzle.images || {});
  return {
    info: puzzle.info,
    grid: gridObject.toArray(),
    solution: puzzle.grid,
    circles: [],
    shades: [],
    chat: {messages: []},
    cursor: {},
    clock: {lastUpdated: 0, totalTime: 0, trueTotalTime: 0, paused: true},
    solved: false,
    clues: gridObject.alignClues(puzzle.clues),
  };
}

describe('addInitialGameEvent', () => {
  it('stores only pid, version and creator, not a copy of the puzzle', async () => {
    pool.query.mockResolvedValueOnce({rows: [CAN_CREATE]}).mockResolvedValueOnce({rows: []});

    await addInitialGameEvent('g1', 'p1', {userId: 'owner', dfacId: null});

    const [sql, params] = pool.query.mock.calls[1];
    expect(sql).toMatch(/INSERT INTO game_events/);
    expect(params[3]).toBe('create');
    expect(params[4].params).toEqual({pid: 'p1', version: 1, creator: {userId: 'owner'}});
    expect(mockGetPuzzle).not.toHaveBeenCalled();
  });

  it('refuses an unknown puzzle without writing an event', async () => {
    pool.query.mockResolvedValueOnce({rows: [{puzzle_exists: false, game_exists: false}]});

    await expect(addInitialGameEvent('g1', 'nope')).rejects.toThrow('Puzzle not found: nope');
    expect(pool.query).toHaveBeenCalledTimes(1);
  });

  // A second create event under one gid is what broke the deployed suite:
  // the testing seed rewound the gid counter onto ids earlier runs had used.
  it('refuses a gid that already has a game without writing an event', async () => {
    pool.query.mockResolvedValueOnce({rows: [{puzzle_exists: true, game_exists: true}]});

    await expect(addInitialGameEvent('g1', 'p1')).rejects.toThrow('Game already exists: g1');
    expect(pool.query).toHaveBeenCalledTimes(1);
  });

  it('looks for the game by gid in both its create event and its snapshot', async () => {
    pool.query.mockResolvedValueOnce({rows: [CAN_CREATE]}).mockResolvedValueOnce({rows: []});

    await addInitialGameEvent('g1', 'p1');

    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toMatch(/FROM game_events WHERE gid = \$1 AND event_type = 'create'/);
    expect(sql).toMatch(/FROM game_snapshots WHERE gid = \$1/);
    expect(sql).toMatch(/FROM puzzles WHERE pid = \$2/);
    expect(params).toEqual(['g1', 'p1']);
  });
});

describe('getGameEvents: unsolved game with a slim create event', () => {
  async function writeThenRead(puzzle: any, later: any[] = []) {
    pool.query.mockResolvedValueOnce({rows: [CAN_CREATE]}).mockResolvedValueOnce({rows: []});
    await addInitialGameEvent('g1', 'p1', {userId: 'owner'});
    const stored = pool.query.mock.calls[1][1][4];

    mockGetSnapshot.mockResolvedValue(null);
    mockGetPuzzle.mockResolvedValue(puzzle);
    pool.query.mockResolvedValueOnce({rows: [stored, ...later].map((e) => ({event_payload: e}))});
    return {stored, events: await getGameEvents('g1')};
  }

  it('rebuilds the same initial board the full create event stored', async () => {
    const {stored, events} = await writeThenRead(plainPuzzle);

    expect(events[0].params.game).toEqual(legacyBody(plainPuzzle));
    expect(events[0].params.creator).toEqual({userId: 'owner'});
    expect(events[0].params.pid).toBe('p1');
    expect(events[0].timestamp).toBe(stored.timestamp);
  });

  it('keeps the later events after the rebuilt create event', async () => {
    const move = {type: 'updateCell', timestamp: 2, params: {cell: {r: 0, c: 0}, value: 'A'}};
    const {events} = await writeThenRead(plainPuzzle, [move]);

    expect(events).toHaveLength(2);
    expect(events[1]).toBe(move);
  });

  it('includes the images and image cells of an image puzzle', async () => {
    const {events} = await writeThenRead(imagePuzzle);

    expect(events[0].params.game.images).toEqual(IMAGES);
    expect(events[0].params.game.grid[1][1].isImage).toBe(true);
    expect(events[0].params.game.grid).toEqual(legacyBody(imagePuzzle).grid);
  });

  it('includes the images of lettered image cells', async () => {
    const {events} = await writeThenRead(letterImagePuzzle);

    expect(events[0].params.game.images).toEqual(letterImagePuzzle.images);
  });

  it('returns no events when the puzzle is gone', async () => {
    const {events} = await writeThenRead(null);

    expect(events).toEqual([]);
  });
});

describe('getGameEvents: images', () => {
  it('restores images on lettered cells from the hasImages marker', async () => {
    mockGetSnapshot.mockResolvedValue(null);
    mockGetPuzzle.mockResolvedValue(letterImagePuzzle);
    const create = createEvent({grid: [[{value: ''}]], hasImages: true});
    pool.query.mockResolvedValueOnce({rows: [{event_payload: create}]});

    const [loaded] = await getGameEvents('g1');

    expect(loaded.params.game.images).toEqual(letterImagePuzzle.images);
  });

  it('restores images from the puzzle for an in-progress game', async () => {
    mockGetSnapshot.mockResolvedValue(null);
    mockGetPuzzle.mockResolvedValue(imagePuzzle);
    const create = createEvent({grid: imageGrid});
    const move = {type: 'updateCell', params: {}};
    pool.query.mockResolvedValueOnce({rows: [{event_payload: create}, {event_payload: move}]});

    const events = await getGameEvents('g1');

    expect(events[0].params.game.images).toEqual(IMAGES);
    expect(events[1]).toBe(move);
  });

  it('restores images for a solved game served from its snapshot', async () => {
    mockGetSnapshot.mockResolvedValue({gid: 'g1', pid: 'p1', snapshot: {}, replayRetained: false});
    mockGetPuzzle.mockResolvedValue(imagePuzzle);
    pool.query.mockResolvedValueOnce({rows: [{event_payload: createEvent({grid: imageGrid})}]});

    const [create] = await getGameEvents('g1');

    expect(create.params.game.images).toEqual(IMAGES);
    expect(create.params.game.solved).toBe(true);
  });

  it('skips the puzzle lookup for games without image cells', async () => {
    mockGetSnapshot.mockResolvedValue(null);
    pool.query.mockResolvedValueOnce({rows: [{event_payload: createEvent({grid: [[{value: ''}]]})}]});

    await getGameEvents('g1');

    expect(mockGetPuzzle).not.toHaveBeenCalled();
  });

  it('leaves images already embedded in older create events alone', async () => {
    mockGetSnapshot.mockResolvedValue(null);
    const old = {1: 'data:image/png;base64,OLD'};
    pool.query.mockResolvedValueOnce({rows: [{event_payload: createEvent({grid: imageGrid, images: old})}]});

    const [create] = await getGameEvents('g1');

    expect(create.params.game.images).toBe(old);
    expect(mockGetPuzzle).not.toHaveBeenCalled();
  });
});

describe('getGameEvents: slim create events', () => {
  const snapshot = {
    gid: 'g1',
    pid: 'p1',
    snapshot: {grid: [[{value: 'A'}]], users: {u: {}}},
    replayRetained: false,
  };

  it('rebuilds the body from the puzzle, keeping creator and timestamp', async () => {
    mockGetSnapshot.mockResolvedValue(snapshot);
    mockGetPuzzle.mockResolvedValue(plainPuzzle);
    pool.query.mockResolvedValueOnce({rows: [{event_payload: createEvent(null)}]});

    const events = await getGameEvents('g1');

    expect(events).toHaveLength(1);
    expect(events[0].params.creator).toEqual({userId: 'owner'});
    expect(events[0].timestamp).toBe(1700000000000);
    expect(events[0].params.game.solved).toBe(true);
    expect(events[0].params.game.grid).toBe(snapshot.snapshot.grid);
    expect(events[0].params.game.solution).toEqual(plainPuzzle.grid);
  });

  it('returns no events when the puzzle is gone', async () => {
    mockGetSnapshot.mockResolvedValue(snapshot);
    mockGetPuzzle.mockResolvedValue(null);
    pool.query.mockResolvedValueOnce({rows: [{event_payload: createEvent(null)}]});

    expect(await getGameEvents('g1')).toEqual([]);
  });

  it('uses the snapshot when replay was retained after the history was archived', async () => {
    mockGetSnapshot.mockResolvedValue({...snapshot, replayRetained: true});
    mockGetPuzzle.mockResolvedValue(plainPuzzle);
    pool.query.mockResolvedValueOnce({rows: [{event_payload: createEvent(null)}]});

    const [create] = await getGameEvents('g1');

    expect(create.params.game.solution).toEqual(plainPuzzle.grid);
    expect(create.params.game.solved).toBe(true);
    expect(create.params.game.grid).toBe(snapshot.snapshot.grid);
    expect(create.params.creator).toEqual({userId: 'owner'});
  });

  it('keeps the snapshot when only chat arrived after the history was archived', async () => {
    mockGetSnapshot.mockResolvedValue({...snapshot, replayRetained: true});
    mockGetPuzzle.mockResolvedValue(plainPuzzle);
    const chat = {type: 'chat', timestamp: 3, params: {text: 'gg'}};
    pool.query.mockResolvedValueOnce({rows: [{event_payload: createEvent(null)}, {event_payload: chat}]});

    const [create, ...rest] = await getGameEvents('g1');

    expect(create.params.game.solved).toBe(true);
    expect(create.params.game.grid).toBe(snapshot.snapshot.grid);
    expect(rest).toEqual([chat]);
  });

  // A contest game is solved by markSolved, and nothing requires a cell to be
  // filled in first, so its whole history can hold no board event at all.
  it('shows chat sent after the solve once when the snapshot already holds it', async () => {
    const said = (text: string, timestamp: number) => ({
      type: 'chat',
      timestamp,
      params: {text, senderId: 'u1', sender: 'Ann'},
    });
    mockGetPuzzle.mockResolvedValue(plainPuzzle);
    mockGetSnapshot.mockResolvedValue({
      pid: 'p1',
      replayRetained: true,
      snapshot: {chat: {messages: [{text: 'gg', senderId: 'u1', sender: 'Ann', timestamp: 5}]}},
    });
    pool.query.mockResolvedValueOnce({
      rows: [
        {event_payload: createEvent(null)},
        {event_payload: said('gg', 5)},
        {event_payload: said('gg', 6)},
      ],
    });

    const events = await getGameEvents('g1');
    expect(events.map((e: any) => [e.type, e.timestamp])).toEqual([
      ['create', 1700000000000],
      ['chat', 6],
    ]);
    expect(events[0].params.game.chat.messages).toHaveLength(1);
  });

  it('starts a contest game solved by markSolved alone from the fresh board', async () => {
    mockGetSnapshot.mockResolvedValue({...snapshot, replayRetained: true});
    mockGetPuzzle.mockResolvedValue({...plainPuzzle, contest: true});
    const chat = {type: 'chat', timestamp: 2, params: {text: 'done'}};
    const mark = {type: 'markSolved', timestamp: 3, params: {}};
    pool.query.mockResolvedValueOnce({
      rows: [createEvent(null), chat, mark].map((e) => ({event_payload: e})),
    });

    const [create, ...rest] = await getGameEvents('g1');

    expect(create.params.game.solved).toBe(false);
    expect(create.params.game.contestSolved).toBeUndefined();
    expect(create.params.game.chat).toEqual({messages: []});
    expect(create.params.game.grid).toEqual(legacyBody(plainPuzzle).grid);
    expect(rest).toEqual([chat, mark]);
  });

  // After the archive a solved contest game can be unmarked and edited again.
  // Those edits belong on top of the solved grid, not on an empty one.
  it('keeps the snapshot when an archived contest game was unmarked and edited', async () => {
    mockGetSnapshot.mockResolvedValue({...snapshot, replayRetained: true});
    mockGetPuzzle.mockResolvedValue({...plainPuzzle, contest: true});
    const later = [
      {type: 'unmarkSolved', timestamp: 2, params: {}},
      {type: 'updateCell', timestamp: 3, params: {cell: {r: 0, c: 0}, value: 'Z'}},
      {type: 'markSolved', timestamp: 4, params: {}},
    ];
    pool.query.mockResolvedValueOnce({
      rows: [createEvent(null), ...later].map((e) => ({event_payload: e})),
    });

    const [create, ...rest] = await getGameEvents('g1');

    expect(create.params.game.solved).toBe(true);
    expect(create.params.game.contestSolved).toBe(true);
    expect(create.params.game.grid).toBe(snapshot.snapshot.grid);
    expect(rest).toEqual(later);
  });

  // "Play Again > Reset this game" on a solved board sends a forced reset. It
  // clears the grid, but the players and chat exist only in the snapshot.
  it('keeps the snapshot when an archived game was reset to play again', async () => {
    const chat = {messages: [{text: 'gg', senderId: 'u', sender: 'A', timestamp: 1}]};
    const solved = {...snapshot.snapshot, chat};
    mockGetSnapshot.mockResolvedValue({...snapshot, snapshot: solved, replayRetained: true});
    mockGetPuzzle.mockResolvedValue(plainPuzzle);
    const later = [
      {type: 'reset', timestamp: 2, params: {scope: [{r: 0, c: 0}], force: true}},
      {type: 'updateCell', timestamp: 3, params: {cell: {r: 0, c: 0}, value: 'A'}},
    ];
    pool.query.mockResolvedValueOnce({
      rows: [createEvent(null), ...later].map((e) => ({event_payload: e})),
    });

    const [create, ...rest] = await getGameEvents('g1');

    expect(create.params.game.grid).toBe(solved.grid);
    expect(create.params.game.chat).toBe(chat);
    expect(create.params.game.users).toBe(solved.users);
    expect(rest).toEqual(later);
  });

  // An unforced reset is an ordinary move on an unsolved board.
  it('starts from the fresh board when the retained history opens with a plain reset', async () => {
    mockGetSnapshot.mockResolvedValue({...snapshot, replayRetained: true});
    mockGetPuzzle.mockResolvedValue(plainPuzzle);
    const later = [
      {type: 'reset', timestamp: 2, params: {scope: [{r: 0, c: 0}], force: false}},
      {type: 'updateCell', timestamp: 3, params: {cell: {r: 0, c: 0}, value: 'A'}},
    ];
    pool.query.mockResolvedValueOnce({
      rows: [createEvent(null), ...later].map((e) => ({event_payload: e})),
    });

    const [create] = await getGameEvents('g1');

    expect(create.params.game.solved).toBe(false);
    expect(create.params.game.grid).toEqual(legacyBody(plainPuzzle).grid);
  });

  it('starts an unsolved game from the fresh board even with no moves yet', async () => {
    mockGetSnapshot.mockResolvedValue(null);
    mockGetPuzzle.mockResolvedValue(plainPuzzle);
    const join = {type: 'updateDisplayName', timestamp: 3, params: {id: 'u', displayName: 'A'}};
    pool.query.mockResolvedValueOnce({rows: [{event_payload: createEvent(null)}, {event_payload: join}]});

    const [create] = await getGameEvents('g1');

    expect(create.params.game).toEqual(legacyBody(plainPuzzle));
  });

  it('starts a retained replay from the fresh board, so its moves can be replayed', async () => {
    mockGetSnapshot.mockResolvedValue({...snapshot, replayRetained: true});
    mockGetPuzzle.mockResolvedValue(plainPuzzle);
    const move = {type: 'updateCell', timestamp: 2, params: {cell: {r: 0, c: 0}, value: 'A'}};
    pool.query.mockResolvedValueOnce({rows: [{event_payload: createEvent(null)}, {event_payload: move}]});

    const [create, ...rest] = await getGameEvents('g1');

    expect(create.params.game).toEqual(legacyBody(plainPuzzle));
    expect(create.params.game.users).toBeUndefined();
    expect(create.params.creator).toEqual({userId: 'owner'});
    expect(rest).toEqual([move]);
  });
});

// One gid, two create events: the game was created on top of an older one.
// The client takes every create event it is sent as the board (the last one
// wins), so none may arrive without one.
describe('getGameEvents: a gid with more than one create event', () => {
  const otherPuzzle = {
    ...plainPuzzle,
    info: {title: 'Older'},
    grid: [
      ['W', 'X'],
      ['Y', 'Z'],
    ],
  };
  const slim = (pid: string, timestamp: number, creator?: any) => ({
    user: '',
    timestamp,
    type: 'create',
    params: {pid, version: 1, ...(creator ? {creator} : {})},
  });
  const puzzles: Record<string, any> = {p1: plainPuzzle, old: otherPuzzle};

  beforeEach(() => {
    mockGetSnapshot.mockResolvedValue(null);
    mockGetPuzzle.mockImplementation(async (pid: string) => puzzles[pid] ?? null);
  });

  function stored(events: any[]) {
    pool.query.mockResolvedValueOnce({rows: events.map((e) => ({event_payload: e}))});
  }

  it('rebuilds a slim create event that follows an older full one', async () => {
    const older = {
      user: '',
      timestamp: 1,
      type: 'create',
      params: {pid: 'old', version: 1, game: legacyBody(otherPuzzle)},
    };
    const move = {type: 'updateCell', timestamp: 2, params: {cell: {r: 0, c: 0}, value: 'W'}};
    stored([older, move, slim('p1', 3, {dfacId: 'me'})]);

    const events = await getGameEvents('g1');

    expect(events).toHaveLength(3);
    expect(events[0]).toBe(older);
    expect(events[1]).toBe(move);
    expect(events[2].type).toBe('create');
    expect(events[2].params.game).toEqual(legacyBody(plainPuzzle));
    expect(events[2].params.pid).toBe('p1');
    expect(events[2].params.creator).toEqual({dfacId: 'me'});
    expect(events[2].timestamp).toBe(3);
  });

  it('rebuilds each of two slim create events from its own puzzle', async () => {
    stored([slim('old', 1), slim('p1', 2)]);

    const events = await getGameEvents('g1');

    expect(events.map((e: any) => e.params.pid)).toEqual(['old', 'p1']);
    expect(events[0].params.game).toEqual(legacyBody(otherPuzzle));
    expect(events[1].params.game).toEqual(legacyBody(plainPuzzle));
  });

  it('starts a later create event fresh even when the gid has a snapshot', async () => {
    // The snapshot is the older game's final state. A game created after it
    // was never solved, and the client would replay nothing onto a solved board.
    mockGetSnapshot.mockResolvedValue({
      pid: 'old',
      replayRetained: true,
      snapshot: {grid: [[{value: 'W'}]], users: {}, clock: {totalTime: 9}, chat: {messages: []}},
    });
    stored([slim('old', 1), slim('p1', 2)]);

    const events = await getGameEvents('g1');

    expect(events[0].params.game.solved).toBe(true);
    expect(events[1].params.game.solved).toBe(false);
    expect(events[1].params.game).toEqual(legacyBody(plainPuzzle));
  });

  it('leaves out a later slim create event whose puzzle is gone', async () => {
    const move = {type: 'updateCell', timestamp: 2, params: {cell: {r: 0, c: 0}, value: 'A'}};
    stored([slim('p1', 1), move, slim('deleted', 3)]);

    const events = await getGameEvents('g1');

    expect(events).toHaveLength(2);
    expect(events[0].params.game).toEqual(legacyBody(plainPuzzle));
    expect(events[1]).toBe(move);
  });

  it('leaves later full create events as they are stored', async () => {
    const first = createEvent(legacyBody(plainPuzzle));
    const second = {...createEvent(legacyBody(otherPuzzle)), timestamp: 1700000000001};
    stored([first, second]);

    const events = await getGameEvents('g1');

    expect(events).toEqual([first, second]);
    expect(mockGetPuzzle).not.toHaveBeenCalled();
  });
});

describe('getGameInfo', () => {
  it('reads info from a full create event', async () => {
    pool.query.mockResolvedValueOnce({
      rowCount: 1,
      rows: [{event_payload: createEvent({info: {title: 'T'}})}],
    });

    expect(await getGameInfo('g1')).toEqual({title: 'T'});
  });

  it('reads info from the puzzle for an unsolved game with a slim create event', async () => {
    pool.query.mockResolvedValueOnce({rowCount: 1, rows: [{event_payload: createEvent(null)}]});
    mockGetPuzzle.mockResolvedValue(plainPuzzle);

    expect(await getGameInfo('g1')).toEqual({title: 'Pictures'});
    expect(mockGetPuzzle).toHaveBeenCalledWith('p1');
    expect(mockGetSnapshot).not.toHaveBeenCalled();
  });

  it('falls back to the puzzle for a slim create event', async () => {
    pool.query.mockResolvedValueOnce({rowCount: 1, rows: [{event_payload: createEvent(null)}]});
    mockGetSnapshot.mockResolvedValue({gid: 'g1', pid: 'p1', snapshot: {}, replayRetained: false});
    mockGetPuzzle.mockResolvedValue(plainPuzzle);

    expect(await getGameInfo('g1')).toEqual({title: 'Pictures'});
  });
});
