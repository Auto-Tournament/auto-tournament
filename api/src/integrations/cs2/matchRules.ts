/**
 * Match rules an admin sets for all matchmaking matches, or for one tournament: the halftime,
 * team damage from fire, knives and the Zeus, and any other server setting as a line of text.
 * They become cvars in the match config, which Ready Up applies after its own phase settings
 * and puts back when the match ends. Pure: tested on its own.
 */
import type { Untrusted } from '../../utils/untrusted';

/** Setting: matchmaking's rules (JSON), and every tournament's without its own. */
export const MM_MATCH_RULES = 'mm_match_rules';

export interface Cs2MatchRules {
  /** Seconds between the halves. Absent: 15. */
  halftimeSeconds?: number;
  /** Fire, knives and the Zeus hurt teammates (CS2's own 40%). Absent: off. */
  teamDamage?: boolean;
  /** More server settings, one per line: name and value. */
  serverSettings?: string;
}

/** A line of `serverSettings` that cannot be used. `blocked`: the platform or Ready Up owns it. */
export interface MatchRuleLineError {
  line: number;
  name: string;
  reason: 'blocked' | 'format';
}

export const HALFTIME_MAX_SECONDS = 300;
const MAX_LINES = 50;
const MAX_LENGTH = 4000;

const LINE =
  /^([A-Za-z_][A-Za-z0-9_]*)\s+(?:"([A-Za-z0-9_.,:+-]{1,64})"|([A-Za-z0-9_.,:+-]{1,64}))$/;
/** The settings Ready Up takes from a match config (fleet/assignConfig.ts). */
const ALLOWED = /^(mp|sv|ff_damage)_[a-z0-9_]+$/;
/** Settings with an option of their own, or that would break the match or its safety. */
const BLOCKED =
  /^(sv_password|sv_cheats|sv_setsteamaccount|sv_lan|sv_visiblemaxplayers|sv_hibernate_.*|sv_matchpause_.*|sv_kick_.*|sv_vote_.*|mp_maxrounds|mp_overtime_.*|mp_match_can_clinch|mp_match_end_.*|mp_team_timeout_.*|mp_technical_timeout_.*|mp_friendlyfire|mp_teammates_are_enemies|mp_restartgame|mp_warmup.*|mp_backup_.*|mp_pause_match|mp_unpause_match|mp_swapteams|mp_scrambleteams|mp_teamname_.*|mp_teamlogo_.*|mp_teamflag_.*|mp_autokick|mp_limitteams|mp_autoteambalance|mp_do_warmup_period)$/;

/** The usable lines as cvars, and the ones that are not. Blank lines and `//` comments are skipped. */
export function parseServerSettings(text: string): {
  cvars: Record<string, string>;
  errors: MatchRuleLineError[];
} {
  const cvars: Record<string, string> = {};
  const errors: MatchRuleLineError[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.replace(/\/\/.*$/, '').trim();
    if (!line) return;
    const name = line.split(/\s+/)[0].toLowerCase().slice(0, 64);
    const m = LINE.exec(line);
    if (BLOCKED.test(name) || (/^[a-z_][a-z0-9_]*$/.test(name) && !ALLOWED.test(name)))
      errors.push({ line: i + 1, name, reason: 'blocked' });
    else if (!m) errors.push({ line: i + 1, name, reason: 'format' });
    else cvars[name] = m[2] || m[3] || '';
  });
  return { cvars, errors };
}

function isRecord(value: Untrusted): value is Record<string, Untrusted> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Checks rules an admin sends. */
export function validateMatchRules(input: Untrusted): {
  rules?: Cs2MatchRules;
  error?: string;
  lines?: MatchRuleLineError[];
} {
  if (!isRecord(input)) return { error: 'matchRules must be an object' };
  const rules: Cs2MatchRules = {};
  const { halftimeSeconds: half, teamDamage, serverSettings: text } = input;
  if (half !== undefined && half !== null) {
    if (!(
      Number.isInteger(half) &&
      (half as number) >= 0 &&
      (half as number) <= HALFTIME_MAX_SECONDS
    ))
      return { error: `halftimeSeconds must be a whole number, 0 to ${HALFTIME_MAX_SECONDS}` };
    rules.halftimeSeconds = half as number;
  }
  if (teamDamage !== undefined && teamDamage !== null) {
    if (typeof teamDamage !== 'boolean') return { error: 'teamDamage must be a boolean' };
    if (teamDamage) rules.teamDamage = true;
  }
  if (text !== undefined && text !== null) {
    if (typeof text !== 'string' || text.length > MAX_LENGTH)
      return { error: `serverSettings must be text, at most ${MAX_LENGTH} characters` };
    const { errors, cvars } = parseServerSettings(text);
    if (errors.length > 0) {
      const names = errors.map((e) => `${e.name} (line ${e.line})`).join(', ');
      return { error: `These server settings can't be used: ${names}`, lines: errors };
    }
    if (Object.keys(cvars).length > MAX_LINES)
      return { error: `serverSettings can hold at most ${MAX_LINES} settings` };
    if (text.trim()) rules.serverSettings = text.trim();
  }
  return { rules };
}

/** Stored rules (JSON text or parsed), with whatever is not valid left out. */
export function parseMatchRules(raw: Untrusted): Cs2MatchRules {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw) as Untrusted;
    } catch {
      return {};
    }
  }
  if (!isRecord(value)) return {};
  return validateMatchRules(value).rules ?? {};
}

/** The rules as cvars. A line can repeat one of the options above it, and wins. */
export function matchRuleCvars(rules: Cs2MatchRules): Record<string, string | number> {
  return {
    ...(rules.halftimeSeconds !== undefined ? { mp_halftime_duration: rules.halftimeSeconds } : {}),
    ...(rules.teamDamage ? { ff_damage_reduction_other: '0.4' } : {}),
    ...(rules.serverSettings ? parseServerSettings(rules.serverSettings).cvars : {}),
  };
}
