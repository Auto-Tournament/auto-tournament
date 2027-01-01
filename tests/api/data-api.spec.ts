import { test, expect, type APIRequestContext } from '@playwright/test';
import { ensureSignedIn, signInViaRequest } from '../helpers/auth';
import { setupTournament } from '../helpers/tournamentSetup';
import { createAndStartTournament } from '../helpers/tournaments';
import { findMatchByTeams } from '../helpers/matches';
import type { Team } from '../helpers/teams';
import {
  sendReadyUpEvents,
  goingLive,
  mapResult,
  seriesEnd,
  type ReadyUpPlayer,
} from '../helpers/readyUp';

/**
 * The Data API (/api/data/v4) read with a read-only token: who may call it,
 * one match from live to finished in every place it shows, and every path
 * answering in the API's shape.
 *
 * @tag api
 * @tag stats
 */

const BASE = '/api/data/v4';
const MAPS = [
  'de_mirage',
  'de_inferno',
  'de_ancient',
  'de_anubis',
  'de_dust2',
  'de_vertigo',
  'de_nuke',
];

const firstToken = (list: string) =>
  list
    .split(/[\s,;]+/)[0]
    .split(':')
    .slice(1)
    .join(':');
const READONLY = firstToken(
  process.env.API_TOKENS_READONLY || 'ci-readonly:ci-readonly-token-0123456789abcdef'
);
const INTEGRATOR = firstToken(
  process.env.API_TOKENS_INTEGRATOR || 'ci-ntlan:ci-integrator-token-0123456789abcdef'
);

const call = (request: APIRequestContext, path: string, token = READONLY) =>
  request.get(`${BASE}${path}`, { headers: { Authorization: `Bearer ${token}` } });

async function read(request: APIRequestContext, path: string) {
  const res = await call(request, path);
  expect(res.status(), `${path}: ${await res.text()}`).toBe(200);
  return res.json();
}

function players(team: Team, side: 'team1' | 'team2', kills: number): ReadyUpPlayer[] {
  return team.players.map((p) => ({
    steamId: p.steamId,
    name: p.name,
    team: side,
    kills,
    deaths: 10,
    assists: 3,
    headshots: kills / 2,
    damage: 1800,
    roundsPlayed: 20,
    kastRounds: 14,
  }));
}

test('only a read-only or admin token gets in', { tag: ['@api', '@auth'] }, async ({ request }) => {
  const none = await request.get(`${BASE}/games`);
  expect(none.status()).toBe(401);
  expect((await none.json()).errors[0]).toMatchObject({ http_status: 401 });
  expect((await call(request, '/games', 'not-a-token')).status()).toBeGreaterThanOrEqual(401);
  expect((await call(request, '/games', INTEGRATOR)).status()).toBe(403);
  expect((await call(request, '/games')).status()).toBe(200);
});

test('what is not there, and bad requests', { tag: ['@api'] }, async ({ request }) => {
  for (const path of [
    '/matches/no-such-match',
    '/matches/no-such-match/stats',
    '/players/76561190000000000',
    '/players?nickname=nobody-has-this-name',
    '/teams/no-such-team',
    '/tournaments/999999999',
    '/championships/abc',
    '/organizers/someone-else',
    '/matchmakings/none',
    '/games/no-such-game',
    '/hubs/some-hub',
    '/leagues/some-league',
  ]) {
    const res = await call(request, path);
    expect(res.status(), path).toBe(404);
    expect((await res.json()).errors[0].code, path).toBe('err_not_found');
  }
  for (const path of [
    '/players',
    '/matches?type=later',
    '/tournaments?limit=0',
    '/search/players',
    '/championships?offset=-1',
  ]) {
    expect((await call(request, path)).status(), path).toBe(400);
  }
});

