import express from 'express';
import request from 'supertest';
import {apiErrorHandler} from '../../api/errorHandler';

function appThatThrows(err: unknown) {
  const app = express();
  app.get('/boom', (_req, _res, next) => next(err));
  app.use(apiErrorHandler);
  return app;
}

describe('apiErrorHandler', () => {
  let errorSpy: jest.SpyInstance;
  beforeEach(() => {
    errorSpy = jest.spyOn(console, 'error').mockImplementation();
  });
  afterEach(() => errorSpy.mockRestore());

  it('answers a database outage with 503 and Retry-After', async () => {
    const err = Object.assign(new Error('the database system is shutting down'), {code: '57P01'});
    const res = await request(appThatThrows(err)).get('/boom');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body).toEqual({error: 'Service temporarily unavailable'});
  });

  it('keeps 500 for other errors', async () => {
    const res = await request(appThatThrows(new Error('bug'))).get('/boom');
    expect(res.status).toBe(500);
    expect(res.headers['retry-after']).toBeUndefined();
    expect(res.body).toEqual({error: 'bug'});
  });

  it('honors an explicit statusCode', async () => {
    const res = await request(appThatThrows(Object.assign(new Error('nope'), {statusCode: 404}))).get(
      '/boom'
    );
    expect(res.status).toBe(404);
    expect(res.body).toEqual({error: 'nope'});
  });
});
