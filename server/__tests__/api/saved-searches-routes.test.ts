/**
 * /saved-searches, mounted for real against a mocked model layer, behind the
 * app-level optionalAuth that server.ts runs before the router (the write
 * limiter keys on req.authUser, which only that sets).
 */
import express from 'express';
import request from 'supertest';

const mockList = jest.fn();
const mockCreate = jest.fn();
const mockRename = jest.fn();
const mockDelete = jest.fn();
jest.mock('../../model/saved_searches', () => ({
  MAX_SAVED_SEARCHES: 20,
  listSavedSearches: (...a: unknown[]) => mockList(...a),
  createSavedSearch: (...a: unknown[]) => mockCreate(...a),
  renameSavedSearch: (...a: unknown[]) => mockRename(...a),
  deleteSavedSearch: (...a: unknown[]) => mockDelete(...a),
}));

import router from '../../api/saved_searches';
import {optionalAuth} from '../../auth/middleware';
import {signAccessToken} from '../../auth/jwt';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(optionalAuth);
  app.use('/saved-searches', router);
  return app;
}

const token = signAccessToken({userId: 'u1', email: 'u1@example.com', displayName: 'U'});
const auth = {Authorization: `Bearer ${token}`};

const allOn = (keys: string[]) => Object.fromEntries(keys.map((k) => [k, true]));
const filter = {
  search: 'NY Times',
  sortBy: 'default',
  minRating: 0,
  statusFilter: allOn(['Complete', 'In progress', 'New']),
  sizeFilter: {Mini: false, Midi: false, Standard: true, Large: true},
  typeFilter: allOn(['Standard', 'Cryptic', 'Contest']),
  dayOfWeekFilter: allOn(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun', 'Unknown']),
};
const saved = {id: '7', name: 'NYT', filter, createdAt: '2026-12-29T00:00:00.000Z'};

beforeEach(() => jest.clearAllMocks());

describe('auth', () => {
  it.each([
    ['get', '/saved-searches'],
    ['post', '/saved-searches'],
    ['patch', '/saved-searches/7'],
    ['delete', '/saved-searches/7'],
  ] as const)('%s %s needs a signed-in user', async (method, path) => {
    const res = await request(buildApp())[method](path).send({});
    expect(res.status).toBe(401);
    expect(mockList).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockRename).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();
  });
});

describe('GET /', () => {
  it("lists the caller's own searches", async () => {
    mockList.mockResolvedValue([saved]);
    const res = await request(buildApp()).get('/saved-searches').set(auth);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({savedSearches: [saved]});
    expect(mockList).toHaveBeenCalledWith('u1');
  });
});

describe('POST /', () => {
  it('saves a trimmed name with the filter', async () => {
    mockCreate.mockResolvedValue({ok: true, savedSearch: saved});
    const res = await request(buildApp()).post('/saved-searches').set(auth).send({name: '  NYT ', filter});
    expect(res.status).toBe(201);
    expect(mockCreate).toHaveBeenCalledWith('u1', 'NYT', filter);
  });

  it.each([
    ['an empty name', {name: '   ', filter}],
    ['a long name', {name: 'x'.repeat(41), filter}],
    ['an unknown sort', {name: 'a', filter: {...filter, sortBy: 'random'}}],
    ['a missing toggle', {name: 'a', filter: {...filter, sizeFilter: {Mini: true}}}],
    ['an extra field', {name: 'a', filter: {...filter, sql: 'drop'}}],
    ['no filter', {name: 'a'}],
  ])('rejects %s', async (_label, body) => {
    const res = await request(buildApp()).post('/saved-searches').set(auth).send(body);
    expect(res.status).toBe(400);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('reports the cap', async () => {
    mockCreate.mockResolvedValue({ok: false, reason: 'limit'});
    const res = await request(buildApp()).post('/saved-searches').set(auth).send({name: 'a', filter});
    expect(res.status).toBe(409);
    expect(res.body).toEqual({error: 'limit', max: 20});
  });

  it('reports a duplicate name', async () => {
    mockCreate.mockResolvedValue({ok: false, reason: 'duplicate'});
    const res = await request(buildApp()).post('/saved-searches').set(auth).send({name: 'a', filter});
    expect(res.status).toBe(409);
    expect(res.body).toEqual({error: 'duplicate'});
  });
});

describe('PATCH /:id', () => {
  it('renames', async () => {
    mockRename.mockResolvedValue({ok: true, savedSearch: {...saved, name: 'Times'}});
    const res = await request(buildApp()).patch('/saved-searches/7').set(auth).send({name: 'Times'});
    expect(res.status).toBe(200);
    expect(mockRename).toHaveBeenCalledWith('u1', '7', 'Times');
  });

  it('answers 404 for a search that is not the caller’s', async () => {
    mockRename.mockResolvedValue(null);
    const res = await request(buildApp()).patch('/saved-searches/7').set(auth).send({name: 'Times'});
    expect(res.status).toBe(404);
  });

  it('rejects a non-numeric id', async () => {
    const res = await request(buildApp()).patch('/saved-searches/abc').set(auth).send({name: 'Times'});
    expect(res.status).toBe(400);
    expect(mockRename).not.toHaveBeenCalled();
  });
});

describe('DELETE /:id', () => {
  it('deletes', async () => {
    mockDelete.mockResolvedValue(true);
    const res = await request(buildApp()).delete('/saved-searches/7').set(auth);
    expect(res.status).toBe(204);
    expect(mockDelete).toHaveBeenCalledWith('u1', '7');
  });

  it('answers 404 when nothing was deleted', async () => {
    mockDelete.mockResolvedValue(false);
    const res = await request(buildApp()).delete('/saved-searches/7').set(auth);
    expect(res.status).toBe(404);
  });
});
