/**
 * /record_solve, mounted for real against a mocked model layer.
 *
 * Focus: who may record a solve. Signed-in callers are checked through the
 * account; a guest only through the dfacId in the body, which every co-player
 * can see, so the guest's secret has to back it (model/guest_keys.ts).
 */
import express from 'express';
import request from 'supertest';

const mockRecordSolve = jest.fn();
jest.mock('../../model/puzzle', () => ({recordSolve: (...a: unknown[]) => mockRecordSolve(...a)}));
const mockSaveGameSnapshot = jest.fn();
jest.mock('../../model/game_snapshot', () => ({
  saveGameSnapshot: (...a: unknown[]) => mockSaveGameSnapshot(...a),
}));
jest.mock('../../model/puzzle_solve', () => ({
  invalidateInProgressCacheForUser: jest.fn(),
  invalidateSolvedPidsCacheForUser: jest.fn(),
}));
jest.mock('../../model/user_games', () => ({
  invalidateUserGamesCacheForUser: jest.fn(),
  invalidateUserGamesCacheForUserId: jest.fn(),
  invalidateAuthPuzzleStatusCache: jest.fn(),
}));
const mockGetDfacIdsForUser = jest.fn();
jest.mock('../../model/user', () => ({getDfacIdsForUser: (...a: unknown[]) => mockGetDfacIdsForUser(...a)}));
const mockGetGamePid = jest.fn();
jest.mock('../../model/game', () => ({getGamePid: (...a: unknown[]) => mockGetGamePid(...a)}));
const mockWasParticipant = jest.fn();
jest.mock('../../model/game_moderation', () => ({
  wasParticipantOfGame: (...a: unknown[]) => mockWasParticipant(...a),
}));
const mockGuestKeyAllows = jest.fn();
jest.mock('../../model/guest_keys', () => ({
  guestKeyAllows: (...a: unknown[]) => mockGuestKeyAllows(...a),
}));
jest.mock('@sentry/node', () => ({captureException: jest.fn()}));

import router from '../../api/record_solve';
import {signAccessToken} from '../../auth/jwt';

const SECRET = 'a'.repeat(64);

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/record_solve', router);
  return app;
}

const guestSolve = (body: Record<string, unknown> = {}) =>
  request(buildApp())
    .post('/record_solve/p1')
    .send({gid: 'g1', time_to_solve: 1000, player_count: 1, dfacId: 'dfac-1', dfacSecret: SECRET, ...body});

beforeEach(() => {
  jest.clearAllMocks();
  mockGetGamePid.mockResolvedValue('p1');
  mockWasParticipant.mockResolvedValue(true);
  mockGetDfacIdsForUser.mockResolvedValue([]);
  mockGuestKeyAllows.mockResolvedValue({allowed: true, result: 'match'});
});

describe('POST /record_solve/:pid as a guest', () => {
  it('records the solve when the guest key allows it and the guest played', async () => {
    const res = await guestSolve();

    expect(res.status).toBe(200);
    expect(mockGuestKeyAllows).toHaveBeenCalledWith('dfac-1', SECRET, 'record_solve');
    expect(mockWasParticipant).toHaveBeenCalledWith('g1', {dfacId: 'dfac-1'});
    expect(mockRecordSolve).toHaveBeenCalledWith('p1', 'g1', 1000, null, 1);
  });

  it('refuses, without recording or saving a snapshot, when the guest key does not allow it', async () => {
    mockGuestKeyAllows.mockResolvedValue({allowed: false, result: 'mismatch'});

    const res = await guestSolve({snapshot: {grid: []}});

    expect(res.status).toBe(403);
    expect(mockRecordSolve).not.toHaveBeenCalled();
    expect(mockSaveGameSnapshot).not.toHaveBeenCalled();
  });

  it('still requires the guest to have played the game', async () => {
    mockWasParticipant.mockResolvedValue(false);

    const res = await guestSolve();

    expect(res.status).toBe(403);
    expect(mockRecordSolve).not.toHaveBeenCalled();
  });

  it('refuses a guest with no dfacId without consulting the key', async () => {
    const res = await guestSolve({dfacId: undefined});

    expect(res.status).toBe(403);
    expect(mockGuestKeyAllows).not.toHaveBeenCalled();
  });
});

describe('POST /record_solve/:pid signed in', () => {
  it('ignores the body dfacId and its secret, checking the account instead', async () => {
    const token = signAccessToken({userId: 'u1', email: 'u1@example.com', displayName: 'U'});

    const res = await guestSolve().set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(mockGuestKeyAllows).not.toHaveBeenCalled();
    expect(mockWasParticipant).toHaveBeenCalledWith('g1', {userId: 'u1'});
    expect(mockRecordSolve).toHaveBeenCalledWith('p1', 'g1', 1000, 'u1', 1);
  });
});