test(
  'a match, live and then finished, everywhere it shows',
  { tag: ['@api', '@stats'] },
  async ({ page, request }) => {
    test.setTimeout(120000);
    await ensureSignedIn(page);
    await signInViaRequest(request);
    const setup = await setupTournament(request, {
      type: 'single_elimination',
      format: 'bo1',
      maps: MAPS,
      teamCount: 2,
      serverCount: 1,
      prefix: 'data-api',
    });
    expect(setup).toBeTruthy();
    if (!setup) return;
    const name = `Data Api Cup ${Date.now()}`;
    const tournament = await createAndStartTournament(request, {
      name,
      type: 'single_elimination',
      format: 'bo1',
      maps: MAPS,
      teamIds: [setup.teams[0].id, setup.teams[1].id],
    });
    expect(tournament).toBeTruthy();
    const found = await findMatchByTeams(request, setup.teams[0].id, setup.teams[1].id);
    const slug = found!.slug;

    // Which of the two is team1 is the bracket's choice.
    const first = (await read(request, `/matches/${slug}`)).teams.faction1.faction_id;
    const [team1, team2] =
      first === setup.teams[0].id
        ? [setup.teams[0], setup.teams[1]]
        : [setup.teams[1], setup.teams[0]];
    const winner = team1.players[0].steamId;

    await sendReadyUpEvents(request, slug, [goingLive(1)]);
    await expect
      .poll(async () => (await read(request, `/matches/${slug}`)).status, { timeout: 20000 })
      .toBe('ONGOING');
    const current = await read(request, `/players/${winner}/matches/current`);
    expect(current).toMatchObject({ match_id: slug, status: 'ONGOING', finished_at: 0 });
    expect(JSON.stringify(current)).not.toMatch(/password|rcon/i);

    await sendReadyUpEvents(request, slug, [
      mapResult({
        mapName: 'de_mirage',
        team1: 13,
        team2: 7,
        series: [1, 0],
        winner: 'team1',
        seriesOver: true,
        players: [...players(team1, 'team1', 20), ...players(team2, 'team2', 10)],
      }),
      seriesEnd({ winner: 'team1', team1: 1, team2: 0 }),
    ]);
    await expect
      .poll(async () => (await read(request, `/matches/${slug}`)).status, { timeout: 20000 })
      .toBe('FINISHED');

    const id = String((await read(request, `/matches/${slug}`)).competition_id);
    const match = await read(request, `/matches/${slug}`);
    expect(match).toMatchObject({
      match_id: slug,
      game: 'cs2',
      best_of: 1,
      competition_name: name,
      competition_type: 'championship',
      results: { winner: 'faction1', score: { faction1: 1, faction2: 0 } },
      detailed_results: [
        { winner: 'faction1', factions: { faction1: { score: 13 }, faction2: { score: 7 } } },
      ],
      teams: { faction1: { faction_id: team1.id, name: team1.name } },
      auto_tournament: { maps: [{ name: 'de_mirage', status: 'finished' }] },
    });
    expect(match.teams.faction1.roster).toHaveLength(team1.players.length);
    expect(match.finished_at).toBeGreaterThan(0);

    const stats = await read(request, `/matches/${slug}/stats`);
    expect(stats.rounds).toHaveLength(1);
    expect(stats.rounds[0].round_stats).toMatchObject({
      Map: 'de_mirage',
      Score: '13 / 7',
      Winner: team1.id,
    });
    const mine = stats.rounds[0].teams[0].players.find(
      (p: { player_id: string }) => p.player_id === winner
    );
    expect(mine.player_stats).toMatchObject({
      Result: '1',
      Kills: '20',
      'K/D Ratio': '2',
      'Headshots %': '50',
      ADR: '90',
    });

    const history = await read(request, `/players/${winner}/history?game=cs2`);
    expect(history.items[0]).toMatchObject({
      match_id: slug,
      status: 'finished',
      results: { winner: 'faction1' },
    });
    expect((await read(request, `/players/${winner}/history?game=cs2&to=1`)).items).toEqual([]);

    const player = await read(request, `/players/${winner}`);
    expect(player).toMatchObject({ player_id: winner, nickname: team1.players[0].name });
    expect(player.games.cs2.skill_level).toBeGreaterThanOrEqual(1);

    const lifetime = await read(request, `/players/${winner}/stats/cs2`);
    expect(lifetime.lifetime).toMatchObject({ Matches: '1', Wins: '1', 'Recent Results': ['1'] });
    expect(lifetime.segments[0]).toMatchObject({ label: 'Mirage', stats: { Wins: '1' } });
    const maps = await read(request, `/players/${winner}/games/cs2/stats`);
    expect(maps.items[0].stats).toMatchObject({ 'Match Id': slug, Map: 'de_mirage', Kills: '20' });

    const rank = await read(request, `/rankings/games/cs2/regions/EU/players/${winner}`);
    expect(rank.items.map((i: { player_id: string }) => i.player_id)).toContain(winner);
    expect(rank.items.find((i: { player_id: string }) => i.player_id === winner).position).toBe(
      rank.position
    );

    const results = await read(request, `/championships/${id}/results`);
    expect(
      results.items.map((i: { placements: Array<{ id: string }> }) => i.placements[0].id)
    ).toEqual([team1.id, team2.id]);
    const bracket = await read(request, `/tournaments/${id}/brackets`);
    expect(bracket.matches.map((m: { match_id: string }) => m.match_id)).toContain(slug);
    const teams = await read(request, `/tournaments/${id}/teams`);
    expect(teams.finished).toHaveLength(2);
    const board = await read(request, `/leaderboards/championships/${id}/groups/1`);
    expect(board.items[0]).toMatchObject({ position: 1, won: 1, lost: 0 });
    const search = await read(request, `/search/championships?name=${encodeURIComponent(name)}`);
    expect(search.items[0]).toMatchObject({ competition_id: id, name });
    const teamStats = await read(request, `/teams/${team2.id}/stats/cs2`);
    expect(teamStats.lifetime).toMatchObject({ Matches: '1', Wins: '0' });

    // The rest: each answers, and a list is a list.
    for (const path of [
      '/matches?type=past',
      `/matches?player=${winner}&game=cs2`,
      `/players?nickname=${encodeURIComponent(team1.players[0].name)}`,
      `/players/${winner}/bans`,
      `/players/${winner}/hubs`,
      `/players/${winner}/teams`,
      `/players/${winner}/tournaments`,
      `/teams/${team1.id}`,
      `/teams/${team1.id}/tournaments`,
      '/championships?game=cs2&type=past',
      `/championships/${id}`,
      `/championships/${id}/matches?type=past`,
      `/championships/${id}/subscriptions`,
      '/tournaments',
      `/tournaments/${id}`,
      `/tournaments/${id}/matches`,
      `/leaderboards/championships/${id}`,
      `/leaderboards/championship-${id}`,
      '/rankings/games/cs2/regions/global',
      '/games',
      '/games/cs2',
      '/games/cs2/matchmakings',
      '/matchmakings/cs2-5v5',
      '/organizers/auto-tournament',
      '/organizers/auto-tournament/championships',
      '/organizers/auto-tournament/games',
      '/organizers/auto-tournament/hubs',
      '/organizers/auto-tournament/tournaments',
      `/search/players?nickname=${encodeURIComponent(team1.players[0].name)}&game=cs2`,
      `/search/teams?nickname=${encodeURIComponent(team1.name)}`,
      `/search/tournaments?name=${encodeURIComponent(name)}`,
      '/search/organizers?name=tournament',
      '/search/hubs?name=x',
      '/search/clans?name=x',
    ]) {
      const body = await read(request, path);
      if ('items' in body) expect(body.end - body.start, path).toBe(body.items.length);
    }
  }
);
