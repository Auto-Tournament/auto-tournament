import { test, expect, type APIRequestContext } from '@playwright/test';
import { getAuthHeader, signInViaRequest } from '../helpers/auth';
import { createTeam } from '../helpers/teams';

/**
 * Only tournament matches move the tournament rating: a match an admin makes by hand between two
 * saved, full teams is finished with its winner, and nobody's rating changes.
 *
 * @tag api
 */

const stamp = Date.now();
const side = (n: number) => ({
  id: `unrated-${n}-${stamp}`,
  name: `Unrated ${n} ${stamp}`,
  steamId: `7656119${String((stamp + n * 7919) % 1e10).padStart(10, '0')}`,
});

async function ratingOf(request: APIRequestContext, steamId: string) {
  const [player, history] = await Promise.all([
    request.get(`/api/players/${steamId}`),
    request.get(`/api/players/${steamId}/rating-history`),
  ]);
  expect(player.ok(), await player.text()).toBe(true);
  expect(history.ok(), await history.text()).toBe(true);
  return {
    elo: (await player.json()).player.currentElo as number,
    rated: ((await history.json()).history as unknown[]).length,
  };
}

test('a match made by hand moves no ratings', { tag: ['@api'] }, async ({ request }) => {
  expect(await signInViaRequest(request)).toBe(true);
  const sides = [side(1), side(2)];
  for (const s of sides)
    expect(
      await createTeam(request, {
        id: s.id,
        name: s.name,
        players: [{ steamId: s.steamId, name: s.name }],
      })
    ).toBeTruthy();
  const before = await Promise.all(sides.map((s) => ratingOf(request, s.steamId)));

  const slug = `unrated-${stamp}`;
  const team = (s: (typeof sides)[number]) => ({
    id: s.id,
    name: s.name,
    players: [{ steamid: s.steamId, name: s.name }],
  });
  const created = await request.post('/api/matches', {
    headers: getAuthHeader(),
    data: {
      slug,
      config: {
        vetoDisabled: true,
        maplist: ['de_mirage'],
        num_maps: 1,
        players_per_team: 1,
        map_sides: ['team1_ct'],
        team1: team(sides[0]),
        team2: team(sides[1]),
      },
    },
  });
  expect(created.status(), await created.text()).toBe(201);

  const ended = await request.post('/api/test/series-result', {
    headers: getAuthHeader(),
    data: { slug, result: { winner: 'team1', team1Score: 1, team2Score: 0, games: [] } },
  });
  expect(ended.ok(), await ended.text()).toBe(true);
  const match = (await (await request.get(`/api/matches/${slug}`)).json()).match;
  expect(match).toMatchObject({ status: 'completed', winnerSide: 'team1' });

  expect(await Promise.all(sides.map((s) => ratingOf(request, s.steamId)))).toEqual(before);
});
