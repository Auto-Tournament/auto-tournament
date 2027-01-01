/**
 * Data API: rankings, games, matchmaking, the organizer and search (services/dataApi). Mounted
 * last of the Data API's routers, so it also answers the paths none of them has.
 */
import { Router } from 'express';
import { answer, requireDataToken } from '../middleware/dataApi';
import {
  emptyList,
  gameList,
  matchmakingDetail,
  matchmakingList,
  organizerView,
  playerRanking,
  ranking,
  requireGame,
  searchCompetitions,
  searchOrganizers,
  searchPlayers,
  searchTeams,
} from '../services/dataApi/catalog';
import { championshipView, listEvents, tournamentView } from '../services/dataApi/competitions';
import {
  errorBody,
  listOf,
  notFound,
  ORGANIZER_ID,
  paged,
  pageOf,
  requiredText,
  textParam,
} from '../services/dataApi/format';

function requireOrganizer(id: string): void {
  if (id !== ORGANIZER_ID) throw notFound('The organizer');
}

const router = Router();
router.use(requireDataToken);

/**
 * @openapi
 * /api/data/v4/rankings/games/{gameId}/regions/{region}:
 *   get:
 *     tags: [Data API]
 *     summary: Players ranked by their rating in a game
 *     description: >-
 *       There is one board per game, so every region answers the same. Only players with a rated match.
 *     parameters:
 *       - { in: path, name: gameId, required: true, schema: { type: string } }
 *       - { in: path, name: region, required: true, schema: { type: string } }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/rankings/games/:gameId/regions/:region',
  answer((req) => ranking(req.params.gameId, pageOf(req.query)))
);

/**
 * @openapi
 * /api/data/v4/rankings/games/{gameId}/regions/{region}/players/{playerId}:
 *   get:
 *     tags: [Data API]
 *     summary: A player's place in the ranking, with the players around them
 *     parameters:
 *       - { in: path, name: gameId, required: true, schema: { type: string } }
 *       - { in: path, name: region, required: true, schema: { type: string } }
 *       - { in: path, name: playerId, required: true, schema: { type: string } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/rankings/games/:gameId/regions/:region/players/:playerId',
  answer((req) => playerRanking(req.params.gameId, req.params.playerId, pageOf(req.query).limit))
);

/**
 * @openapi
 * /api/data/v4/games:
 *   get:
 *     tags: [Data API]
 *     summary: The games this platform runs
 *     parameters:
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 */
router.get(
  '/games',
  answer(async (req, origin) => paged(await gameList(origin), pageOf(req.query)))
);

/**
 * @openapi
 * /api/data/v4/games/{gameId}:
 *   get:
 *     tags: [Data API]
 *     summary: One game
 *     parameters:
 *       - { in: path, name: gameId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/games/:gameId',
  answer((req, origin) => requireGame(req.params.gameId, origin))
);

/**
 * @openapi
 * /api/data/v4/games/{gameId}/parent:
 *   get:
 *     tags: [Data API]
 *     summary: A game's parent (always 404; no game here has one)
 *     parameters:
 *       - { in: path, name: gameId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/games/:gameId/parent',
  answer(async (req, origin) => {
    await requireGame(req.params.gameId, origin);
    throw notFound('A parent of this game');
  })
);

/**
 * @openapi
 * /api/data/v4/games/{gameId}/matchmakings:
 *   get:
 *     tags: [Data API]
 *     summary: A game's matchmaking modes
 *     parameters:
 *       - { in: path, name: gameId, required: true, schema: { type: string } }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/games/:gameId/matchmakings',
  answer((req) => matchmakingList(req.params.gameId, pageOf(req.query)))
);

/**
 * @openapi
 * /api/data/v4/matchmakings/{matchmakingId}:
 *   get:
 *     tags: [Data API]
 *     summary: One matchmaking mode
 *     parameters:
 *       - { in: path, name: matchmakingId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/matchmakings/:matchmakingId',
  answer((req) => matchmakingDetail(req.params.matchmakingId))
);

/**
 * @openapi
 * /api/data/v4/organizers:
 *   get:
 *     tags: [Data API]
 *     summary: Find the organizer by name
 *     description: >-
 *       There is one organizer, `auto-tournament`: this site.
 *     parameters:
 *       - { in: query, name: name, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The answer }
 */
router.get(
  '/organizers',
  answer(async (req, origin) => {
    const organizer = await organizerView(origin);
    const name = requiredText(req.query.name, 'name');
    if (name.toLowerCase() !== organizer.name.toLowerCase()) throw notFound('The organizer');
    return organizer;
  })
);

