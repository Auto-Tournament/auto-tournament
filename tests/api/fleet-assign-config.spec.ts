import { test, expect } from '@playwright/test';
import {
  AssignConfigError,
  broadcastRules,
  buildAssignConfig,
  diffAssignConfig,
  engineCvars,
  generateMatchPassword,
  mergePatch,
  rulesFromMatchConfig,
  pausesOnDisconnect,
  rostersFull,
  pickTeamCaptain,
  withCaptains,
  withColors,
  withLanguages,
  withRatings,
  withRulebook,
} from '../../api/src/integrations/cs2/fleet/assignConfig';
import { validatePayload } from '../../api/src/integrations/cs2/fleet/protocol/v1';
import type { MatchConfig } from '../../api/src/types/match.types';
import {
  defaultAgentsOn,
  tournamentMatchRules,
} from '../../api/src/integrations/cs2/tournamentSettings';
import { drawnSide } from '../../api/src/integrations/cs2/matchConfig';
import { INSECURE_OBSERVER_CVARS, withBroadcast } from '../../api/src/integrations/cs2/gotv';

/**
 * The fleet driver's `match.assign.config` (fleet/assignConfig.ts): the
 * MatchZy Enhanced match config as Ready Up's typed config (FLEET.md §7.1,
 * match.defs.json). Pure: no API, no database.
 *
 * @tag api
 */

const STEAM = (n: number) => `765611980000${String(n).padStart(5, '0')}`;

function tournamentConfig(over: Partial<MatchConfig> = {}): MatchConfig {
  return {
    matchid: 42,
    num_maps: 3,
    players_per_team: 5,
    min_players_to_ready: 4,
    maplist: ['de_mirage', 'de_inferno', 'de_nuke'],
    map_sides: ['team1_ct', 'team2_ct', 'knife'],
    maxRounds: 24,
    overtimeMode: 'enabled',
    overtimeSegments: 0,
    team1: {
      id: 'team-a',
      name: 'Alpha',
      tag: 'ALPHA',
      players: { [STEAM(1)]: 'alice', [STEAM(2)]: 'bob', BOT: 'not a steam id' },
      coaches: { [STEAM(9)]: 'coach' },
    },
    team2: { id: 'team-b', name: 'Bravo', players: { [STEAM(3)]: 'carol' } },
    spectators: { players: { [STEAM(7)]: 'caster' } },
    admins: [STEAM(8), STEAM(8), 'nope'],
    cvars: {
      mp_maxrounds: 24,
      sv_password: 'leak',
      sv_cheats: 1,
      tv_delay: 90,
      at_autoready_enabled: 0,
      at_both_teams_unpause_required: 1,
      at_max_pauses_per_team: 0,
      at_pause_duration: 0,
      at_side_selection_enabled: 1,
      at_side_selection_time: 60,
      at_gg_enabled: 1,
      at_gg_threshold: 0.8,
      at_gg_min_score_diff: 8,
      at_ffw_enabled: 1,
      at_ffw_time: 240,
      at_demo_recording_enabled: 1,
      get5_check_auths: 'true',
    },
    ...over,
  };
}

