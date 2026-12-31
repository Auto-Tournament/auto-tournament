/**
 * Match rules as the API takes them, and the check of the "More server
 * settings" lines while typing. The API has the last word
 * (api/src/integrations/cs2/matchRules.ts); tests/api/match-rules.spec.ts
 * holds the two together.
 */

export interface MatchRules {
  /** Seconds between the halves. Absent: 15. */
  halftimeSeconds?: number;
  /** Fire, knives and the Zeus hurt teammates. Absent: off. */
  teamDamage?: boolean;
  /** More server settings, one per line: name and value. */
  serverSettings?: string;
}

export interface ServerSettingError {
  line: number;
  name: string;
  /** `blocked`: it has an option of its own, or could break the match. */
  reason: 'blocked' | 'format';
}

export const DEFAULT_HALFTIME_SECONDS = 15;
export const MAX_HALFTIME_SECONDS = 300;

const LINE =
  /^([A-Za-z_][A-Za-z0-9_]*)\s+(?:"([A-Za-z0-9_.,:+-]{1,64})"|([A-Za-z0-9_.,:+-]{1,64}))$/;
const ALLOWED = /^(mp|sv|ff_damage)_[a-z0-9_]+$/;
const BLOCKED =
  /^(sv_password|sv_cheats|sv_setsteamaccount|sv_lan|sv_visiblemaxplayers|sv_hibernate_.*|sv_matchpause_.*|sv_kick_.*|sv_vote_.*|mp_maxrounds|mp_overtime_.*|mp_match_can_clinch|mp_match_end_.*|mp_team_timeout_.*|mp_technical_timeout_.*|mp_friendlyfire|mp_teammates_are_enemies|mp_restartgame|mp_warmup.*|mp_backup_.*|mp_pause_match|mp_unpause_match|mp_swapteams|mp_scrambleteams|mp_teamname_.*|mp_teamlogo_.*|mp_teamflag_.*|mp_autokick|mp_limitteams|mp_autoteambalance|mp_do_warmup_period)$/;

/** The lines that cannot be used. Blank lines and `//` comments are fine. */
export function serverSettingErrors(text: string): ServerSettingError[] {
  const errors: ServerSettingError[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.replace(/\/\/.*$/, '').trim();
    if (!line) return;
    const name = line.split(/\s+/)[0].toLowerCase().slice(0, 64);
    if (BLOCKED.test(name) || (/^[a-z_][a-z0-9_]*$/.test(name) && !ALLOWED.test(name)))
      errors.push({ line: i + 1, name, reason: 'blocked' });
    else if (!LINE.test(line)) errors.push({ line: i + 1, name, reason: 'format' });
  });
  return errors;
}

const halftimeOk = (v: number | undefined) =>
  v === undefined || (Number.isInteger(v) && v >= 0 && v <= MAX_HALFTIME_SECONDS);

/** Whether the API would take these rules. */
export function matchRulesValid(rules: MatchRules | null | undefined): boolean {
  if (!rules) return true;
  return (
    halftimeOk(rules.halftimeSeconds) &&
    serverSettingErrors(rules.serverSettings ?? '').length === 0
  );
}
