import { test, expect, type APIRequestContext } from '@playwright/test';
import { DEFAULT_ADMIN_STEAM_ID, getAuthHeader, signInViaRequest } from '../helpers/auth';
import { createTeam } from '../helpers/teams';

/**
 * A manual match without saved teams keeps its lineups only in its config, as
 * a list of `{ steamid, name }`. Its players' current match is that match; an
 * admin, who is listed in the same config, is not playing in it.
 *
 * @tag api
 * @tag regression
 */

const stamp = Date.now();
const steamIdFor = (n: number) => `7656119${String((stamp + n * 7919) % 1e10).padStart(10, '0')}`;
const one = { steamid: steamIdFor(1), name: 'Manual One' };
const two = { steamid: steamIdFor(2), name: 'Manual Two' };
const slug = `manual-current-${stamp}`;

async function currentMatch(request: APIRequestContext, steamId: string) {
  const res = await request.get(`/api/players/${steamId}/current-match`);
  expect(res.ok(), await res.text()).toBe(true);
  return res.json();
}

test(
  'a manual match is the current match of the players in its lineups',
  { tag: ['@api', '@regression'] },
  async ({ request }) => {
    expect(await signInViaRequest(request)).toBe(true);
    // The players exist, but not in a team this match knows about.
    const team = await createTeam(request, {
      id: `manual-current-${stamp}`,
      name: `Manual Current ${stamp}`,
      players: [one, two].map((p) => ({ steamId: p.steamid, name: p.name })),
    });
    expect(team).toBeTruthy();
    expect((await currentMatch(request, one.steamid)).hasMatch).toBe(false);

    const created = await request.post('/api/matches', {
      headers: getAuthHeader(),
      data: {
        slug,
        config: {
          vetoDisabled: true,
          maplist: ['de_mirage'],
          num_maps: 1,
          players_per_team: 1,
          expected_players_total: 2,
          expected_players_team1: 1,
          expected_players_team2: 1,
          map_sides: ['team1_ct'],
          team1: { name: 'Manual A', tag: 'MA', players: [one] },
          team2: { name: 'Manual B', tag: 'MB', players: [two] },
        },
      },
    });
    expect(created.status(), await created.text()).toBe(201);

    const first = await currentMatch(request, one.steamid);
    expect(first.hasMatch, JSON.stringify(first)).toBe(true);
    expect(first.match.slug).toBe(slug);
    expect(first.match.isTeam1 ?? first.isTeam1).toBe(true);
    const second = await currentMatch(request, two.steamid);
    expect(second.match?.slug).toBe(slug);
    expect(second.match.isTeam1 ?? second.isTeam1).toBe(false);

    const admin = await request.get(`/api/players/${DEFAULT_ADMIN_STEAM_ID}/current-match`);
    if (admin.ok()) expect((await admin.json()).match?.slug).not.toBe(slug);

    const cancelled = await request.post(`/api/matches/${slug}/force-cancel`, {
      headers: getAuthHeader(),
    });
    expect(cancelled.ok(), await cancelled.text()).toBe(true);
    expect((await currentMatch(request, one.steamid)).hasMatch).toBe(false);
  }
);
