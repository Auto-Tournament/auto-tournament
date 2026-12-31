import { test, expect } from '@playwright/test';
import { autoStartAtMs, autoStartMinutesFor } from '../../api/src/integrations/cs2/fleet/autoStart';
import { validatePayload } from '../../api/src/integrations/cs2/fleet/protocol/v1';

test("auto-start: the tournament's minutes, else the site's; 0 is never", { tag: ['@api'] }, () => {
  const t = (cs2: object) => JSON.stringify({ cs2 });
  expect(autoStartMinutesFor(t({ autoStartMinutes: 10 }), 5)).toBe(10);
  expect(autoStartMinutesFor(t({ autoStartMinutes: 0 }), 5)).toBe(0);
  expect(autoStartMinutesFor(t({}), 5)).toBe(5);
  expect(autoStartMinutesFor(null, 0)).toBe(0);
  expect(autoStartMinutesFor('not json', 3)).toBe(3);
});

test('auto-start: the time the server counts down to; none while held', { tag: ['@api'] }, () => {
  expect(autoStartAtMs(1_800_000_000, 10, false)).toBe(1_800_000_600_000);
  expect(autoStartAtMs(1_800_000_000, 10, true)).toBe(0);
  expect(autoStartAtMs(1_800_000_000, 0, false)).toBe(0);
  const update = {
    match_id: 'r1m1',
    epoch: 1,
    base_config_rev: 1,
    config_rev: 2,
    ops: [{ op: 'set_rules', rules: { auto_start: { at_ms: 1_800_000_600_000 } } }],
  };
  expect(validatePayload('match.update', update)).toEqual({ ok: true, errors: [] });
});
