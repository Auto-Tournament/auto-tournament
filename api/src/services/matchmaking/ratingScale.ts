/**
 * The scale matchmaking ratings are shown on (Settings -> Matchmaking). The tournament rating keeps
 * its own (utils/ratingMath). Ratings are stored as OpenSkill mu and sigma, so matching works the
 * same on both scales; the scale decides the numbers players see and where a new player starts.
 *
 * - `standard`: 1500 for a new player, 200 points per mu.
 * - `premier`: made for CS2 Premier ratings. A player starts with the number typed as their
 *   tournament rating, others at 10,000. Everyone starts equally certain, so two players with the
 *   same number are equally strong to the matching.
 */
import {
  DEFAULT_SIGMA,
  ELO_OFFSET,
  ELO_SCALE,
  MAX_DISPLAY_ELO,
  MIN_DISPLAY_ELO,
} from '../../utils/ratingMath';
import type { Untrusted } from '../../utils/untrusted';

export type RatingScale = 'standard' | 'premier';
export const RATING_SCALES: RatingScale[] = ['standard', 'premier'];

export interface Skill {
  mu: number;
  sigma: number;
}

/** What a player's tournament rating says about where they start. */
export interface TournamentStanding extends Skill {
  elo: number;
  matchCount: number;
  /** The rating they were added or imported with. */
  startingElo: number;
}

const SCALES: Record<RatingScale, { offset: number; perMu: number }> = {
  standard: { offset: ELO_OFFSET, perMu: ELO_SCALE },
  premier: { offset: 10000, perMu: 700 },
};

/** A first matchmaking game starts this uncertain at least, so it settles fast. */
const SEED_SIGMA = 6.5;
/** Premier: everyone starts here, and no one is less certain. */
const PREMIER_SIGMA = 4;
const DEFAULT_MU = 25;
/** The mu of a new player on the Premier scale: shown as its offset. */
const PREMIER_MU = 3 * PREMIER_SIGMA;

export function parseRatingScale(raw: Untrusted): RatingScale {
  return raw === 'premier' ? 'premier' : 'standard';
}

/** Rating points per mu on a scale (the search window's settings are in points). */
export function pointsPerMu(scale: RatingScale): number {
  return SCALES[scale].perMu;
}

function points(skill: Skill, scale: RatingScale): number {
  const { offset, perMu } = SCALES[scale];
  return (skill.mu - 3 * skill.sigma) * perMu + offset;
}

/** The rating shown for a skill. */
export function displayRating(skill: Skill, scale: RatingScale): number {
  const n = Math.round(points(skill, scale));
  if (!Number.isFinite(n)) return SCALES[scale].offset;
  return Math.min(MAX_DISPLAY_ELO, Math.max(MIN_DISPLAY_ELO, n));
}

/** The skill that shows as `rating` on a scale, at a given certainty. */
export function skillAt(rating: number, scale: RatingScale, sigma: number): Skill {
  const { offset, perMu } = SCALES[scale];
  return { mu: (rating - offset) / perMu + 3 * sigma, sigma };
}

/** The certainty of a rating an admin types in. */
export function typedSigma(scale: RatingScale): number {
  return scale === 'premier' ? PREMIER_SIGMA : SEED_SIGMA;
}

/**
 * Whether a tournament rating is a number someone typed or imported (a Premier rating), not one
 * that grew from 1500 through matches.
 */
export function isTypedRating(t: Omit<TournamentStanding, keyof Skill>): boolean {
  return (
    t.elo > 5000 || t.startingElo !== ELO_OFFSET || (t.matchCount === 0 && t.elo !== ELO_OFFSET)
  );
}

/** Where a player without a matchmaking rating starts, from their tournament rating. */
export function seedSkill(t: TournamentStanding | undefined, scale: RatingScale): Skill {
  if (scale === 'standard') {
    return {
      mu: t?.mu ?? DEFAULT_MU,
      sigma: Math.max(SEED_SIGMA, t?.sigma ?? DEFAULT_SIGMA),
    };
  }
  if (!t) return { mu: PREMIER_MU, sigma: PREMIER_SIGMA };
  if (isTypedRating(t)) return skillAt(t.elo, scale, PREMIER_SIGMA);
  return { mu: t.mu - DEFAULT_MU + PREMIER_MU, sigma: PREMIER_SIGMA };
}

/** Up to here a rating is as certain on both scales. */
const SETTLED_SIGMA = 3;
const SIGMA_STRETCH = (DEFAULT_SIGMA - SETTLED_SIGMA) / (PREMIER_SIGMA - SETTLED_SIGMA);

/**
 * A certainty moved to the other scale: a new player's on one is a new player's on the other, and
 * a settled one stays. Nothing is lost, so switching back gives the same ratings again.
 */
function convertSigma(sigma: number, to: RatingScale): number {
  if (sigma <= SETTLED_SIGMA) return sigma;
  const over = sigma - SETTLED_SIGMA;
  return SETTLED_SIGMA + (to === 'premier' ? over / SIGMA_STRETCH : over * SIGMA_STRETCH);
}

/**
 * A stored rating moved to the other scale. `keepNumber`: the player keeps the number they see
 * (it is a Premier rating); otherwise they keep their strength, and the number changes.
 */
export function convertSkill(
  skill: Skill,
  from: RatingScale,
  to: RatingScale,
  keepNumber: boolean
): Skill {
  if (from === to) return skill;
  const sigma = convertSigma(skill.sigma, to);
  if (keepNumber) return skillAt(points(skill, from), to, sigma);
  const shift = DEFAULT_MU - PREMIER_MU;
  return { mu: to === 'premier' ? skill.mu - shift : skill.mu + shift, sigma };
}
