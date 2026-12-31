/**
 * The signed-in player's matchmaking state (GET /api/matchmaking/me), shared
 * by every component that shows it: the Play page, the queue bar, the accept
 * dialog and the nav link.
 *
 * Live: one socket for the whole app joins the player's room
 * (`player:subscribe`), and every `mm:changed` reads /me again at once. A
 * poll stays as the fallback: every 5 s while searching or answering, every
 * 10 s with a match on, every 30 s while idle, and every minute while matchmaking is not available to
 * this player, so turning it on shows up without a reload.
 */
import { useEffect, useSyncExternalStore } from 'react';
import { currentSocket, listenShared, type SocketHandler } from '../../utils/sharedSocket';
import { apiErrorMessage } from '../../utils/api';
import type { Untrusted } from '../../utils/untrusted';

export interface MatchmakingMe {
  party: {
    id: string;
    leader: string;
    mode: string;
    inviteCode: string;
    members: string[];
    /** The members with names and avatars (older APIs: missing). */
    people?: Array<{ id: string; name: string; avatarUrl: string | null }>;
    /** Players invited who have not answered yet (older APIs: missing). */
    invited?: Array<{ id: string; name: string; avatarUrl: string | null }>;
  } | null;
  /** Party members (or the viewer) playing in a running tournament: nobody in it can search (older APIs: missing). */
  inTournament?: Array<{ id: string; name: string; tournament: string }>;
  /** Party members (or the viewer) not set up for the game yet; searching waits for them (older APIs: missing). */
  notReady?: Array<{ id: string; name: string; missing: 'game' | 'account' }>;
  /** Open invites to the viewer from other parties, newest first (older APIs: missing). */
  invites?: Array<{
    partyId: string;
    from: { id: string; name: string; avatarUrl: string | null };
    mode: string;
    size: number;
  }>;
  /** botFill: bots take the empty seats (an unrated game). */
  queue: { mode: string; queuedAt: number; status: string; botFill?: boolean } | null;
  /** Players searching right now, per mode. */
  queueCounts?: Record<string, number>;
  /** Players in a matchmaking match still being played, per mode. */
  matchCounts?: Record<string, number>;
  /** Signed-in players with the site open (older APIs: missing). */
  online?: number;
  /** Typical seconds to a match found, per mode; null with too little history. */
  waitSeconds?: Record<string, number | null>;
  /** Rounds per half and the map pool's name per mode (null pool = the default). */
  modeRules?: Record<string, { maxRounds: number; pool: string | null }>;
  /** How the rating window widens while searching (display Elo; older APIs: missing). */
  searchWindow?: {
    start: number;
    step: number;
    everySeconds: number;
    cap: number;
    uncappedAfterSeconds: number | null;
  };
  lobby: {
    id: string;
    /** Older APIs: missing. */
    mode?: string;
    status: string;
    acceptDeadline: number;
    matchSlug: string | null;
    map: string | null;
    accepted: number;
    total: number;
    youAccepted: boolean;
    team: number;
    /** Where the match is once everyone accepted (older APIs: missing). */
    match?: LobbyMatch | null;
  } | null;
  cooldownUntil: number | null;
  /** 5v5 matchmaking rating (display Elo), once the player has played. */
  rating: { elo: number; games: number; wins: number } | null;
  /** The modes players can search on this site (5v5; 1v1 when an admin turned it on). */
  modes?: string[];
  /** Seconds to accept a found match (an admin setting). Older APIs: missing. */
  acceptSeconds?: number;
  /** A rematch someone asked for after the player's last match (`room`); null when none (older APIs: missing). */
  rematch?: (RematchView & { room: string }) | null;
}

/** A found match on its way: the map vote, a server starting, a server to join, or live. */
export interface LobbyMatch {
  phase: 'vote' | 'server' | 'join' | 'live';
  /** In the vote: whether your team is up, and to do what. */
  yourTurn: boolean | null;
  action: 'ban' | 'pick' | 'side_pick' | null;
  /** Live: rounds won by your team and the other one. */
  own: number | null;
  other: number | null;
}

/** A finished match's rematch as one of its players sees it. */
export interface RematchView {
  /** Votes are still taken, until `deadline` (epoch seconds). */
  open: boolean;
  deadline: number | null;
  /** The team whose player asked first; null until someone said yes. */
  offerTeam: number | null;
  /** The viewer's team. */
  team: number;
  teams: Array<{ team: number; yes: number; no: number; total: number }>;
  yes: number;
  total: number;
  you: 'yes' | 'no' | null;
  declined: boolean;
  /** The new match's room once both teams said yes. */
  lobbyId: string | null;
}

interface State {
  /** null = not known yet. */
  available: boolean | null;
  me: MatchmakingMe | null;
  /** Server time minus local time, seconds; for countdowns. */
  skew: number;
}

