/**
 * Auto-start (the tournament's `autoStartMinutes`, else the admin setting
 * `at_autostart_after_minutes`): a match loaded on a Ready Up server that is still in warmup N minutes after it loaded starts,
 * ready or not: with its knife round if the map has one, else live.
 * Players are warned in chat 60 s and 10 s before, and the server gets the time
 * (`rules.auto_start.at_ms`), so its warmup clock counts down to it. 0 = off
 * (the match waits for everyone to ready up, as before).
 *
 * While a team is short and the full-team timer (fullTeam.ts) still runs, it
 * waits: the timer decides, then the match goes ahead as usual.
 *
 * A held match or a paused tournament (services/matchHolds.ts) is left alone;
 * once it goes ahead (or an admin restarts the countdown) the N minutes run
 * again from then (`countdown_from`).
 */

import { db } from '../../../config/database';
import { log } from '../../../utils/logger';
import { runFleetCommand, updateMatch, type IssuedBy } from './driver';
import { notHeldSql } from '../../../services/matchHolds';
import { playerConnectionService } from '../../../services/playerConnectionService';
import { cancelEmptyShuffleMatch } from '../../../services/shuffleTournamentService';
import { storedCs2Settings } from '../tournamentSettings';
import { fullTeamPending, fullTeamState } from '../../../services/walkoverOffers';

/** A match's minutes before auto-start (pure: tested on its own): its tournament's, else the site's; 0: never. */
export function autoStartMinutesFor(tournamentSettings: string | null, site: number): number {
  return storedCs2Settings(tournamentSettings)?.autoStartMinutes ?? site;
}

/** The start the server's clock counts down to (Unix ms); 0: none, or the match is held. Pure. */
export function autoStartAtMs(loadedAt: number, minutes: number, held: boolean): number {
  return held || minutes <= 0 ? 0 : (loadedAt + minutes * 60) * 1000;
}

/** The start time each match's server has (slug -> load and Unix ms). */
const announced = new Map<string, { load: string; atMs: number }>();

/** Tell the match's server when it starts, if that is new to it. A failure is tried on the next tick. */
async function announce(slug: string, load: string, atMs: number): Promise<void> {
  const before = announced.get(slug);
  if (before?.load === load && before.atMs === atMs) return;
  // Never had one: there is no clock to stop.
  if (atMs === 0 && !before) return;
  announced.set(slug, { load, atMs });
  const outcome = await updateMatch(slug, [
    { op: 'set_rules', rules: { auto_start: { at_ms: atMs } } },
  ]).catch((error: Error) => ({ ok: false as const, error: error.message }));
  if (outcome.ok) return;
  if (announced.get(slug)?.atMs === atMs) announced.delete(slug);
  log.debug(`[AUTOSTART] ${slug}: start time not sent: ${outcome.error}`);
}

/**
 * Whether anyone on the match's roster has joined the server. Null when the
 * platform restarted after the match loaded: who joined before that is not
 * known, so the match goes ahead as before.
 */
async function anyoneJoined(slug: string): Promise<boolean | null> {
  const row = await db.queryOneAsync<{ config: string | null; loaded_at: number | null }>(
    'SELECT config, loaded_at FROM matches WHERE slug = ?',
    [slug]
  );
  const startedAt = Math.floor(Date.now() / 1000 - process.uptime());
  if (!row?.loaded_at || startedAt > Number(row.loaded_at)) return null;
  const roster = new Set(row.config?.match(/\b7656\d{13}\b/g) ?? []);
  if (roster.size === 0) return null;
  return [...roster].some((id) => playerConnectionService.connectionOf(slug, id).state !== 'never');
}

const TICK_MS = 5_000;
/** One extra tick at the next start, so a match goes live when its clock says 0:00. */
let dueTimer: ReturnType<typeof setTimeout> | null = null;
const ISSUED_BY: IssuedBy = { userId: 'platform:auto-start', name: 'Auto-start', root: false };

let timer: ReturnType<typeof setInterval> | null = null;
/** Per match load (slug + loaded_at): what was sent already. */
const sent = new Map<
  string,
  { warned60: boolean; warned10: boolean; started: boolean; waiting: boolean }
>();

