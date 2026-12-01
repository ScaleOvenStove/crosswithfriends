import {pool, resetPoolMocks} from '../../__mocks__/pool';

jest.mock('../../model/pool', () => require('../../__mocks__/pool'));
jest.mock('../../model/puzzle', () => ({getPuzzle: jest.fn()}));
jest.mock('../../model/game_snapshot', () => ({getGameSnapshot: jest.fn()}));

import {addInitialGameEvent, getGameEvents, getGameInfo} from '../../model/game';
import {getPuzzle} from '../../model/puzzle';
import {getGameSnapshot} from '../../model/game_snapshot';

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

beforeEach(() => {
  resetPoolMocks();
  mockGetPuzzle.mockReset();
  mockGetSnapshot.mockReset();
});

describe('addInitialGameEvent', () => {
  it('marks image cells in the grid but does not embed the images', async () => {
    mockGetPuzzle.mockResolvedValue(imagePuzzle);
    pool.query.mockResolvedValue({rows: []});

    await addInitialGameEvent('g1', 'p1', {userId: 'owner'});

    const stored = pool.query.mock.calls[0][1][4];
    expect(stored.params.game.images).toBeUndefined();
    expect(stored.params.game.grid[1][1].isImage).toBe(true);
    expect(stored.params.creator).toEqual({userId: 'owner'});
  });
});

// iPUZ imagebg can sit on a cell that also holds a letter; makeGrid flags only
// empty-solution cells as isImage, so only an explicit marker finds these.
const letterImagePuzzle = {...plainPuzzle, images: {0: 'data:image/png;base64,BBBB'}};

describe('addInitialGameEvent: images on lettered cells', () => {
  it('marks the event as having images even when no cell is isImage', async () => {
    mockGetPuzzle.mockResolvedValue(letterImagePuzzle);
    pool.query.mockResolvedValue({rows: []});

    await addInitialGameEvent('g1', 'p1', {userId: 'owner'});

    const stored = pool.query.mock.calls[0][1][4];
    expect(stored.params.game.images).toBeUndefined();
    expect(stored.params.game.hasImages).toBe(true);
    expect(stored.params.game.grid.flat().some((cell: any) => cell.isImage)).toBe(false);
  });

  it('does not mark a puzzle without images', async () => {
    mockGetPuzzle.mockResolvedValue(plainPuzzle);
    pool.query.mockResolvedValue({rows: []});

    await addInitialGameEvent('g1', 'p1', {userId: 'owner'});

    expect(pool.query.mock.calls[0][1][4].params.game.hasImages).toBeUndefined();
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

  it('rebuilds a slim create event when replay retention was turned back on', async () => {
    mockGetSnapshot.mockResolvedValue({...snapshot, replayRetained: true});
    mockGetPuzzle.mockResolvedValue(plainPuzzle);
    pool.query.mockResolvedValueOnce({rows: [{event_payload: createEvent(null)}]});

    const [create] = await getGameEvents('g1');

    expect(create.params.game.solution).toEqual(plainPuzzle.grid);
    expect(create.params.creator).toEqual({userId: 'owner'});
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

  it('falls back to the puzzle for a slim create event', async () => {
    pool.query.mockResolvedValueOnce({rowCount: 1, rows: [{event_payload: createEvent(null)}]});
    mockGetSnapshot.mockResolvedValue({gid: 'g1', pid: 'p1', snapshot: {}, replayRetained: false});
    mockGetPuzzle.mockResolvedValue(plainPuzzle);

    expect(await getGameInfo('g1')).toEqual({title: 'Pictures'});
  });
});
