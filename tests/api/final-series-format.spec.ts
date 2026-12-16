import { test, expect, type APIRequestContext } from '@playwright/test';
import { setupTournament } from '../helpers/tournamentSetup';
import { getAuthHeader, signInViaRequest } from '../helpers/auth';
import { sendReadyUpEvents, seriesEnd } from '../helpers/readyUp';
import { finalSlugOf, seriesFormatFor } from '../../api/src/utils/seriesFormat';

/**
 * The final's own series length (issue #103): Bo3 matches, a Bo5 final.
 *
 * Pure: which match is the final in each bracket shape, and the length each
 * match plays. API: a four-team single elimination with `settings.finalFormat`
 * serves Bo3 configs to the semi-finals and a Bo5 config and veto to the final.
 *
 * @tag api
 * @tag regression
 */

test.describe.serial('final series length', () => {
  test.beforeEach(async ({ request }) => {
    await signInViaRequest(request);
    await request.put('/api/settings', { data: { simulateMatches: false } });
  });

  test('finds the final in every bracket shape', { tag: ['@api'] }, () => {
    // Single elimination: the last round.
    expect(finalSlugOf('single_elimination', ['r1m1', 'r1m2', 'r2m1'])).toBe('r2m1');
    // A later tournament's slugs carry its id.
    expect(finalSlugOf('single_elimination', ['t3-r1m1', 't3-r1m2', 't3-r2m1'])).toBe('t3-r2m1');
    // Double elimination: the grand final, though the generator numbers it round 1.
    expect(
      finalSlugOf('double_elimination', ['r1m1', 'r1m2', 'r2m1', 'lb-r1m1', 'lb-r2m1', 'gf'])
    ).toBe('gf');
    // No grand final: the winners final, not the losers bracket's later rounds.
    expect(
      finalSlugOf('double_elimination', ['r1m1', 'r1m2', 'r2m1', 'lb-r1m1', 'lb-r2m1', 'lb-r3m1'])
    ).toBe('r2m1');
    // A third-place match shares the final's round: the final is match 1.
    expect(finalSlugOf('single_elimination', ['r1m1', 'r1m2', 'r2m2', 'r2m1'])).toBe('r2m1');
    // Groups: the playoffs' final, never a group match.
    expect(finalSlugOf('groups', ['g1-r3m1', 'g2-r3m1', 'po-r1m1', 'po-r1m2', 'po-r2m1'])).toBe(
      'po-r2m1'
    );
    expect(finalSlugOf('groups', ['g1-r1m1', 'po-r1m1', 'po-lb-r1m1', 'po-gf'])).toBe('po-gf');
    // No final at all.
    expect(finalSlugOf('round_robin', ['r1m1', 'r2m1'])).toBeNull();
    expect(finalSlugOf('swiss', ['r1m1', 'r2m1'])).toBeNull();
  });

  test('gives each match its length', { tag: ['@api'] }, () => {
    const se = { type: 'single_elimination', format: 'bo3', settings: { finalFormat: 'bo5' } };
    expect(seriesFormatFor(se, 'r1m1', 'r2m1')).toBe('bo3');
    expect(seriesFormatFor(se, 'r2m1', 'r2m1')).toBe('bo5');
    // Unset: the final plays like the rest.
    expect(seriesFormatFor({ ...se, settings: {} }, 'r2m1', 'r2m1')).toBe('bo3');
    // Groups: Bo1 groups, Bo3 playoffs, and the final its own.
    const groups = {
      type: 'groups',
      format: 'bo1',
      settings: { playoffFormat: 'bo3', finalFormat: 'bo5' },
    };
    expect(seriesFormatFor(groups, 'g1-r1m1', 'po-r2m1')).toBe('bo1');
    expect(seriesFormatFor(groups, 'po-r1m1', 'po-r2m1')).toBe('bo3');
    expect(seriesFormatFor(groups, 'po-r2m1', 'po-r2m1')).toBe('bo5');
    expect(
      seriesFormatFor({ ...groups, settings: { playoffFormat: 'bo3' } }, 'po-r2m1', 'po-r2m1')
    ).toBe('bo3');
  });

  async function servedMaps(request: APIRequestContext, slug: string): Promise<number> {
    const res = await request.get(`/api/matches/${slug}.json`, { headers: getAuthHeader() });
    expect(res.ok(), await res.text()).toBe(true);
    return ((await res.json()) as { num_maps?: number }).num_maps ?? 0;
  }

  /** This test's tournament's bracket (other tests' matches stay in the list). */
  async function bracket(request: APIRequestContext, tournamentId: number) {
    const res = await request.get('/api/matches', { headers: getAuthHeader() });
    expect(res.ok(), await res.text()).toBe(true);
    const body = (await res.json()) as {
      matches?: Array<{
        slug: string;
        round: number;
        status: string;
        tournamentId?: number | null;
        team1?: unknown;
      }>;
    };
    return (body.matches ?? []).filter((m) => m.round > 0 && m.tournamentId === tournamentId);
  }

  test(
    'a Bo3 bracket with a Bo5 final serves Bo5 to the final only',
    { tag: ['@api', '@tournament'] },
    async ({ request }) => {
      const setup = await setupTournament(request, {
        type: 'single_elimination',
        format: 'bo3',
        teamCount: 4,
        serverCount: 1,
        prefix: 'final-bo5',
        settings: { seedingMethod: 'manual', finalFormat: 'bo5' },
      });
      expect(setup, 'tournament setup failed').toBeTruthy();
      const tournamentId = setup!.tournament.id;

      const matches = await bracket(request, tournamentId);
      expect(matches).toHaveLength(3);
      const finalSlug = finalSlugOf(
        'single_elimination',
        matches.map((m) => m.slug)
      );
      expect(finalSlug).toBeTruthy();
      const semis = matches.filter((m) => m.slug !== finalSlug);
      for (const semi of semis) expect(await servedMaps(request, semi.slug)).toBe(3);
      expect(await servedMaps(request, finalSlug!)).toBe(5);

      // Both semi-finals played: the final has its teams, and its veto is a Bo5's.
      for (const semi of semis) {
        await sendReadyUpEvents(request, semi.slug, [
          seriesEnd({ winner: 'team1', team1: 2, team2: 0 }),
        ]);
      }
      await expect
        .poll(
          async () => {
            const final = (await bracket(request, tournamentId)).find((m) => m.slug === finalSlug);
            return Boolean(final?.team1);
          },
          { timeout: 15_000 }
        )
        .toBe(true);
      const veto = await request.get(`/api/veto/${finalSlug}`, { headers: getAuthHeader() });
      expect(veto.ok(), await veto.text()).toBe(true);
      expect(((await veto.json()) as { veto?: { format?: string } }).veto?.format).toBe('bo5');
      expect(await servedMaps(request, finalSlug!)).toBe(5);
    }
  );

  test(
    'rejects a final length that is not a series',
    { tag: ['@api', '@tournament'] },
    async ({ request }) => {
      const res = await request.post('/api/tournament', {
        headers: getAuthHeader(),
        data: {
          name: 'Bad final',
          type: 'single_elimination',
          format: 'bo3',
          maps: ['de_mirage', 'de_inferno', 'de_ancient'],
          teamIds: [],
          // Sign-up open, so no teams are needed: the settings are what's checked.
          settings: { registrationOpen: true, finalFormat: 'bo7' },
        },
      });
      expect(res.status()).toBe(400);
      expect(await res.text()).toContain('finalFormat');
    }
  );
});
