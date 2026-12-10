import express from 'express';
import request from 'supertest';

/**
 * POST /api/game — game creation.
 *
 * The router is mounted for real against a mocked model layer. What is under
 * test is how the route answers each way addInitialGameEvent can refuse.
 */

jest.mock('../../model/pool', () => require('../../__mocks__/pool'));

const mockAddInitialGameEvent = jest.fn();
const mockInvalidateByDfacId = jest.fn();
const mockCaptureException = jest.fn();

jest.mock('../../model/game', () => ({
  addInitialGameEvent: (...a: unknown[]) => mockAddInitialGameEvent(...a),
  getGamePid: jest.fn(),
}));
jest.mock('../../model/puzzle', () => ({getPuzzle: jest.fn(), hashSolutionGrid: jest.fn()}));
jest.mock('../../model/puzzle_solve', () => ({
  getPuzzleSolves: jest.fn(),
  invalidateInProgressCacheForUser: jest.fn(),
}));
jest.mock('../../model/game_dismissal', () => ({
  dismissGameForUser: jest.fn(),
  undismissGameForUser: jest.fn(),
}));
jest.mock('../../model/user_games', () => ({
  invalidateUserGamesCacheForUser: (...a: unknown[]) => mockInvalidateByDfacId(...a),
  invalidateUserGamesCacheForUserId: jest.fn(),
  invalidateAuthPuzzleStatusCache: jest.fn(),
}));
jest.mock('../../model/user', () => ({getDfacIdsForUser: jest.fn(), getUserIdByDfacId: jest.fn()}));
jest.mock('../../model/game_moderation', () => ({RESTRICTABLE_ACTIONS: []}));
jest.mock('../../socket_instance', () => ({getSocketIo: () => null}));
jest.mock('@sentry/node', () => ({captureException: (...a: unknown[]) => mockCaptureException(...a)}));

function buildApp() {
  const router = require('../../api/game').default;
  const app = express();
  app.use(express.json());
  app.use('/game', router);
  // Stands in for server.ts's error middleware, so next(e) has somewhere to go.
  app.use((_err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({error: 'internal'});
  });
  return app;
}

const BODY = {gid: '100002001-frep', pid: 'p1', dfac_id: 'guest-1'};

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('POST /game', () => {
  it('creates the game for the caller and answers with its gid', async () => {
    mockAddInitialGameEvent.mockResolvedValue(BODY.gid);

    const res = await request(buildApp()).post('/game').send(BODY);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({gid: BODY.gid});
    expect(mockAddInitialGameEvent).toHaveBeenCalledWith(BODY.gid, 'p1', {userId: null, dfacId: 'guest-1'});
    expect(mockInvalidateByDfacId).toHaveBeenCalledWith('guest-1');
  });

  it('answers 404 when the puzzle does not exist', async () => {
    mockAddInitialGameEvent.mockRejectedValue(new Error('Puzzle not found: p1'));

    const res = await request(buildApp()).post('/game').send(BODY);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({error: 'Puzzle not found: p1'});
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  // The gid comes from the caller. One that is already a game must not get a
  // second create event: that is the collision the testing seed used to cause.
  it('answers 409 when the gid already has a game, and reports nothing as created', async () => {
    mockAddInitialGameEvent.mockRejectedValue(new Error(`Game already exists: ${BODY.gid}`));

    const res = await request(buildApp()).post('/game').send(BODY);

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/already in use/);
    expect(res.body.gid).toBeUndefined();
    expect(mockInvalidateByDfacId).not.toHaveBeenCalled();
  });

  it('passes any other failure to the error handler and reports it', async () => {
    const boom = new Error('connection terminated');
    mockAddInitialGameEvent.mockRejectedValue(boom);

    const res = await request(buildApp()).post('/game').send(BODY);

    expect(res.status).toBe(500);
    expect(mockCaptureException).toHaveBeenCalledWith(boom, {extra: {gid: BODY.gid, pid: 'p1'}});
  });
});
