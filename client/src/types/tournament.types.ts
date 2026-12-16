/**
 * Tournament-related types
 */

import type { Untrusted } from '../utils/untrusted';
export interface Tournament {
  id: number;
  name: string;
  /** Game integration that owns it (API `game`, 'cs2' today). */
  game?: string;
  type:
    'single_elimination' | 'double_elimination' | 'round_robin' | 'swiss' | 'shuffle' | 'groups';
  format: 'bo1' | 'bo3' | 'bo5';
  /** As the API's TournamentStatus: 'cancelled' is an admin ending it early (scheduler). */
  status: 'setup' | 'ready' | 'in_progress' | 'completed' | 'cancelled';
  maps: string[];
  // For shuffle tournaments, mapSequence defines the map per round.
  // For non-shuffle, it will usually be undefined and we fall back to maps.
  mapSequence?: string[];
  teamIds: string[];
  teams?: Array<{
    id: string;
    name: string;
    tag?: string;
  }>;
  settings?: TournamentSettings;
  created_at?: number;
  updated_at?: number;
  started_at?: number | null;
  completed_at?: number | null;
  /** Archived: a new tournament replaced it; it keeps its results at its id. */
  archived_at?: number | null;
  // Shuffle tournament specific fields
  teamSize?: number;
  maxRounds?: number;
  overtimeMode?: 'enabled' | 'disabled';
  overtimeSegments?: number;
  eloTemplateId?: string;
  /**
   * Champion once completed. Null for shuffle tournaments, and for round robin
   * / swiss when the top spot is shared.
   */
  winner?: { id: string; name: string; tag?: string } | null;
  /** The page banner (`/api/tournament/1/banner?v=…`), or null without one. */
  bannerUrl?: string | null;
}

export interface TournamentSettings {
  matchFormat: string;
  thirdPlaceMatch: boolean;
  autoAdvance: boolean;
  checkInRequired: boolean;
  seedingMethod: 'seeded' | 'random';
  grandFinalMode?: 'none' | 'simple' | 'double';
  /** The final's own series length; unset or null plays it like the rest. */
  finalFormat?: 'bo1' | 'bo3' | 'bo5' | null;
  // Optional global round/OT hints stored with templates
  maxRounds?: number;
  overtimeMode?: 'enabled' | 'disabled';
  overtimeSegments?: number;
  /** Custom veto step order, keyed by series format. Presence implies a non-default veto. */
  customVetoOrder?: Record<string, Untrusted>;

  // Organizer-written event page content (public "Overview" tab). All
  // optional; a page section hides when its data is empty.
  description?: string;
  location?: string;
  /** Who runs it, shown in the page header. */
  organizer?: string;
  rules?: string[];
  rulebookUrl?: string;
  prizes?: EventPagePrize[];
  schedule?: EventPageScheduleItem[];
  /** When the tournament starts (ISO 8601): shown with a countdown; reminders go out before it. */
  startsAt?: string;
  /** Start the tournament at startsAt by itself. */
  autoStart?: boolean;
  /** Minutes before startsAt that players are reminded (default 60, 30, 5). */
  startReminders?: number[];

  // Sign-up and check-in (tournament sign-up). Times are ISO 8601.
  registrationOpen?: boolean;
  registrationClosesAt?: string;
  /** Team spots; sign-up stops once this many teams are in. */
  maxTeams?: number | null;
  checkInOpensAt?: string;
  checkInClosesAt?: string;
  /** Check-in opens this many minutes before startsAt and closes at it (0: none). */
  checkInMinutes?: number;
  /** The owner or a captain may check in their teammates (default true). */
  captainCheckIn?: boolean;
  /** Minutes a team has to be complete on the server before a walkover (default 10, 0: none). */
  fullTeamMinutes?: number;
  /** Starters check in again before each match. */
  checkInEachMatch?: boolean;
  /** Sign-up stays closed until then (ISO). */
  registrationOpensAt?: string;
  /** Virtual skin rewards for the top three; on unless turned off here. */
}

export interface EventPagePrize {
  place: string;
  prize: string;
}

export interface EventPageScheduleItem {
  /** ISO 8601 datetime string. */
  at: string;
  label: string;
  /** Client-derived items only (the check-in window): when it ends, and what it is. */
  end?: string;
  kind?: 'checkin';
}

/** Swiss standings row from the API, in the order the round pairing uses. */
export interface SwissStanding {
  rank: number;
  teamId: string;
  wins: number;
  losses: number;
  buchholz: number;
  roundDiff: number;
  byes: number;
}

/** Round robin standings from the server: wins, head-to-head, round difference, rounds won, seed. */
export interface RoundRobinStanding {
  rank: number;
  teamId: string;
  wins: number;
  losses: number;
  roundDiff: number;
  roundsWon: number;
}

export interface BracketData {
  tournament: Tournament;
  matches: Untrusted[]; // Avoid circular dependency, use Match type in actual usage
  totalRounds: number;
  swissStandings?: SwissStanding[];
  roundRobinStandings?: RoundRobinStanding[];
}

export interface TournamentTemplate {
  id: number;
  name: string;
  description?: string;
  type:
    'single_elimination' | 'double_elimination' | 'round_robin' | 'swiss' | 'shuffle' | 'groups';
  format: 'bo1' | 'bo3' | 'bo5';
  /** A built-in template's card facts, from its game module; saved ones have none. */
  facts?: string[];
  /** A built-in template's rules for players and rulebook link (Name and day). */
  eventPage?: { rules: string[]; rulebookUrl: string };
  mapPoolId?: number | null;
  maps: string[];
  teamIds?: string[];
  settings: TournamentSettings;
  createdAt: number;
  updatedAt: number;
}
