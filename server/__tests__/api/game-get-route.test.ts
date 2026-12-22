import express from 'express';
import request from 'supertest';

/**
 * GET /api/game/:gid — game lookup for solved and unsolved games.
 *
 * The router is mounted for real; the model layer is mocked except
 * hashSolutionGrid, which is pure and is part of the contract under test
 * (clients compare these hashes across pids).
 */

jest.mock('../../model/pool', () => require('../../__mocks__/pool'));

const mockGetPuzzleSolves = jest.fn();
const mockGetGamePid = jest.fn();
const mockGetPuzzle = jest.fn();
const mockComputeGamesProgress = jest.fn();

jest.mock('../../model/game', () => ({
  addInitialGameEvent: jest.fn(),
  getGamePid: (...a: unknown[]) => mockGetGamePid(...a),
}));
jest.mock('../../model/game_progress', () => ({
  computeGamesProgress: (...a: unknown[]) => mockComputeGamesProgress(...a),
}));
jest.mock('../../model/puzzle', () => {
  const actual = jest.requireActual('../../model/puzzle');
  return {
    hashSolutionGrid: actual.hashSolutionGrid,
    getPuzzle: (...a: unknown[]) => mockGetPuzzle(...a),
  };
});
jest.mock('../../model/puzzle_solve', () => ({
  getPuzzleSolves: (...a: unknown[]) => mockGetPuzzleSolves(...a),
  invalidateInProgressCacheForUser: jest.fn(),
}));
jest.mock('../../model/game_dismissal', () => ({
  dismissGameForUser: jest.fn(),
  undismissGameForUser: jest.fn(),
}));
jest.mock('../../model/user_games', () => ({
  invalidateUserGamesCacheForUser: jest.fn(),
  invalidateUserGamesCacheForUserId: jest.fn(),
  invalidateAuthPuzzleStatusCache: jest.fn(),
}));
jest.mock('../../model/user', () => ({getDfacIdsForUser: jest.fn(), getUserIdByDfacId: jest.fn()}));
jest.mock('../../model/game_moderation', () => ({RESTRICTABLE_ACTIONS: []}));
jest.mock('../../socket_instance', () => ({getSocketIo: () => null}));
jest.mock('@sentry/node', () => ({captureException: jest.fn()}));

import {hashSolutionGrid} from '../../model/puzzle';

const GRID = [
  ['C', 'A', 'T'],
  ['.', 'X', '.'],
  ['D', 'O', 'G'],
];
const PUZZLE = {grid: GRID, info: {title: 'Tiny', author: 'Ann'}};

function buildApp() {
  const router = require('../../api/game').default;
  const app = express();
  app.use('/game', router);
  return app;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockGetPuzzleSolves.mockResolvedValue([]);
  mockGetGamePid.mockResolvedValue(null);
  mockGetPuzzle.mockResolvedValue(null);
  mockComputeGamesProgress.mockResolvedValue(new Map());
});

describe('GET /game/:gid', () => {
  it('returns a solved game with its pid, solve time and solution hash', async () => {
    mockGetPuzzleSolves.mockResolvedValue([
      {pid: 'p1', gid: 'g1', title: 'Tiny', size: '3x3', time_taken_to_solve: 42000},
    ]);
    mockGetPuzzle.mockResolvedValue(PUZZLE);

    const res = await request(buildApp()).get('/game/g1');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      gid: 'g1',
      pid: 'p1',
      title: 'Tiny',
      author: 'Ann',
      solved: true,
      duration: 42000,
      percentComplete: 100,
      size: '3x3',
      solutionHash: hashSolutionGrid(GRID),
    });
    // A solved game's pid comes from the solve record; no create-event lookup.
    expect(mockGetGamePid).not.toHaveBeenCalled();
    // Nor is there any need to replay its events.
    expect(mockComputeGamesProgress).not.toHaveBeenCalled();
  });

  it('returns an unsolved game via its create event', async () => {
    mockGetGamePid.mockResolvedValue('p1');
    mockGetPuzzle.mockResolvedValue({
      ...PUZZLE,
      info: {title: 'Tiny', titleOverride: 'Better', author: 'Ann'},
    });

    mockComputeGamesProgress.mockResolvedValue(new Map([['g2', 67]]));

    const res = await request(buildApp()).get('/game/g2');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      gid: 'g2',
      pid: 'p1',
      title: 'Better',
      author: 'Ann',
      solved: false,
      duration: null,
      percentComplete: 67,
      size: '3x3',
      solutionHash: hashSolutionGrid(GRID),
    });
    expect(mockGetGamePid).toHaveBeenCalledWith('g2');
    expect(mockComputeGamesProgress).toHaveBeenCalledWith(['g2']);
  });

  it('404s when the game does not exist', async () => {
    const res = await request(buildApp()).get('/game/nope');
    expect(res.status).toBe(404);
    expect(mockGetPuzzle).not.toHaveBeenCalled();
  });

  it("404s when the game's puzzle is gone", async () => {
    mockGetGamePid.mockResolvedValue('deleted');
    const res = await request(buildApp()).get('/game/g3');
    expect(res.status).toBe(404);
  });

  it('500s when the lookup throws', async () => {
    mockGetPuzzleSolves.mockRejectedValue(new Error('db down'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(buildApp()).get('/game/g4');
    expect(res.status).toBe(500);
  });
});

describe('hashSolutionGrid', () => {
  it('is a hex sha256 that ignores case and black-square spelling', () => {
    const h = hashSolutionGrid(GRID);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(
      hashSolutionGrid([
        ['c', 'a', 't'],
        ['', 'x', '.'],
        ['d', 'o', 'g'],
      ])
    ).toBe(h);
  });

  it('distinguishes different answers and rebus splits', () => {
    expect(hashSolutionGrid([['AB', 'C']])).not.toBe(hashSolutionGrid([['A', 'BC']]));
    expect(hashSolutionGrid([['A', 'B']])).not.toBe(hashSolutionGrid([['A'], ['B']]));
    expect(hashSolutionGrid(GRID)).not.toBe(hashSolutionGrid([['C', 'A', 'T']]));
  });
});
