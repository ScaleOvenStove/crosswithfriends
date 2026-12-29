import express from 'express';
import Joi from 'joi';
import {ipKeyGenerator, rateLimit} from 'express-rate-limit';
import {requireAuth} from '../auth/middleware';
import {PUZZLE_SORT_BY_VALUES} from '../../src/shared/types';
import {
  MAX_SAVED_SEARCHES,
  createSavedSearch,
  deleteSavedSearch,
  listSavedSearches,
  renameSavedSearch,
  type SaveResult,
} from '../model/saved_searches';

const router = express.Router();

const toggles = (keys: string[]) =>
  Joi.object(Object.fromEntries(keys.map((k) => [k, Joi.boolean().required()]))).required();

const filterSchema = Joi.object({
  search: Joi.string().allow('').max(200).required(),
  sortBy: Joi.string()
    .valid(...PUZZLE_SORT_BY_VALUES)
    .required(),
  minRating: Joi.number().integer().min(0).max(5).required(),
  statusFilter: toggles(['Complete', 'In progress', 'New']),
  sizeFilter: toggles(['Mini', 'Midi', 'Standard', 'Large']),
  typeFilter: toggles(['Standard', 'Cryptic', 'Contest']),
  dayOfWeekFilter: toggles(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun', 'Unknown']),
}).required();

const nameSchema = Joi.string().trim().min(1).max(40).required();
const createSchema = Joi.object({name: nameSchema, filter: filterSchema});
const renameSchema = Joi.object({name: nameSchema});
const idSchema = Joi.string().pattern(/^\d{1,18}$/);

const userOrIpKey = (req: express.Request) => req.authUser?.userId || ipKeyGenerator(req.ip || 'unknown');

// Writes only: the list is read on every visit to the home page.
const writeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  keyGenerator: userOrIpKey,
  message: {error: 'Too many requests, please try again later'},
});

function sendRefusal(res: express.Response, result: Extract<SaveResult, {ok: false}>) {
  if (result.reason === 'limit') {
    res.status(409).json({error: 'limit', max: MAX_SAVED_SEARCHES});
  } else {
    res.status(409).json({error: 'duplicate'});
  }
}

/**
 * @openapi
 * /saved-searches:
 *   get:
 *     tags: [Puzzles]
 *     summary: List the signed-in user's saved puzzle searches, oldest first
 *     security: [{bearerAuth: []}]
 *     responses:
 *       200: {description: The saved searches}
 *       401: {description: Authentication required}
 */
router.get('/', requireAuth, async (req, res, next) => {
  try {
    res.json({savedSearches: await listSavedSearches(req.authUser!.userId)});
  } catch (err) {
    next(err);
  }
});

/**
 * @openapi
 * /saved-searches:
 *   post:
 *     tags: [Puzzles]
 *     summary: Save the current puzzle-list search under a name
 *     security: [{bearerAuth: []}]
 *     responses:
 *       201: {description: Saved}
 *       400: {description: Invalid name or filter}
 *       401: {description: Authentication required}
 *       409: {description: "Name already used (error: duplicate) or limit reached (error: limit)"}
 */
router.post('/', writeLimiter, requireAuth, async (req, res, next) => {
  try {
    const {error, value} = createSchema.validate(req.body);
    if (error) {
      res.status(400).json({error: error.details[0].message});
      return;
    }
    const result = await createSavedSearch(req.authUser!.userId, value.name, value.filter);
    if (!result.ok) {
      sendRefusal(res, result);
      return;
    }
    res.status(201).json(result.savedSearch);
  } catch (err) {
    next(err);
  }
});

/**
 * @openapi
 * /saved-searches/{id}:
 *   patch:
 *     tags: [Puzzles]
 *     summary: Rename a saved search
 *     security: [{bearerAuth: []}]
 *     responses:
 *       200: {description: Renamed}
 *       400: {description: Invalid name}
 *       401: {description: Authentication required}
 *       404: {description: No such saved search for this user}
 *       409: {description: Name already used}
 */
router.patch<{id: string}>('/:id', writeLimiter, requireAuth, async (req, res, next) => {
  try {
    const {error, value} = renameSchema.validate(req.body);
    if (error || idSchema.validate(req.params.id).error) {
      res.status(400).json({error: error ? error.details[0].message : 'invalid id'});
      return;
    }
    const result = await renameSavedSearch(req.authUser!.userId, req.params.id, value.name);
    if (!result) {
      res.status(404).json({error: 'not_found'});
      return;
    }
    if (!result.ok) {
      sendRefusal(res, result);
      return;
    }
    res.json(result.savedSearch);
  } catch (err) {
    next(err);
  }
});

/**
 * @openapi
 * /saved-searches/{id}:
 *   delete:
 *     tags: [Puzzles]
 *     summary: Delete a saved search
 *     security: [{bearerAuth: []}]
 *     responses:
 *       204: {description: Deleted}
 *       401: {description: Authentication required}
 *       404: {description: No such saved search for this user}
 */
router.delete<{id: string}>('/:id', writeLimiter, requireAuth, async (req, res, next) => {
  try {
    if (idSchema.validate(req.params.id).error) {
      res.status(400).json({error: 'invalid id'});
      return;
    }
    const deleted = await deleteSavedSearch(req.authUser!.userId, req.params.id);
    if (!deleted) {
      res.status(404).json({error: 'not_found'});
      return;
    }
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

export default router;
