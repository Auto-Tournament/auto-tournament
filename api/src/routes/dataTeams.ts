/** Data API: teams (services/dataApi). */
import { Router } from 'express';
import { answer, requireDataToken } from '../middleware/dataApi';
import { eventsOfTeam, tournamentView } from '../services/dataApi/competitions';
import { paged, pageOf } from '../services/dataApi/format';
import { teamLifetime } from '../services/dataApi/stats';
import { requireTeam } from '../services/dataApi/teams';

const router = Router();
router.use(requireDataToken);

/**
 * @openapi
 * /api/data/v4/teams/{teamId}:
 *   get:
 *     tags: [Data API]
 *     summary: One team
 *     parameters:
 *       - { in: path, name: teamId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/:teamId',
  answer((req, origin) => requireTeam(req.params.teamId, origin))
);

/**
 * @openapi
 * /api/data/v4/teams/{teamId}/stats/{gameId}:
 *   get:
 *     tags: [Data API]
 *     summary: A team's record in a game, and per map
 *     parameters:
 *       - { in: path, name: teamId, required: true, schema: { type: string } }
 *       - { in: path, name: gameId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/:teamId/stats/:gameId',
  answer(async (req, origin) => {
    const team = await requireTeam(req.params.teamId, origin);
    return teamLifetime(team.team_id, req.params.gameId);
  })
);

/**
 * @openapi
 * /api/data/v4/teams/{teamId}/tournaments:
 *   get:
 *     tags: [Data API]
 *     summary: A team's tournaments, newest first
 *     parameters:
 *       - { in: path, name: teamId, required: true, schema: { type: string } }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/:teamId/tournaments',
  answer(async (req, origin) => {
    const team = await requireTeam(req.params.teamId, origin);
    const events = await eventsOfTeam(team.team_id);
    return paged(
      events.map((e) => tournamentView(e, origin)),
      pageOf(req.query)
    );
  })
);

export default router;
