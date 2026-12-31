import { test, expect } from '@playwright/test';
import {
  matchRuleCvars,
  parseMatchRules,
  parseServerSettings,
  validateMatchRules,
} from '../../api/src/integrations/cs2/matchRules';
import {
  matchRulesValid,
  serverSettingErrors,
} from '../../client/src/components/matchRules/serverSettings';

/**
 * Match rules an admin sets for matchmaking or one tournament: what they turn
 * into on the server, what is refused, and that the check while typing says
 * the same as the API.
 *
 * @tag api
 */

const TAGS = { tag: ['@api', '@matchmaking'] };

test('match rules become cvars; a line wins over the option above it', TAGS, () => {
  expect(matchRuleCvars({})).toEqual({});
  expect(matchRuleCvars({ halftimeSeconds: 30, teamDamage: true })).toEqual({
    mp_halftime_duration: 30,
    ff_damage_reduction_other: '0.4',
  });
  const serverSettings = [
    '// our night',
    'mp_freezetime 12',
    '',
    'sv_deadtalk "1" // the dead talk',
    'mp_halftime_duration 60',
  ].join('\n');
  expect(matchRuleCvars({ halftimeSeconds: 30, serverSettings })).toEqual({
    mp_halftime_duration: '60',
    mp_freezetime: '12',
    sv_deadtalk: '1',
  });
});

test('what an admin sends is checked; stored rules that are not valid are left out', TAGS, () => {
  expect(
    validateMatchRules({ halftimeSeconds: 0, teamDamage: false, serverSettings: ' ' })
  ).toEqual({ rules: { halftimeSeconds: 0 } });
  for (const bad of [
    'x',
    [],
    { halftimeSeconds: 301 },
    { halftimeSeconds: 1.5 },
    { halftimeSeconds: '15' },
    { teamDamage: 'yes' },
    { serverSettings: 5 },
    { serverSettings: 'x'.repeat(4001) },
  ])
    expect(validateMatchRules(bad).error, JSON.stringify(bad).slice(0, 60)).toBeTruthy();
  const refused = validateMatchRules({
    serverSettings: 'mp_freezetime 12\nmp_teammates_are_enemies 1',
  });
  expect(refused.rules).toBeUndefined();
  expect(refused.lines).toEqual([{ line: 2, name: 'mp_teammates_are_enemies', reason: 'blocked' }]);

  expect(parseMatchRules(null)).toEqual({});
  expect(parseMatchRules('not json')).toEqual({});
  expect(parseMatchRules('{"halftimeSeconds":999}')).toEqual({});
  expect(parseMatchRules('{"halftimeSeconds":45}')).toEqual({ halftimeSeconds: 45 });
});

test('server setting lines: the page and the API refuse the same ones', TAGS, () => {
  const lines: Array<[string, 'blocked' | 'format' | null]> = [
    ['mp_freezetime 12', null],
    ['MP_FREEZETIME 12', null],
    ['ff_damage_reduction_grenade 0.85', null],
    ['sv_deadtalk "1"', null],
    ['// only a comment', null],
    ['mp_freezetime', 'format'],
    ['mp_freezetime 12; quit', 'format'],
    ['mp_freezetime 12 13', 'format'],
    ['mp_freezetime=12', 'format'],
    ['sv_password secret', 'blocked'],
    ['SV_CHEATS 1', 'blocked'],
    ['mp_maxrounds 30', 'blocked'],
    ['mp_overtime_enable 0', 'blocked'],
    ['mp_friendlyfire 0', 'blocked'],
    ['rcon_password x', 'blocked'],
    ['quit', 'blocked'],
    ['exec evil', 'blocked'],
  ];
  for (const [line, reason] of lines) {
    const api = parseServerSettings(line).errors;
    expect(api[0]?.reason ?? null, line).toBe(reason);
    expect(serverSettingErrors(line), line).toEqual(api);
    expect(matchRulesValid({ serverSettings: line }), line).toBe(reason === null);
  }
  for (const halftimeSeconds of [0, 15, 300, 301, -1, 1.5])
    expect(matchRulesValid({ halftimeSeconds })).toBe(
      !validateMatchRules({ halftimeSeconds }).error
    );
});