async function tick(): Promise<void> {
  const { cs2Settings } = await import('../settingsReaders');
  const site = await cs2Settings.getAtAutostartAfterMinutes();
  const rows = await db.queryAsync<{
    slug: string;
    server_id: string;
    loaded_at: number | null;
    settings: string | null;
    type: string | null;
    held: boolean;
  }>(
    `SELECT m.slug, m.server_id, GREATEST(m.loaded_at, COALESCE(m.countdown_from, 0)) AS loaded_at, t.settings, t.type,
            NOT ${notHeldSql('m')} AS held
       FROM matches m LEFT JOIN tournament t ON t.id = m.tournament_id
      WHERE m.status = 'loaded' AND m.server_id IS NOT NULL AND m.loaded_at IS NOT NULL`
  );
  const now = Math.floor(Date.now() / 1000);
  const seen = new Set<string>();
  const open = new Set<string>();
  let nextLeft = Infinity;
  for (const row of rows) {
    const minutes = autoStartMinutesFor(row.settings, site);
    const key = `${row.slug}@${row.loaded_at}`;
    open.add(row.slug);
    void announce(row.slug, key, autoStartAtMs(Number(row.loaded_at), minutes, row.held));
    if (minutes <= 0 || row.held) continue;
    seen.add(key);
    const state = sent.get(key) ?? {
      warned60: false,
      warned10: false,
      started: false,
      waiting: false,
    };
    sent.set(key, state);
    const left = Number(row.loaded_at) + minutes * 60 - now;
    if (left > 0) nextLeft = Math.min(nextLeft, left);
    if (
      left <= 60 &&
      !state.started &&
      row.type !== 'shuffle' &&
      fullTeamPending(await fullTeamState(row.slug).catch(() => null), now)
    ) {
      if (!state.waiting)
        log.info(`[AUTOSTART] ${row.slug}: a team is short, the full-team timer decides`);
      state.waiting = true;
      continue;
    }
    const say = (text: string) =>
      runFleetCommand(row.server_id, 'say', { text, as_admin: true }, ISSUED_BY).catch(
        () => undefined
      );
    if (left <= 0 && !state.started) {
      state.started = true;
      // Nobody from the roster came: no bots-only match. A shuffle calls it
      // off and moves on without them; anything else waits for an admin.
      if ((await anyoneJoined(row.slug)) === false) {
        const cancelled = await cancelEmptyShuffleMatch(row.slug).catch((error: unknown) => {
          log.warn(`[AUTOSTART] ${row.slug}: could not call off the empty match`, {
            error: String(error),
          });
          return false;
        });
        log.info(
          `[AUTOSTART] ${row.slug}: nobody joined in ${minutes} min, ${
            cancelled ? 'called off; the players are out' : 'not started; waiting for an admin'
          }`
        );
        continue;
      }
      const outcome = await runFleetCommand(
        row.server_id,
        'start',
        { knife: true },
        ISSUED_BY
      ).catch((error: unknown) => {
        log.warn(`[AUTOSTART] ${row.slug}: start failed`, { error: String(error) });
        return null;
      });
      log.info(
        `[AUTOSTART] ${row.slug}: ${minutes} min in warmup, started (${outcome?.status ?? 'error'})`
      );
    } else if (left <= 10 && !state.warned10 && !state.started) {
      state.warned10 = true;
      void say('The match starts in 10 seconds, ready or not.');
    } else if (left <= 60 && !state.warned60 && !state.started) {
      state.warned60 = true;
      void say('The match starts in 1 minute, ready or not.');
    }
  }
  for (const key of [...sent.keys()]) if (!seen.has(key)) sent.delete(key);
  for (const slug of [...announced.keys()]) if (!open.has(slug)) announced.delete(slug);
  if (nextLeft * 1000 < TICK_MS && !dueTimer) {
    dueTimer = setTimeout(() => {
      dueTimer = null;
      runTick();
    }, nextLeft * 1000);
    dueTimer.unref?.();
  }
}

function runTick(): void {
  tick().catch((error: unknown) => log.warn('[AUTOSTART] tick failed', { error: String(error) }));
}

export function startAutoStart(): void {
  if (timer) return;
  timer = setInterval(runTick, TICK_MS);
  timer.unref?.();
}

export function stopAutoStart(): void {
  if (timer) clearInterval(timer);
  timer = null;
  if (dueTimer) clearTimeout(dueTimer);
  dueTimer = null;
  sent.clear();
  announced.clear();
}