test.describe('Fleet match.assign config', () => {
  test('a tournament match maps onto a schema-valid config', () => {
    const config = buildAssignConfig(tournamentConfig(), 'Pw7kQ2mZ9x', {
      allowForceReady: true,
      pauseAfterRestore: true,
    });

    expect(config.num_maps).toBe(3);
    expect(config.maps).toEqual([
      { number: 1, name: 'de_mirage', sides: 'team1_ct' },
      { number: 2, name: 'de_inferno', sides: 'team2_ct' },
      { number: 3, name: 'de_nuke', sides: 'knife' },
    ]);
    expect(config.team1).toEqual({
      id: 'team-a',
      name: 'Alpha',
      tag: 'ALPHA',
      players: [
        { steamid64: STEAM(1), name: 'alice', role: 'player' },
        { steamid64: STEAM(2), name: 'bob', role: 'player' },
        { steamid64: STEAM(9), name: 'coach', role: 'coach' },
      ],
    });
    expect(config.team2.players).toEqual([{ steamid64: STEAM(3), name: 'carol', role: 'player' }]);
    expect(config.spectators).toEqual([STEAM(7)]);
    expect(config.admins).toEqual([STEAM(8)]);
    expect(config.password).toBe('Pw7kQ2mZ9x');
    // Engine cvars only; the at_* ones became rules, sv_password / sv_cheats never go.
    // …plus the pause for a player who drops (a 5v5 with no bot fill).
    expect(config.cvars).toEqual({ mp_maxrounds: 24, tv_delay: 90, sv_matchpause_auto_5v5: 1 });

    const payload = { match_id: 'r1m1', epoch: 1, config_rev: 1, config };
    expect(validatePayload('match.assign', payload)).toEqual({ ok: true, errors: [] });
  });

  test('GOTV: rules.broadcast from the tv_* cvars, which still go for servers without the tv plugin', () => {
    const config = buildAssignConfig(
      tournamentConfig({
        cvars: {
          tv_delay: 0,
          tv_maxclients: 16,
          tv_password: 'abc123',
          tv_secure_bypass: 1,
          sv_deltaticks_enforce: 0,
        },
      }),
      'Pw7kQ2mZ9x'
    );
    expect(config.rules?.broadcast).toEqual({
      delay_seconds: 0,
      max_clients: 16,
      allow_insecure_observers: true,
    });
    expect(config.cvars).toMatchObject({
      tv_delay: 0,
      tv_maxclients: 16,
      tv_password: 'abc123',
      tv_secure_bypass: 1,
      sv_deltaticks_enforce: 0,
    });
    const payload = { match_id: 'r1m1', epoch: 1, config_rev: 1, config };
    expect(validatePayload('match.assign', payload)).toEqual({ ok: true, errors: [] });

    // No GOTV cvars: no broadcast field (an old config behaves as before).
    expect(rulesFromMatchConfig(tournamentConfig({ cvars: {} })).broadcast).toBeUndefined();
    expect(broadcastRules({ tv_delay: 105, tv_maxclients: 8 })).toEqual({
      delay_seconds: 105,
      max_clients: 8,
    });
  });

  test("GOTV cvars: a tournament's own delay and seats over the site's, insecure observers add two cvars", () => {
    const site = {
      enabled: true,
      delay: 105,
      seats: 8,
      access: 'everyone' as const,
      liveStats: 'delayed' as const,
      insecureObservers: false,
    };
    expect(withBroadcast(site, undefined)).toEqual(site);
    expect(withBroadcast(site, { delay: 0, insecureObservers: true })).toEqual({
      ...site,
      delay: 0,
      insecureObservers: true,
    });
    // Out of range: the site's.
    expect(withBroadcast(site, { delay: 500, seats: 0 })).toEqual(site);
    expect(INSECURE_OBSERVER_CVARS).toEqual({ tv_secure_bypass: 1, sv_deltaticks_enforce: 0 });
  });

  test('team ready: rules.ready.team_ready only when the driver asks (tournament matches)', () => {
    // The driver passes teamReady for a bracket, swiss, round robin or groups match with
    // at_team_ready on (fleet/driver.ts isTeamReadyMatch); shuffle, matchmaking and
    // standalone matches never get it.
    const on = rulesFromMatchConfig(tournamentConfig(), { teamReady: true });
    expect(on.ready).toMatchObject({ team_ready: true });
    expect(rulesFromMatchConfig(tournamentConfig()).ready?.team_ready).toBeUndefined();
    expect(
      rulesFromMatchConfig(tournamentConfig(), { teamReady: false }).ready?.team_ready
    ).toBeUndefined();
    // The schema takes it (older Ready Ups read known rule fields one by one and skip it).
    const config = buildAssignConfig(tournamentConfig(), 'pw', { teamReady: true });
    expect(config.rules?.ready?.team_ready).toBe(true);
    expect(
      validatePayload('match.assign', { match_id: 'r1m1', epoch: 1, config_rev: 1, config })
    ).toEqual({ ok: true, errors: [] });
  });

  test("a tournament's own rules: Ready Up overrides, team ready and .gg over the site's", () => {
    expect(rulesFromMatchConfig(tournamentConfig()).overrides).toBeUndefined();
    const own = rulesFromMatchConfig(
      tournamentConfig({
        rule_overrides: { default_models: true, tac_timeouts: 4 },
        team_ready: false,
        gg_vote: true,
      }),
      { teamReady: true }
    );
    expect(own.overrides).toEqual({ default_models: true, tac_timeouts: 4 });
    expect(own.ready?.team_ready).toBeUndefined();
    expect(own.forfeit?.gg_vote?.enabled).toBe(true);
    const config = buildAssignConfig(
      tournamentConfig({
        esports: true,
        rule_overrides: tournamentMatchRules({ esportsMode: true }).overrides,
      }),
      'pw'
    );
    expect(config.rules).toMatchObject({ ruleset: 'valve', overrides: { default_models: true } });
    expect(
      validatePayload('match.assign', { match_id: 'r1m1', epoch: 1, config_rev: 1, config })
    ).toEqual({ ok: true, errors: [] });
  });

  test('esports mode: default agents, no knife, skins already off; the tournament can change each', () => {
    expect(tournamentMatchRules({})).toEqual({ knifeRound: true, overrides: {} });
    expect(tournamentMatchRules({ esportsMode: true })).toEqual({
      knifeRound: false,
      overrides: { default_models: true },
    });
    // Asked for: a knife round under Valve's rules needs allow_knife, skins on need cosmetics plugin.
    expect(
      tournamentMatchRules({
        esportsMode: true,
        knifeRound: true,
        platformSkins: true,
        defaultAgents: false,
      }).overrides
    ).toEqual({ allow_knife: true, cosmetics: 'plugin' });
    expect(
      tournamentMatchRules({ platformSkins: false, technicalPauses: 1, technicalPauseSeconds: 120 })
    ).toEqual({
      knifeRound: true,
      overrides: { cosmetics: 'inventory', tech_pauses_per_team: 1, tech_pause_seconds: 120 },
    });
    expect(tournamentMatchRules({ teamReady: false, giveUpVote: true })).toMatchObject({
      teamReady: false,
      giveUpVote: true,
    });
    expect(defaultAgentsOn({ esportsMode: true, defaultAgents: false })).toBe(false);
    // A map without a picked side gets the same drawn side on every read.
    expect(drawnSide('t1-r1m1', 2)).toBe(drawnSide('t1-r1m1', 2));
    expect(['team1_ct', 'team2_ct']).toContain(drawnSide('t1-r1m1', 0));
  });

  test('rules replace maxRounds, overtime and the at_* cvars', () => {
    expect(
      rulesFromMatchConfig(tournamentConfig(), { allowForceReady: false, pauseAfterRestore: true })
    ).toEqual({
      max_rounds: 24,
      overtime: { enabled: true, max_overtimes: -1 },
      ready: { min_per_team: 4, allow_force_ready: false, autoready: false },
      knife: { side_pick_seconds: 60 },
      pause: { unpause: 'both_teams', pause_after_restore: true },
      whitelist: true,
      forfeit: {
        team_absent_seconds: 240,
        gg_vote: { enabled: true, threshold: 0.8, min_score_diff: 8 },
      },
      demo: { record: true, upload: false },
      broadcast: { delay_seconds: 90 },
    });

    const off = rulesFromMatchConfig(
      tournamentConfig({
        overtimeMode: 'disabled',
        simulation: true,
        simulation_timescale: 4,
        wingman: true,
        cvars: {
          at_ffw_enabled: 0,
          at_demo_recording_enabled: 0,
          at_max_pauses_per_team: 3,
          at_pause_duration: 45,
          at_side_selection_time: 900,
        },
      })
    );
    expect(off.overtime).toEqual({ enabled: false });
    expect(off.forfeit).toEqual({ team_absent_seconds: 0 });
    expect(off.demo).toEqual({ record: false, upload: false });
    expect(off.pause).toEqual({ tactical_per_team: 3, tactical_seconds: 45 });
    expect(off.knife).toEqual({ side_pick_seconds: 300 });
    expect(off.wingman).toBe(true);
    expect(off.simulation).toEqual({ timescale: 4 });
    // A server that streams demos (demo.stream.v1) uploads what it records.
    expect(rulesFromMatchConfig(tournamentConfig(), { demoUpload: true }).demo).toEqual({
      record: true,
      upload: true,
    });
    expect(
      rulesFromMatchConfig(tournamentConfig({ cvars: { at_demo_recording_enabled: 0 } }), {
        demoUpload: true,
      }).demo
    ).toEqual({ record: false, upload: false });
    expect(rulesFromMatchConfig(tournamentConfig({ overtimeSegments: 2 })).overtime).toEqual({
      enabled: true,
      max_overtimes: 2,
    });
  });

  test('a match that must have a winner gets the damage tiebreak', () => {
    // Overtime off, 0 segments: "no overtime, no draws". A 2-2 at max rounds
    // 4 ended as a draw on Ready Up before, and stalled an elimination bracket.
    expect(
      rulesFromMatchConfig(tournamentConfig({ overtimeMode: 'disabled', overtimeSegments: 0 }))
        .tiebreak
    ).toEqual({
      damage: true,
    });
    // Overtime capped at N segments: the tiebreak decides after the last one.
    expect(rulesFromMatchConfig(tournamentConfig({ overtimeSegments: 2 })).tiebreak).toEqual({
      damage: true,
    });
    // Unlimited overtime needs no tiebreak; overtime off without segments allows a draw.
    expect(rulesFromMatchConfig(tournamentConfig()).tiebreak).toBeUndefined();
    expect(
      rulesFromMatchConfig(
        tournamentConfig({ overtimeMode: 'disabled', overtimeSegments: undefined })
      ).tiebreak
    ).toBeUndefined();
  });

  test('a standalone match: fallback names, missing sides are knife', () => {
    const config = buildAssignConfig(
      {
        matchid: 7,
        num_maps: 1,
        players_per_team: 5,
        maplist: ['workshop/3084291314/aim_map'],
        team1: { name: '', players: {} },
        team2: { name: 'Mix', players: { [STEAM(4)]: '' } },
      },
      'abcDEF2345'
    );
    expect(config.maps).toEqual([
      { number: 1, name: 'workshop/3084291314/aim_map', sides: 'knife' },
    ]);
    expect(config.team1).toEqual({ name: 'Team 1', players: [] });
    expect(config.team2.players).toEqual([{ steamid64: STEAM(4), name: STEAM(4), role: 'player' }]);
    expect(config.cvars).toEqual({ sv_matchpause_auto_5v5: 1 });
    expect(validatePayload('match.assign', { match_id: 'manual-1', epoch: 2, config })).toEqual({
      ok: true,
      errors: [],
    });
  });

  test('a match that cannot be played yet is refused before it is sent', () => {
    expect(() => buildAssignConfig(tournamentConfig({ maplist: null }), 'x')).toThrow(
      AssignConfigError
    );
    expect(() => buildAssignConfig(tournamentConfig({ maplist: ['de_mirage'] }), 'x')).toThrow(
      /needs 3 maps and has 1/
    );
    expect(() =>
      buildAssignConfig(tournamentConfig({ num_maps: 1, maplist: ['de mirage'] }), 'x')
    ).toThrow(/cannot be sent/);
  });

  test('a 5v5 pauses when a player drops (bot-filled too), unless turned off or wingman', () => {
    expect(pausesOnDisconnect(tournamentConfig())).toBe(true);
    expect(pausesOnDisconnect(tournamentConfig({ cvars: { at_pause_on_disconnect: 0 } }))).toBe(
      false
    );
    // Bot fill: Ready Up keeps a live player's seat empty, so the side is short and it pauses.
    expect(pausesOnDisconnect(tournamentConfig({ bot_fill: true }))).toBe(true);
    expect(pausesOnDisconnect(tournamentConfig({ simulation: true }))).toBe(false);
    expect(pausesOnDisconnect(tournamentConfig({ wingman: true, players_per_team: 2 }))).toBe(
      false
    );
    expect(pausesOnDisconnect(tournamentConfig({ players_per_team: 1 }))).toBe(false);
    // A match config that sets the engine cvar itself keeps its own value.
    const own = buildAssignConfig(
      tournamentConfig({ cvars: { sv_matchpause_auto_5v5: 0 } }),
      'abcDEF2345'
    );
    expect(own.cvars).toEqual({ sv_matchpause_auto_5v5: 0 });
  });

  test('bot fill with fewer than five on a roster gets no auto pause (CS2 counts only people)', () => {
    const five = (n: number) =>
      Object.fromEntries([0, 1, 2, 3, 4].map((i) => [STEAM(n * 10 + i), `p${n}${i}`]));
    const full = tournamentConfig({
      bot_fill: true,
      team1: { id: 'a', name: 'A', players: five(1) },
      team2: { id: 'b', name: 'B', players: five(2) },
    });
    expect(rostersFull(buildAssignConfig(full, 'abcDEF2345'))).toBe(true);
    expect(buildAssignConfig(full, 'abcDEF2345').cvars?.sv_matchpause_auto_5v5).toBe(1);
    // One person and four bots against a bot team: never paused for the missing people.
    const short = tournamentConfig({ bot_fill: true });
    expect(rostersFull(buildAssignConfig(short, 'abcDEF2345'))).toBe(false);
    expect(buildAssignConfig(short, 'abcDEF2345').cvars?.sv_matchpause_auto_5v5).toBeUndefined();
  });

  test('engine cvars: mp_/sv_/tv_/bot_ only, never the password or cheats', () => {
    expect(
      engineCvars({
        mp_freezetime: 15,
        bot_quota: 0,
        sv_password: 'x',
        sv_setsteamaccount: 'y',
        ru_anything: 1,
        at_gg_enabled: 1,
        tv_enable: 1,
      })
    ).toEqual({ mp_freezetime: 15, bot_quota: 0, tv_enable: 1 });
    expect(engineCvars({ at_gg_enabled: 1 })).toBeUndefined();
    expect(engineCvars(undefined)).toBeUndefined();
  });

  test('connect passwords: 10 characters the schema accepts, different each time', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const pw = generateMatchPassword();
      expect(pw).toMatch(/^[A-HJ-NP-Za-km-z2-9]{10}$/);
      expect(pw).toMatch(/^[!#-&(-:<-[\]-~]*$/);
      seen.add(pw);
    }
    expect(seen.size).toBe(50);
    // Deterministic with an injected source; bytes past the alphabet are skipped.
    const bytes = (n: number) =>
      new Uint8Array(Array.from({ length: n }, (_, i) => (i === 0 ? 255 : i)));
    expect(generateMatchPassword(bytes, 4)).toBe('BCDE');
  });

  test('roster diff: renames, players in and out, a moved player is removed then added', () => {
    const from = buildAssignConfig(tournamentConfig(), 'pw');
    const to = buildAssignConfig(
      tournamentConfig({
        team1: {
          id: 'team-a',
          name: 'Alpha Renamed',
          players: { [STEAM(1)]: 'alice' },
        },
        team2: { id: 'team-b', name: 'Bravo', players: { [STEAM(3)]: 'carol', [STEAM(2)]: 'bob' } },
        spectators: { players: { [STEAM(7)]: 'caster', [STEAM(6)]: 'observer' } },
      }),
      'pw'
    );
    expect(diffAssignConfig(from, to)).toEqual([
      { op: 'rename_team', team: 'team1', name: 'Alpha Renamed' },
      { op: 'remove_player', steamid64: STEAM(2) },
      { op: 'remove_player', steamid64: STEAM(9) },
      { op: 'add_player', team: 'team2', steamid64: STEAM(2), name: 'bob', role: 'player' },
      { op: 'add_player', team: 'spectator', steamid64: STEAM(6), name: STEAM(6) },
    ]);
    expect(diffAssignConfig(from, from)).toEqual([]);
    const update = {
      match_id: 'r1m1',
      epoch: 1,
      base_config_rev: 1,
      config_rev: 2,
      ops: diffAssignConfig(from, to),
    };
    expect(validatePayload('match.update', update)).toEqual({ ok: true, errors: [] });
  });

  test('player languages: set where known, sent with a joining player, valid for the schema', () => {
    const base = buildAssignConfig(tournamentConfig(), 'pw');
    const config = withLanguages(
      base,
      new Map([
        [STEAM(1), 'nb'],
        [STEAM(3), 'pt-BR'],
      ])
    );
    expect(config.team1.players.find((p) => p.steamid64 === STEAM(1))?.language).toBe('nb');
    expect(config.team2.players.find((p) => p.steamid64 === STEAM(3))?.language).toBe('pt-BR');
    expect(config.team1.players.find((p) => p.steamid64 === STEAM(2))).not.toHaveProperty(
      'language'
    );
    expect(base.team1.players.some((p) => 'language' in p)).toBe(false); // the input is not changed
    expect(
      validatePayload('match.assign', { match_id: 'r1m1', epoch: 1, config_rev: 1, config })
    ).toEqual(expect.objectContaining({ ok: true }));

    const joined = withLanguages(
      buildAssignConfig(
        tournamentConfig({
          team1: {
            id: 'team-a',
            name: 'Alpha',
            players: { [STEAM(1)]: 'alice', [STEAM(2)]: 'bob', [STEAM(8)]: 'dave' },
          },
        }),
        'pw'
      ),
      new Map([[STEAM(8), 'ja']])
    );
    expect(diffAssignConfig(base, joined)).toContainEqual(
      expect.objectContaining({ op: 'add_player', steamid64: STEAM(8), language: 'ja' })
    );
    expect(
      validatePayload('match.update', {
        match_id: 'r1m1',
        epoch: 1,
        base_config_rev: 1,
        config_rev: 2,
        ops: diffAssignConfig(base, joined),
      })
    ).toEqual({ ok: true, errors: [] });
  });

  test('every team names a captain: matchmaking, the platform, else the highest rated', () => {
    // Matchmaking names one (MatchTeam.captainSteamId): kept.
    const mm = buildAssignConfig(
      tournamentConfig({
        team1: {
          name: 'Team bob',
          players: { [STEAM(1)]: 'alice', [STEAM(2)]: 'bob' },
          captainSteamId: STEAM(2),
        },
      }),
      'pw'
    );
    expect(mm.team1.captain).toBe(STEAM(2));
    expect(withCaptains(mm, { team1: [STEAM(1)] }).team1.captain).toBe(STEAM(2));
    // A named captain who is not on the roster, or a coach, is not sent.
    expect(
      buildAssignConfig(
        tournamentConfig({
          team1: { name: 'A', players: { [STEAM(1)]: 'alice' }, captainSteamId: STEAM(5) },
        }),
        'pw'
      ).team1
    ).not.toHaveProperty('captain');

    const base = buildAssignConfig(tournamentConfig(), 'pw');
    // A tournament team: its captain on the platform, if they are on this roster.
    expect(withCaptains(base, { team1: [STEAM(6), STEAM(2)] }).team1.captain).toBe(STEAM(2));
    // A shuffle team (no platform captain): the highest rated; unrated below every rating.
    const rated = withRatings(base, new Map([[STEAM(2), { rating: 1500, wins: 0 }]]));
    const shuffled = withCaptains(rated);
    expect(shuffled.team1.captain).toBe(STEAM(2));
    expect(shuffled.team2.captain).toBe(STEAM(3)); // the only player
    // No ratings at all: the first player, never the coach.
    expect(withCaptains(base).team1.captain).toBe(STEAM(1));
    expect(
      pickTeamCaptain({
        name: 'Coaches',
        players: [{ steamid64: STEAM(9), name: 'c', role: 'coach' }],
      })
    ).toBeUndefined();
    expect(
      validatePayload('match.assign', {
        match_id: 'r1m1',
        epoch: 1,
        config_rev: 1,
        config: shuffled,
      })
    ).toEqual(expect.objectContaining({ ok: true }));
    // A captain is set at the assign: no match.update op for it.
    expect(diffAssignConfig(base, shuffled)).toEqual([]);
  });

  test('teammate colours: the captain-set one first, then their own; a taken colour falls back to CS2', () => {
    const base = buildAssignConfig(tournamentConfig(), 'pw');
    // Own picks only.
    const own = withColors(
      base,
      new Map([
        [STEAM(1), 'purple'],
        [STEAM(3), 'green'],
      ])
    );
    expect(own.team1.players.find((p) => p.steamid64 === STEAM(1))?.color).toBe('purple');
    expect(own.team2.players.find((p) => p.steamid64 === STEAM(3))?.color).toBe('green');
    expect(own.team1.players.find((p) => p.steamid64 === STEAM(2))).not.toHaveProperty('color');
    // Both want purple: the first on the roster keeps it, the other gets CS2's pick.
    const clash = withColors(
      base,
      new Map([
        [STEAM(1), 'purple'],
        [STEAM(2), 'purple'],
      ])
    );
    expect(clash.team1.players.find((p) => p.steamid64 === STEAM(1))?.color).toBe('purple');
    expect(clash.team1.players.find((p) => p.steamid64 === STEAM(2))).not.toHaveProperty('color');
    // The team's captain-set colour wins over a player's own: bob is set purple, alice wanted it.
    const forced = withColors(base, new Map([[STEAM(1), 'purple']]), {
      team1: new Map([[STEAM(2), 'purple']]),
    });
    expect(forced.team1.players.find((p) => p.steamid64 === STEAM(2))?.color).toBe('purple');
    expect(forced.team1.players.find((p) => p.steamid64 === STEAM(1))).not.toHaveProperty('color');
    // Coaches never get one; the other team is untouched by team1's colours.
    expect(forced.team1.players.find((p) => p.steamid64 === STEAM(9))).not.toHaveProperty('color');
    expect(
      validatePayload('match.assign', { match_id: 'r1m1', epoch: 1, config_rev: 1, config: own })
    ).toEqual(expect.objectContaining({ ok: true }));
  });

  test('player ratings: set where known (whole, 0-99999), sent with a joining player, valid for the schema', () => {
    const base = buildAssignConfig(tournamentConfig(), 'pw');
    const config = withRatings(
      base,
      new Map([
        [STEAM(1), { rating: 1849.6, wins: 12 }],
        [STEAM(3), { rating: 123456, wins: 0 }],
      ])
    );
    expect(config.team1.players.find((p) => p.steamid64 === STEAM(1))).toMatchObject({
      rating: 1850,
      rating_wins: 12,
    });
    expect(config.team2.players.find((p) => p.steamid64 === STEAM(3))?.rating).toBe(99999);
    expect(config.team1.players.find((p) => p.steamid64 === STEAM(2))).not.toHaveProperty('rating');
    expect(base.team1.players.some((p) => 'rating' in p)).toBe(false); // the input is not changed
    expect(
      validatePayload('match.assign', { match_id: 'r1m1', epoch: 1, config_rev: 1, config })
    ).toEqual(expect.objectContaining({ ok: true }));

    const joined = withRatings(
      buildAssignConfig(
        tournamentConfig({
          team1: {
            id: 'team-a',
            name: 'Alpha',
            players: { [STEAM(1)]: 'alice', [STEAM(2)]: 'bob', [STEAM(8)]: 'dave' },
          },
        }),
        'pw'
      ),
      new Map([[STEAM(8), { rating: 2100, wins: 3 }]])
    );
    expect(diffAssignConfig(base, joined)).toContainEqual(
      expect.objectContaining({
        op: 'add_player',
        steamid64: STEAM(8),
        rating: 2100,
        rating_wins: 3,
      })
    );
    expect(
      validatePayload('match.update', {
        match_id: 'r1m1',
        epoch: 1,
        base_config_rev: 1,
        config_rev: 2,
        ops: diffAssignConfig(base, joined),
      })
    ).toEqual({ ok: true, errors: [] });
  });

  test('a player who saves a new site language gets set_language, valid for the schema', () => {
    const assigned = withLanguages(
      buildAssignConfig(tournamentConfig(), 'pw'),
      new Map([[STEAM(1), 'nb']])
    );
    const changed = withLanguages(
      buildAssignConfig(tournamentConfig(), 'pw'),
      new Map([[STEAM(1), 'pl']])
    );
    const ops = diffAssignConfig(assigned, changed);
    expect(ops).toEqual([{ op: 'set_language', steamid64: STEAM(1), language: 'pl' }]);
    expect(
      validatePayload('match.update', {
        match_id: 'r1m1',
        epoch: 1,
        base_config_rev: 1,
        config_rev: 2,
        ops,
      })
    ).toEqual({ ok: true, errors: [] });
    // Unchanged, or no language known now: nothing to send.
    expect(diffAssignConfig(assigned, assigned)).toEqual([]);
    expect(diffAssignConfig(assigned, buildAssignConfig(tournamentConfig(), 'pw'))).toEqual([]);
  });

  test('substitutes keep role sub; a player made a sub (or back) is removed, then added with the role', () => {
    const base = tournamentConfig();
    const withSub = tournamentConfig({
      team1: {
        ...base.team1,
        players: { ...base.team1.players, [STEAM(4)]: 'dave' },
        substitutes: { [STEAM(4)]: 'dave' },
      },
    });
    const config = buildAssignConfig(withSub, 'pw');
    expect(config.team1.players).toContainEqual({ steamid64: STEAM(4), name: 'dave', role: 'sub' });
    expect(config.team1.players).toContainEqual({
      steamid64: STEAM(1),
      name: 'alice',
      role: 'player',
    });
    // Listed only as a substitute: still on the roster, as a sub.
    const subOnly = buildAssignConfig(
      tournamentConfig({ team2: { ...base.team2, substitutes: { [STEAM(5)]: 'erin' } } }),
      'pw'
    );
    expect(subOnly.team2.players).toContainEqual({
      steamid64: STEAM(5),
      name: 'erin',
      role: 'sub',
    });

    const asPlayer = buildAssignConfig(
      tournamentConfig({
        team1: { ...base.team1, players: { ...base.team1.players, [STEAM(4)]: 'dave' } },
      }),
      'pw'
    );
    expect(diffAssignConfig(asPlayer, config)).toEqual([
      { op: 'remove_player', steamid64: STEAM(4) },
      { op: 'add_player', team: 'team1', steamid64: STEAM(4), name: 'dave', role: 'sub' },
    ]);
    expect(diffAssignConfig(config, asPlayer)).toEqual([
      { op: 'remove_player', steamid64: STEAM(4) },
      { op: 'add_player', team: 'team1', steamid64: STEAM(4), name: 'dave', role: 'player' },
    ]);
    expect(diffAssignConfig(config, config)).toEqual([]);
  });
});