let state: State = { available: null, me: null, skew: 0 };
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | null = null;
let users = 0;
/** Stops this store's handlers on the page's shared socket. */
let stopSocket: (() => void) | null = null;

function openSocket() {
  if (stopSocket) return;
  const handlers: SocketHandler[] = [];
  const on = (event: string, fn: SocketHandler[1]) => handlers.push([event, fn]);
  // Rooms don't survive a reconnect: ask again on every connect, and read
  // the state in case something changed while disconnected.
  on('connect', () => {
    currentSocket().emit('player:subscribe');
    void refreshMatchmaking();
  });
  on('mm:changed', () => void refreshMatchmaking());
  // Your own match moved on (a ban, a server, the score): the match bar says so.
  const own = (slug: Untrusted) => {
    if (slug && slug === state.me?.lobby?.matchSlug) void refreshMatchmaking();
  };
  on('veto:update', (e: Untrusted) => own((e as { matchSlug?: Untrusted } | null)?.matchSlug));
  on('match:update', (e: Untrusted) => own((e as { slug?: Untrusted } | null)?.slug));
  stopSocket = listenShared(handlers);
}

function closeSocket() {
  stopSocket?.();
  stopSocket = null;
}

function emit(next: State) {
  state = next;
  listeners.forEach((l) => l());
}

function nextDelay(): number {
  if (!state.available) return 60_000;
  const me = state.me;
  if (me?.queue || me?.lobby?.status === 'accepting' || me?.rematch?.open) return 5_000;
  return me?.lobby ? 10_000 : 30_000;
}

/** Fetch now; reschedule the next poll. */
export async function refreshMatchmaking(): Promise<void> {
  if (timer) clearTimeout(timer);
  timer = null;
  try {
    const res = await fetch('/api/matchmaking/me', { credentials: 'same-origin' });
    if (res.ok) {
      const body = (await res.json()) as MatchmakingMe;
      const date = Date.parse(res.headers.get('date') ?? '');
      const skew = Number.isFinite(date) ? Math.round((date - Date.now()) / 1000) : 0;
      emit({ available: true, me: body, skew });
      // Live updates only for a viewer matchmaking is available to: the nav
      // uses this store on every page, for everyone.
      if (users > 0) openSocket();
    } else {
      emit({ available: false, me: null, skew: 0 });
      closeSocket();
    }
  } catch {
    // Network blip: keep what we had.
  }
  if (users > 0) timer = setTimeout(() => void refreshMatchmaking(), nextDelay());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The shared state; the first component that uses it starts the poll. */
export function useMatchmaking(): State {
  useEffect(() => {
    users += 1;
    if (users === 1) void refreshMatchmaking();
    return () => {
      users -= 1;
      if (users === 0) {
        if (timer) clearTimeout(timer);
        timer = null;
        closeSocket();
      }
    };
  }, []);
  return useSyncExternalStore(subscribe, () => state);
}

/** A matchmaking write: same-site JSON (every write route requires a JSON body). */
export async function matchmakingAction<T = Untrusted>(
  method: 'POST' | 'PUT' | 'DELETE',
  path: string,
  body: Untrusted = {}
): Promise<T> {
  const res = await fetch(`/api/matchmaking${path}`, {
    method,
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(apiErrorMessage(new Error(text), `Request failed (${res.status})`));
  void refreshMatchmaking();
  return (text ? JSON.parse(text) : {}) as T;
}

/** Seconds from now (server clock) until an epoch-seconds time. */
export function secondsUntil(epoch: number, skew: number): number {
  return Math.max(0, Math.ceil(epoch - (Date.now() / 1000 + skew)));
}

/** Players per team in `mode` ('5v5' → 5); the most a party can bring to it. */
export function teamSizeOf(mode: string): number {
  const m = /^(\d+)v\d+$/.exec(mode);
  return m ? Number(m[1]) : 5;
}

/** Players a match of `mode` needs ('5v5' → 10, '2v2' → 4, '1v1' → 2). */
export function playersFor(mode: string): number {
  const m = /^(\d+)v(\d+)$/.exec(mode);
  return m ? Number(m[1]) + Number(m[2]) : 10;
}

/**
 * The rating window (± display Elo) after `waited` seconds in the queue, as
 * the server's matchmaking/rules.ts searchWindow widens it; null = any rating.
 */
export function searchWindowElo(
  waited: number,
  w: NonNullable<MatchmakingMe['searchWindow']>
): number | null {
  if (w.uncappedAfterSeconds !== null && waited >= w.uncappedAfterSeconds) return null;
  return Math.min(w.cap, w.start + Math.floor(Math.max(0, waited) / w.everySeconds) * w.step);
}