/**
 * @openapi
 * /api/data/v4/organizers/{organizerId}:
 *   get:
 *     tags: [Data API]
 *     summary: The organizer
 *     parameters:
 *       - { in: path, name: organizerId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/organizers/:organizerId',
  answer((req, origin) => {
    requireOrganizer(req.params.organizerId);
    return organizerView(origin);
  })
);

/**
 * @openapi
 * /api/data/v4/organizers/{organizerId}/championships:
 *   get:
 *     tags: [Data API]
 *     summary: The organizer's championships
 *     parameters:
 *       - { in: path, name: organizerId, required: true, schema: { type: string } }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/organizers/:organizerId/championships',
  answer(async (req, origin) => {
    requireOrganizer(req.params.organizerId);
    const events = await listEvents();
    return paged(
      events.map((e) => championshipView(e, origin)),
      pageOf(req.query)
    );
  })
);

/**
 * @openapi
 * /api/data/v4/organizers/{organizerId}/games:
 *   get:
 *     tags: [Data API]
 *     summary: The organizer's games
 *     parameters:
 *       - { in: path, name: organizerId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/organizers/:organizerId/games',
  answer(async (req, origin) => {
    requireOrganizer(req.params.organizerId);
    const games = await gameList(origin);
    return listOf(games, { offset: 0, limit: games.length });
  })
);

/**
 * @openapi
 * /api/data/v4/organizers/{organizerId}/hubs:
 *   get:
 *     tags: [Data API]
 *     summary: The organizer's hubs (always empty)
 *     parameters:
 *       - { in: path, name: organizerId, required: true, schema: { type: string } }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/organizers/:organizerId/hubs',
  answer(async (req) => {
    requireOrganizer(req.params.organizerId);
    return emptyList(pageOf(req.query));
  })
);

/**
 * @openapi
 * /api/data/v4/organizers/{organizerId}/tournaments:
 *   get:
 *     tags: [Data API]
 *     summary: The organizer's tournaments
 *     parameters:
 *       - { in: path, name: organizerId, required: true, schema: { type: string } }
 *       - { in: query, name: type, schema: { type: string, enum: [all, upcoming, ongoing, past] } }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/organizers/:organizerId/tournaments',
  answer(async (req, origin) => {
    requireOrganizer(req.params.organizerId);
    const events = await listEvents({ type: req.query.type });
    return paged(
      events.map((e) => tournamentView(e, origin)),
      pageOf(req.query)
    );
  })
);

/**
 * @openapi
 * /api/data/v4/search/championships:
 *   get:
 *     tags: [Data API]
 *     summary: Search championships by name
 *     parameters:
 *       - { in: query, name: name, required: true, schema: { type: string } }
 *       - { in: query, name: game, schema: { type: string }, description: "Only this game, for example cs2" }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 */
router.get(
  '/search/championships',
  answer(async (req) =>
    searchCompetitions(
      requiredText(req.query.name, 'name'),
      { game: textParam(req.query.game), type: req.query.type },
      pageOf(req.query)
    )
  )
);

/**
 * @openapi
 * /api/data/v4/search/tournaments:
 *   get:
 *     tags: [Data API]
 *     summary: Search tournaments by name
 *     parameters:
 *       - { in: query, name: name, required: true, schema: { type: string } }
 *       - { in: query, name: game, schema: { type: string }, description: "Only this game, for example cs2" }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 */
router.get(
  '/search/tournaments',
  answer(async (req) =>
    searchCompetitions(
      requiredText(req.query.name, 'name'),
      { game: textParam(req.query.game), type: req.query.type },
      pageOf(req.query)
    )
  )
);

/**
 * @openapi
 * /api/data/v4/search/players:
 *   get:
 *     tags: [Data API]
 *     summary: Search players by nickname
 *     parameters:
 *       - { in: query, name: nickname, required: true, schema: { type: string } }
 *       - { in: query, name: game, schema: { type: string }, description: "Only this game, for example cs2" }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 */
router.get(
  '/search/players',
  answer(async (req, origin) =>
    searchPlayers(
      requiredText(req.query.nickname, 'nickname'),
      textParam(req.query.game),
      pageOf(req.query),
      origin
    )
  )
);

/**
 * @openapi
 * /api/data/v4/search/teams:
 *   get:
 *     tags: [Data API]
 *     summary: Search teams by name
 *     parameters:
 *       - { in: query, name: nickname, required: true, schema: { type: string } }
 *       - { in: query, name: game, schema: { type: string }, description: "Only this game, for example cs2" }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 */
router.get(
  '/search/teams',
  answer(async (req, origin) =>
    searchTeams(
      requiredText(req.query.nickname, 'nickname'),
      textParam(req.query.game),
      pageOf(req.query),
      origin
    )
  )
);

/**
 * @openapi
 * /api/data/v4/search/organizers:
 *   get:
 *     tags: [Data API]
 *     summary: Search organizers by name
 *     parameters:
 *       - { in: query, name: name, required: true, schema: { type: string } }
 *       - { in: query, name: game, schema: { type: string }, description: "Only this game, for example cs2" }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 */
router.get(
  '/search/organizers',
  answer(async (req) => searchOrganizers(requiredText(req.query.name, 'name'), pageOf(req.query)))
);

/**
 * @openapi
 * /api/data/v4/search/hubs:
 *   get:
 *     tags: [Data API]
 *     summary: Search hubs (always empty)
 *     parameters:
 *       - { in: query, name: name, required: true, schema: { type: string } }
 *       - { in: query, name: game, schema: { type: string }, description: "Only this game, for example cs2" }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 */
router.get(
  '/search/hubs',
  answer(async (req) => emptyList(pageOf(req.query)))
);

/**
 * @openapi
 * /api/data/v4/search/clans:
 *   get:
 *     tags: [Data API]
 *     summary: Search clans (always empty)
 *     parameters:
 *       - { in: query, name: name, required: true, schema: { type: string } }
 *       - { in: query, name: game, schema: { type: string }, description: "Only this game, for example cs2" }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 */
router.get(
  '/search/clans',
  answer(async (req) => emptyList(pageOf(req.query)))
);

// Hubs, leagues and anything else the platform has none of.
router.use((_req, res) => {
  res.status(404).json(errorBody(404, 'There is nothing at this address'));
});

export default router;
