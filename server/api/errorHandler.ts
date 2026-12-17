import express from 'express';
import {DB_UNAVAILABLE_RETRY_AFTER_SECONDS, isDbUnavailable} from '../dbErrors';

// Last middleware in the chain. A database outage is answered with 503 and
// Retry-After rather than 500: the request was fine, the server just cannot
// reach its database for the moment.
export function apiErrorHandler(
  err: any,
  req: express.Request,
  res: express.Response,
  _next: express.NextFunction
) {
  if (isDbUnavailable(err)) {
    console.error(`[API Error] ${req.method} ${req.path}: database unavailable:`, err?.message || err);
    res.set('Retry-After', String(DB_UNAVAILABLE_RETRY_AFTER_SECONDS));
    res.status(503).json({error: 'Service temporarily unavailable'});
    return;
  }
  const status = err.statusCode || 500;
  console.error(`[API Error] ${req.method} ${req.path}:`, err.message || err);
  res.status(status).json({error: err.message || 'Internal server error'});
}