test('mixed bot fill retains human rosters, team size and real time', () => {
  const cfg = tournamentConfig({
    bot_fill: true,
    players_per_team: 2,
    simulation: true,
    simulation_timescale: 4,
  });
  const rules = rulesFromMatchConfig(cfg);
  expect(rules.bot_fill).toEqual({ players_per_team: 2 });
  expect(rules.simulation).toBeUndefined();
  const wire = buildAssignConfig(cfg, 'test-password');
  expect(wire.team1.players?.map((p) => p.steamid64)).toContain(STEAM(1));
  expect(validatePayload('match.assign', { match_id: 'mixed', epoch: 1, config: wire })).toEqual({
    ok: true,
    errors: [],
  });
  for (const size of [0, -1, 33, 1.5])
    expect(() =>
      rulesFromMatchConfig(tournamentConfig({ bot_fill: true, players_per_team: size }))
    ).toThrow(AssignConfigError);
});

test('merge patch: changed keys, null for removed ones, nothing when equal', () => {
  expect(mergePatch({ a: 1, b: { c: 2 } }, { a: 1, b: { c: 2 } })).toBeUndefined();
  expect(mergePatch({ a: 1 }, { a: 2 })).toEqual({ a: 2 });
  expect(mergePatch({ a: 1, b: 2 }, { a: 1 })).toEqual({ b: null });
  expect(mergePatch({ a: { x: 1, y: 2 } }, { a: { x: 1 } })).toEqual({ a: { y: null } });
  expect(mergePatch({}, { a: { x: 1 } })).toEqual({ a: { x: 1 } });
  expect(mergePatch({ a: [1, 2] }, { a: [1] })).toEqual({ a: [1] });
});

