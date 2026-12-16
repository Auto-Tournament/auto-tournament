/**
 * Shared veto context resolution.
 *
 * Both the veto routes and the "is it my turn?" endpoint that drives the navbar
 * CTA need to know which veto order a match runs and whose turn it currently is.
 * Keeping that in one place stops the two from disagreeing.
 */

import { db } from '../../../config/database';
import type { DbMatchRow } from '../../../types/database.types';
import { getVetoOrder, type VetoStep } from './config';
import { describeMatch, withMatchFormat } from '../../../utils/matchIntegration';
import { storedCs2Settings } from '../tournamentSettings';

export type VetoContext = {
  format: 'bo1' | 'bo3' | 'bo5';
  tournamentMaps: string[];
  customVetoOrder?: {
    bo1?: VetoStep[];
    bo3?: VetoStep[];
    bo5?: VetoStep[];
  };
  /** The tournament turned the veto off (maps are drawn). */
  vetoOff?: boolean;
};

/**
 * Resolve format and map pool for veto. Tournament matches use the tournament
 * row (the pool is CS2's `settings.cs2.maps`); manual matches (round === 0, no
 * tournament) use match config.
 */
export async function getVetoContext(match: DbMatchRow): Promise<VetoContext | null> {
  const isManual = match.round === 0 || match.tournament_id == null;

  if (isManual) {
    const { maps: maplist, seriesLength } = describeMatch(match);
    const format: 'bo1' | 'bo3' | 'bo5' =
      seriesLength === 3 ? 'bo3' : seriesLength === 5 ? 'bo5' : 'bo1';
    if (maplist.length === 0) return null;
    return { format, tournamentMaps: maplist };
  }

  const tournament = await db.queryOneAsync<{
    id: number;
    type: string;
    format: string;
    settings: string | null;
  }>('SELECT id, type, format, settings FROM tournament WHERE id = ?', [match.tournament_id]);
  if (!tournament) return null;

  const tournamentSettings = tournament.settings ? JSON.parse(tournament.settings) : {};
  // The final (and a groups tournament's playoffs) can have their own series length.
  const { format } = await withMatchFormat(
    {
      id: tournament.id,
      type: tournament.type,
      format: tournament.format,
      settings: tournamentSettings,
    },
    match.slug
  );
  return {
    format: format as 'bo1' | 'bo3' | 'bo5',
    tournamentMaps: storedCs2Settings(tournamentSettings)?.maps ?? [],
    customVetoOrder: tournamentSettings.customVetoOrder,
    // `settings.cs2.veto: false`: the tournament draws maps instead.
    vetoOff: storedCs2Settings(tournamentSettings)?.veto === false,
  };
}

/**
 * Whose turn is it, and to do what?
 *
 * A veto's state row is only written once the first action is submitted — the
 * GET endpoint builds the opening state on the fly without persisting it. So for
 * a match that has not been acted on yet, `veto_state` is NULL and the turn has
 * to be derived from the configured veto order.
 *
 * Reading the turn straight off `veto_state` therefore reports "nobody's turn"
 * for step 1, which is exactly when the first team needs to be told to act.
 *
 * @returns null when the match has no usable veto configuration, or the veto is
 *          already complete.
 */
export async function resolveCurrentVetoTurn(
  match: DbMatchRow
): Promise<{ currentTurn: 'team1' | 'team2'; currentAction: VetoStep['action'] } | null> {
  if (match.veto_state) {
    try {
      const state = JSON.parse(match.veto_state) as {
        status?: string;
        currentTurn?: 'team1' | 'team2';
        currentAction?: VetoStep['action'];
      };

      if (state.status === 'completed') return null;
      if (state.currentTurn && state.currentAction) {
        return { currentTurn: state.currentTurn, currentAction: state.currentAction };
      }
    } catch {
      // Fall through and derive from the configured order.
    }
  }

  const context = await getVetoContext(match);
  if (!context) return null;

  const vetoOrder = getVetoOrder(
    context.format,
    context.customVetoOrder as { bo1?: VetoStep[]; bo3?: VetoStep[]; bo5?: VetoStep[] } | undefined,
    context.tournamentMaps.length
  );
  if (vetoOrder.length === 0) return null;

  return { currentTurn: vetoOrder[0].team, currentAction: vetoOrder[0].action };
}
