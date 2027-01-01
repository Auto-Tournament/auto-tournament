/** Data API: championships, tournaments and their leaderboards (services/dataApi). */
import { Router } from 'express';
import { answer, requireDataToken } from '../middleware/dataApi';
import { leaderboard, leaderboardsOf } from '../services/dataApi/catalog';
import {
  championshipView,
  eventBracket,
  eventMatches,
  eventResults,
  eventSubscriptions,
  eventTeams,
  listEvents,
  requireEvent,
  tournamentView,
} from '../services/dataApi/competitions';
import { notFound, paged, pageOf, statusesOfType, textParam } from '../services/dataApi/format';

const router = Router();
router.use(requireDataToken);

/**
 * @openapi
 * /api/data/v4/championships:
 *   get:
 *     tags: [Data API]
 *     summary: Championships, newest first
 *     description: >-
 *       Every tournament on the platform is both a championship and a tournament in this API, under the
 *       same id. One still being set up with sign-up closed is left out.
 *     parameters:
 *       - { in: query, name: game, schema: { type: string }, description: "Only this game, for example cs2" }
 *       - { in: query, name: type, schema: { type: string, enum: [all, upcoming, ongoing, past] } }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 */
router.get(
  '/championships',
  answer(async (req, origin) => {
    const events = await listEvents({ game: textParam(req.query.game), type: req.query.type });
    return paged(
      events.map((e) => championshipView(e, origin)),
      pageOf(req.query)
    );
  })
);

/**
 * @openapi
 * /api/data/v4/championships/{championshipId}:
 *   get:
 *     tags: [Data API]
 *     summary: One championship
 *     parameters:
 *       - { in: path, name: championshipId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/championships/:championshipId',
  answer(async (req, origin) =>
    championshipView(await requireEvent(req.params.championshipId), origin)
  )
);

/**
 * @openapi
 * /api/data/v4/championships/{championshipId}/matches:
 *   get:
 *     tags: [Data API]
 *     summary: Matches of a championship, in bracket order
 *     parameters:
 *       - { in: path, name: championshipId, required: true, schema: { type: string } }
 *       - { in: query, name: type, schema: { type: string, enum: [all, upcoming, ongoing, past] } }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/championships/:championshipId/matches',
  answer(async (req, origin) =>
    eventMatches(
      await requireEvent(req.params.championshipId),
      statusesOfType(req.query.type),
      pageOf(req.query),
      origin
    )
  )
);

/**
 * @openapi
 * /api/data/v4/championships/{championshipId}/results:
 *   get:
 *     tags: [Data API]
 *     summary: Who came where
 *     description: >-
 *       The first four places, as far as the format decides them. Empty until it is over.
 *     parameters:
 *       - { in: path, name: championshipId, required: true, schema: { type: string } }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/championships/:championshipId/results',
  answer(async (req) =>
    eventResults(await requireEvent(req.params.championshipId), pageOf(req.query))
  )
);

/**
 * @openapi
 * /api/data/v4/championships/{championshipId}/subscriptions:
 *   get:
 *     tags: [Data API]
 *     summary: Teams in a championship, with their players
 *     parameters:
 *       - { in: path, name: championshipId, required: true, schema: { type: string } }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/championships/:championshipId/subscriptions',
  answer(async (req, origin) =>
    eventSubscriptions(await requireEvent(req.params.championshipId), pageOf(req.query), origin)
  )
);

/**
 * @openapi
 * /api/data/v4/tournaments:
 *   get:
 *     tags: [Data API]
 *     summary: Tournaments, newest first
 *     description: >-
 *       The same competitions as `/championships`, in FACEIT's tournament shape.
 *     parameters:
 *       - { in: query, name: game, schema: { type: string }, description: "Only this game, for example cs2" }
 *       - { in: query, name: type, schema: { type: string, enum: [all, upcoming, ongoing, past] } }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 */
router.get(
  '/tournaments',
  answer(async (req, origin) => {
    const events = await listEvents({ game: textParam(req.query.game), type: req.query.type });
    return paged(
      events.map((e) => tournamentView(e, origin)),
      pageOf(req.query)
    );
  })
);

/**
 * @openapi
 * /api/data/v4/tournaments/{tournamentId}:
 *   get:
 *     tags: [Data API]
 *     summary: One tournament
 *     parameters:
 *       - { in: path, name: tournamentId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/tournaments/:tournamentId',
  answer(async (req, origin) => tournamentView(await requireEvent(req.params.tournamentId), origin))
);

/**
 * @openapi
 * /api/data/v4/tournaments/{tournamentId}/brackets:
 *   get:
 *     tags: [Data API]
 *     summary: The bracket of a tournament
 *     parameters:
 *       - { in: path, name: tournamentId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/tournaments/:tournamentId/brackets',
  answer(async (req, origin) => eventBracket(await requireEvent(req.params.tournamentId), origin))
);

/**
 * @openapi
 * /api/data/v4/tournaments/{tournamentId}/matches:
 *   get:
 *     tags: [Data API]
 *     summary: Matches of a tournament, in bracket order
 *     parameters:
 *       - { in: path, name: tournamentId, required: true, schema: { type: string } }
 *       - { in: query, name: type, schema: { type: string, enum: [all, upcoming, ongoing, past] } }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/tournaments/:tournamentId/matches',
  answer(async (req, origin) =>
    eventMatches(
      await requireEvent(req.params.tournamentId),
      statusesOfType(req.query.type),
      pageOf(req.query),
      origin
    )
  )
);

/**
 * @openapi
 * /api/data/v4/tournaments/{tournamentId}/teams:
 *   get:
 *     tags: [Data API]
 *     summary: Teams of a tournament, by how far they are
 *     parameters:
 *       - { in: path, name: tournamentId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/tournaments/:tournamentId/teams',
  answer(async (req, origin) => eventTeams(await requireEvent(req.params.tournamentId), origin))
);

/**
 * @openapi
 * /api/data/v4/leaderboards/championships/{championshipId}:
 *   get:
 *     tags: [Data API]
 *     summary: Leaderboards of a championship
 *     description: >-
 *       There is one: its players by matches won.
 *     parameters:
 *       - { in: path, name: championshipId, required: true, schema: { type: string } }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/leaderboards/championships/:championshipId',
  answer(async (req) =>
    leaderboardsOf(await requireEvent(req.params.championshipId), pageOf(req.query))
  )
);

/**
 * @openapi
 * /api/data/v4/leaderboards/championships/{championshipId}/groups/{group}:
 *   get:
 *     tags: [Data API]
 *     summary: The leaderboard of a championship
 *     description: >-
 *       `group` is always 1.
 *     parameters:
 *       - { in: path, name: championshipId, required: true, schema: { type: string } }
 *       - { in: path, name: group, required: true, schema: { type: string } }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/leaderboards/championships/:championshipId/groups/:group',
  answer(async (req, origin) => {
    if (req.params.group !== '1') throw notFound('The group');
    return leaderboard(await requireEvent(req.params.championshipId), pageOf(req.query), origin);
  })
);

/**
 * @openapi
 * /api/data/v4/leaderboards/{leaderboardId}:
 *   get:
 *     tags: [Data API]
 *     summary: One leaderboard
 *     parameters:
 *       - { in: path, name: leaderboardId, required: true, schema: { type: string } }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/leaderboards/:leaderboardId',
  answer(async (req, origin) => {
    const id = req.params.leaderboardId.replace(/^championship-/, '');
    return leaderboard(await requireEvent(id), pageOf(req.query), origin);
  })
);

export default router;