test('the full-team timer and the walkover choice reach a running match as set_rules', () => {
  const config = buildAssignConfig(tournamentConfig(), 'pw');
  const timer = {
    ...config,
    rules: { ...config.rules, full_team: { deadline_ms: 1_000_000, walkover: null } },
  };
  const open = {
    ...config,
    rules: {
      ...config.rules,
      full_team: {
        deadline_ms: 1_000_000,
        walkover: { short: 'team2' as const, expires_ms: 1_120_000, choosers: [STEAM(1)] },
      },
    },
  };
  const done = {
    ...config,
    rules: { ...config.rules, full_team: { deadline_ms: 0, walkover: null } },
  };
  const opened = diffAssignConfig(timer, open);
  expect(opened).toEqual([
    { op: 'set_rules', rules: { full_team: { walkover: open.rules.full_team.walkover } } },
  ]);
  expect(diffAssignConfig(open, done)).toEqual([
    { op: 'set_rules', rules: { full_team: { deadline_ms: 0, walkover: null } } },
  ]);
  expect(diffAssignConfig(open, open)).toEqual([]);
  // Only the rules a running match follows: demo upload stays as the assign set it.
  const noUpload = { ...open, rules: { ...open.rules, demo: { record: true, upload: false } } };
  expect(diffAssignConfig(open, noUpload)).toEqual([]);
  for (const ops of [opened, diffAssignConfig(open, done)]) {
    const update = { match_id: 'r1m1', epoch: 1, base_config_rev: 1, config_rev: 2, ops };
    expect(validatePayload('match.update', update)).toEqual({ ok: true, errors: [] });
  }
  expect(validatePayload('match.assign', { match_id: 'r1m1', epoch: 1, config: open })).toEqual({
    ok: true,
    errors: [],
  });
});

test.describe('fleet: the rules in the help book', () => {
  test('the tournament rules go along, cleaned and within the schema', () => {
    const base = buildAssignConfig(tournamentConfig(), '');
    const config = withRulebook(base, ['Be on time', '  No\ncheats ', '', 'x'.repeat(600)]);
    expect(config.rulebook).toEqual(['Be on time', 'No cheats', 'x'.repeat(500)]);
    expect(withRulebook(base, Array(30).fill('a')).rulebook).toHaveLength(20);
    expect(
      validatePayload('match.assign', { match_id: 'm', epoch: 1, config_rev: 1, config })
    ).toEqual(
      validatePayload('match.assign', { match_id: 'm', epoch: 1, config_rev: 1, config: base })
    );
  });

  test('no rules: no field', () => {
    const base = buildAssignConfig(tournamentConfig(), '');
    expect(withRulebook(base, undefined)).toBe(base);
    expect(withRulebook(base, ['  '])).toBe(base);
  });
});
