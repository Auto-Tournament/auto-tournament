/** Data API: matches (services/dataApi). */
import { Router } from 'express';
import { answer, requireDataToken } from '../middleware/dataApi';
import { listMatches } from '../services/dataApi/catalog';
import { pageOf, statusesOfType, textParam } from '../services/dataApi/format';
import { requireMatch } from '../services/dataApi/matchFacts';
import { matchView } from '../services/dataApi/matchViews';
import { matchStats } from '../services/dataApi/stats';

const router = Router();
router.use(requireDataToken);

/**
 * @openapi
 * /api/data/v4/matches:
 *   get:
 *     tags: [Data API]
 *     summary: Matches of every kind, newest first
 *     description: >-
 *       Our own addition; FACEIT has no such list. Matches of a tournament that is still being set up
 *       are left out.
 *     parameters:
 *       - { in: query, name: game, schema: { type: string }, description: "Only this game, for example cs2" }
 *       - { in: query, name: type, schema: { type: string, enum: [all, upcoming, ongoing, past] } }
 *       - { in: query, name: player, schema: { type: string }, description: "Only matches this player played" }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 */
router.get(
  '/',
  answer((req, origin) =>
    listMatches(
      {
        game: textParam(req.query.game),
        statuses: statusesOfType(req.query.type),
        player: textParam(req.query.player),
      },
      pageOf(req.query),
      origin
    )
  )
);

/**
 * @openapi
 * /api/data/v4/matches/{matchId}:
 *   get:
 *     tags: [Data API]
 *     summary: One match
 *     description: >-
 *       `match_id` is the match's slug, as in its address on the site. Times are unix seconds. Real-time:
 *       unlike the public match page, nothing is held back for a spectator delay. What FACEIT has no
 *       field for (the live score, every map with its status, bans, rating changes) is in
 *       `auto_tournament`.
 *     parameters:
 *       - { in: path, name: matchId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/:matchId',
  answer(async (req, origin) => matchView(await requireMatch(req.params.matchId), origin))
);

/**
 * @openapi
 * /api/data/v4/matches/{matchId}/stats:
 *   get:
 *     tags: [Data API]
 *     summary: Statistics of a match, per map
 *     description: >-
 *       One round per finished map, with FACEIT's names for the numbers, as strings. A number the game
 *       does not record is left out. 404 until a map is finished.
 *     parameters:
 *       - { in: path, name: matchId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/:matchId/stats',
  answer(async (req) => matchStats(await requireMatch(req.params.matchId)))
);

export default router;
