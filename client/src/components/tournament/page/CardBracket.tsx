import { createContext, useContext, type ReactNode } from 'react';
import { Box, Typography } from '@mui/material';
import { Link as RouterLink } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { Match } from '../../../types';
import { getMapDisplayName } from '../../../constants/maps';
import { getBracketMatchLabel, getMatchBracket, getRoundLabel } from '../../../utils/matchUtils';
import { tokens, fontDisplay, mono } from '../../../theme/tokens';
import { TeamIdentity, resultInk } from '../ui/draftUi';
import { matchPagePath } from '../../../paths';
import { fmtDayTime } from '../../../utils/time';
import { finalSlugOf } from '../../../utils/finalSeries';

const { color } = tokens;

type Tone = 'live' | 'veto' | 'done' | 'next';

/** The viewer's team: its rows get an orange ring and "You" (live test, 2026-10-15). */
const YourTeam = createContext<string | null>(null);

/** The final, when it has its own series length (settings.finalFormat). */
const FinalSeries = createContext<{ slug: string; bestOf: number } | null>(null);

/**
 * The public Bracket tab's bracket (tournament drafts, board 8): every match
 * as a card with its live state inside, round by round, the rounds joined by
 * bracket lines. A live match says which map and how far in; one in its veto
 * says so; one still to come names where its teams come from. Single
 * elimination puts a third-place match under the final; double elimination
 * shows the upper bracket, the lower bracket, then the grand final.
 */
export function CardBracket({
  yourTeamId = null,
  finalFormat = null,
  ...props
}: {
  matches: Match[];
  tournamentType: string;
  format: string;
  /** The final's own series length (settings.finalFormat), when it has one. */
  finalFormat?: string | null;
  /** The viewer's team, ringed in orange wherever it plays. */
  yourTeamId?: string | null;
}) {
  const finalSlug = finalFormat ? finalSlugOf(props.matches.map((m) => m.slug)) : null;
  const final =
    finalSlug && finalFormat
      ? { slug: finalSlug, bestOf: Number(finalFormat.replace(/\D/g, '')) || 1 }
      : null;
  return (
    <YourTeam.Provider value={yourTeamId}>
      <FinalSeries.Provider value={final}>
        <CardBracketInner {...props} />
      </FinalSeries.Provider>
    </YourTeam.Provider>
  );
}

function CardBracketInner({
  matches,
  tournamentType,
  format,
}: {
  matches: Match[];
  tournamentType: string;
  format: string;
}) {
  const { t } = useTranslation();
  const bestOf = Number(format.replace(/\D/g, '')) || 1;

  const label = (m: Match, rounds: number): string => {
    const de = getBracketMatchLabel(m);
    if (de) return de;
    const roundMatches = matches.filter((x) => x.round === m.round && !getMatchBracket(x));
    const base = getRoundLabel(m.round, rounds);
    return roundMatches.length > 1 ? `${base} ${m.matchNumber}` : base;
  };

  if (tournamentType === 'double_elimination') {
    const upper = matches.filter((m) => getMatchBracket(m) === 'WB');
    const lower = matches.filter((m) => getMatchBracket(m) === 'LB');
    const finals = matches.filter((m) => ['GF', 'GF_RESET'].includes(getMatchBracket(m) ?? ''));
    return (
      <Box data-testid="card-bracket" sx={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <Section
          title={t('bracketCards.upper')}
          matches={upper}
          all={matches}
          label={(m) => label(m, 0)}
          bestOf={bestOf}
        />
        <Section
          title={t('bracketCards.lower')}
          matches={lower}
          all={matches}
          label={(m) => label(m, 0)}
          bestOf={bestOf}
        />
        <Section
          title={t('bracketCards.grandFinal')}
          matches={finals}
          all={matches}
          label={(m) => label(m, 0)}
          bestOf={bestOf}
        />
      </Box>
    );
  }

  const rounds = Math.max(0, ...matches.map((m) => m.round));
  // A third-place match shares the final round with the final.
  const finalRound = matches
    .filter((m) => m.round === rounds)
    .sort((a, b) => a.matchNumber - b.matchNumber);
  const third = finalRound.length > 1 ? finalRound.slice(1) : [];
  const main = matches.filter((m) => !third.includes(m));
  return (
    <Box data-testid="card-bracket">
      <Rounds
        matches={main}
        all={matches}
        label={(m) => label(m, rounds)}
        bestOf={bestOf}
        extra={
          third.length > 0 ? (
            <Box sx={{ mt: 3 }}>
              {third.map((m) => (
                <MatchCard
                  key={m.id}
                  match={m}
                  all={matches}
                  heading={t('bracketCards.thirdPlace')}
                  bestOf={bestOf}
                  muted
                />
              ))}
            </Box>
          ) : null
        }
      />
    </Box>
  );
}

function Section({
  title,
  matches,
  all,
  label,
  bestOf,
}: {
  title: string;
  matches: Match[];
  all: Match[];
  label: (m: Match) => string;
  bestOf: number;
}) {
  if (matches.length === 0) return null;
  return (
    <Box component="section" aria-label={title}>
      <Typography
        component="h3"
        sx={{ fontFamily: fontDisplay, fontWeight: 600, fontSize: '1.0625rem', mb: 1.5 }}
      >
        {title}
      </Typography>
      <Rounds matches={matches} all={all} label={label} bestOf={bestOf} />
    </Box>
  );
}

/** Columns of rounds; each pair of matches feeding one is joined by a bracket line. */
function Rounds({
  matches,
  all,
  label,
  bestOf,
  extra,
}: {
  matches: Match[];
  all: Match[];
  label: (m: Match) => string;
  bestOf: number;
  extra?: ReactNode;
}) {
  const { t } = useTranslation();
  const roundNumbers = [...new Set(matches.map((m) => m.round))].sort((a, b) => a - b);
  return (
    <Box sx={{ overflowX: 'auto', pb: 1 }}>
      <Box sx={{ display: 'flex', alignItems: 'stretch', gap: 0, minWidth: 'min-content' }}>
        {roundNumbers.map((round, index) => {
          const inRound = matches
            .filter((m) => m.round === round)
            .sort((a, b) => a.matchNumber - b.matchNumber);
          const last = index === roundNumbers.length - 1;
          const liveCount = inRound.filter((m) => toneOf(m) === 'live').length;
          const doneCount = inRound.filter((m) => m.status === 'completed').length;
          // Double elimination: the section says upper or lower, the column its round.
          const columnTitle =
            inRound[0] && ['WB', 'LB'].includes(getMatchBracket(inRound[0]) ?? '')
              ? t('liveOverview.round', { n: round })
              : roundTitle(inRound[0], label);
          return (
            <Box key={round} sx={{ display: 'flex', alignItems: 'stretch' }}>
              <Box sx={{ width: 260, display: 'flex', flexDirection: 'column', gap: 1.5 }}>
                <Box
                  sx={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'baseline',
                    gap: 1,
                    fontSize: '0.8125rem',
                  }}
                >
                  <Typography
                    component="h4"
                    sx={{
                      m: 0,
                      fontSize: 'inherit',
                      fontWeight: 700,
                      textTransform: 'uppercase',
                      letterSpacing: '0.06em',
                      color: liveCount
                        ? color.live
                        : doneCount === inRound.length
                          ? color.muted
                          : color.ink,
                    }}
                  >
                    {columnTitle}
                  </Typography>
                  <Typography component="span" sx={{ fontSize: 'inherit', color: color.muted }}>
                    {liveCount
                      ? t('bracketCards.liveCount', { count: liveCount })
                      : doneCount === inRound.length
                        ? t('bracketCards.done')
                        : t('bracketCards.matchCount', { count: inRound.length })}
                  </Typography>
                </Box>
                <Box
                  sx={{
                    flex: 1,
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'space-around',
                    gap: 1.5,
                  }}
                >
                  {inRound.map((m) => (
                    <MatchCard key={m.id} match={m} all={all} heading={label(m)} bestOf={bestOf} />
                  ))}
                  {last ? extra : null}
                </Box>
              </Box>
              {!last && (
                <Box
                  aria-hidden
                  sx={{
                    width: 28,
                    pt: 4,
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'space-around',
                  }}
                >
                  {Array.from({ length: Math.max(1, Math.ceil(inRound.length / 2)) }, (_, i) => (
                    <Box
                      key={i}
                      sx={{
                        flex: 1,
                        display: 'flex',
                        flexDirection: 'column',
                        justifyContent: 'center',
                      }}
                    >
                      <Box
                        sx={{
                          height: inRound.length > 1 ? '50%' : 0,
                          width: 14,
                          border: `2px solid ${color.rule}`,
                          borderLeft: 'none',
                          borderRadius: '0 12px 12px 0',
                          borderTopWidth: inRound.length > 1 ? 2 : 0,
                        }}
                      />
                    </Box>
                  ))}
                </Box>
              )}
            </Box>
          );
        })}
      </Box>
    </Box>
  );
}

function toneOf(m: Match): Tone {
  if (m.status === 'live' || m.status === 'loaded') return 'live';
  if (m.vetoing) return 'veto';
  if (m.status === 'completed') return 'done';
  return 'next';
}

/** One match: what stage it is, the two teams with the series score, and what it is doing now. */
function MatchCard({
  match,
  all,
  heading,
  bestOf,
  muted = false,
}: {
  match: Match;
  all: Match[];
  heading: string;
  bestOf: number;
  muted?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const yourTeamId = useContext(YourTeam);
  const final = useContext(FinalSeries);
  // The final can be longer than the rest (settings.finalFormat).
  const series = final && match.slug === final.slug ? final.bestOf : bestOf;
  const tone = toneOf(match);
  const mine = !!yourTeamId && (match.team1?.id === yourTeamId || match.team2?.id === yourTeamId);
  // The whole card is ringed (the drafts): your team's match orange, a live one green.
  const toneColor = mine
    ? color.accent
    : tone === 'live'
      ? color.live
      : tone === 'veto'
        ? color.accent
        : 'transparent';
  const feeders = all
    .filter((m) => m.nextMatchId === match.id)
    .sort((a, b) => a.matchNumber - b.matchNumber);
  const winnerId = match.winner?.id;
  const linked = !!match.slug && !!match.team1 && !!match.team2;
  const statusText =
    tone === 'live'
      ? t('bracketCards.live')
      : tone === 'veto'
        ? t('bracketCards.veto')
        : tone === 'done'
          ? t('bracketCards.done')
          : '';

  const footer =
    tone === 'live'
      ? [
          match.currentMap ? getMapDisplayName(match.currentMap).toUpperCase() : null,
          typeof match.team1MapScore === 'number' && typeof match.team2MapScore === 'number'
            ? `${match.team1MapScore}–${match.team2MapScore}`
            : null,
          series > 1 && typeof match.mapNumber === 'number'
            ? t('bracketCards.mapOf', { n: match.mapNumber + 1, total: series })
            : null,
        ]
          .filter(Boolean)
          .join(' · ')
      : tone === 'veto'
        ? t('bracketCards.banning')
        : tone === 'done'
          ? (match.mapResults ?? [])
              .map((r) =>
                `${r.mapName ? getMapDisplayName(r.mapName) : ''} ${r.team1Score}–${r.team2Score}`.trim()
              )
              .join(' · ')
          : // Upcoming: its start time when it has one (Manage › Schedule).
            [
              t('bracketCards.bestOf', { count: series }),
              match.startsAt ? fmtDayTime(match.startsAt, i18n.language) : null,
            ]
              .filter(Boolean)
              .join(' · ');

  const row = (team: Match['team1'], score: number | undefined, slot: 0 | 1) => {
    const from = feeders[slot];
    // Your team's name in orange; who won shows in the score (draftUi resultInk).
    const {
      won,
      yours,
      name: ink,
      score: scoreInk,
    } = resultInk({ teamId: team?.id, winnerId, yourTeamId });
    return (
      <Box
        data-your-team={yours ? 'true' : undefined}
        sx={{
          display: 'grid',
          gridTemplateColumns: 'minmax(0, 1fr) auto',
          alignItems: 'center',
          gap: 1,
          px: 1.5,
          py: 1,
          borderTop: slot === 1 ? `1px solid ${color.rule}` : 'none',
        }}
      >
        {team ? (
          <>
            <TeamIdentity
              team={{ id: team.id, name: team.name, tag: team.tag }}
              yours={yours}
              link={false}
              nameSx={{ color: ink, fontWeight: won || yours ? 700 : 500 }}
            />
            <Typography
              component="span"
              sx={{ ...mono, color: scoreInk, fontWeight: won ? 700 : 500 }}
            >
              {typeof score === 'number' && (tone !== 'next' || score > 0) ? score : ''}
            </Typography>
          </>
        ) : (
          <Typography sx={{ color: color.muted, fontSize: '0.875rem' }}>
            {from
              ? t(muted ? 'bracketCards.loserOf' : 'bracketCards.winnerOf', {
                  match: shortLabel(from, all),
                })
              : t('bracketCards.tbd')}
          </Typography>
        )}
      </Box>
    );
  };

  return (
    <Box
      sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}
      data-testid={`card-bracket-match-${match.id}`}
      data-tone={tone}
    >
      {(muted || tone === 'live' || tone === 'veto') && (
        <Typography
          sx={{
            fontSize: '0.75rem',
            fontWeight: 600,
            color: tone === 'live' ? color.live : tone === 'veto' ? color.accent : color.muted,
            textTransform: 'uppercase',
            letterSpacing: '0.06em',
            display: 'flex',
            alignItems: 'center',
            gap: 0.75,
          }}
        >
          {tone === 'live' && (
            <Box
              component="span"
              sx={{ width: 7, height: 7, borderRadius: '50%', bgcolor: color.live }}
            />
          )}
          {muted ? heading : null}
          {muted && statusText ? ' · ' : null}
          {statusText}
        </Typography>
      )}
      {/* A match with both teams opens its own page. */}
      <Box
        {...(linked
          ? {
              component: RouterLink,
              to: matchPagePath(match.slug),
              'aria-label': t('bracketCards.open', { a: match.team1!.name, b: match.team2!.name }),
            }
          : {})}
        sx={{
          display: 'block',
          color: color.ink,
          textDecoration: 'none',
          borderRadius: '12px',
          bgcolor: color.paper2,
          border: `2px solid ${toneColor}`,
          overflow: 'hidden',
          ...(linked && {
            transition: 'background-color 150ms',
            '&:hover': { bgcolor: color.paper3 },
            '&:focus-visible': { outline: `2px solid ${color.accent}`, outlineOffset: 2 },
          }),
        }}
      >
        {row(match.team1, match.team1SeriesScore ?? match.team1Score, 0)}
        {row(match.team2, match.team2SeriesScore ?? match.team2Score, 1)}
        {footer && (tone === 'live' || tone === 'veto') && (
          <Typography
            sx={{
              ...mono,
              px: 1.75,
              py: 1,
              borderTop: `1px solid ${color.rule}`,
              fontSize: '0.75rem',
              color: color.muted,
              textTransform: 'uppercase',
            }}
          >
            {footer}
          </Typography>
        )}
      </Box>
    </Box>
  );
}

/** "Semi-final 1", for "Winner of …" on a slot still to be decided. */
function shortLabel(match: Match, all: Match[]): string {
  const de = getBracketMatchLabel(match);
  if (de) return de;
  const rounds = Math.max(0, ...all.map((m) => m.round));
  const sameRound = all.filter((m) => m.round === match.round);
  const base = getRoundLabel(match.round, rounds);
  return sameRound.length > 1 ? `${base} ${match.matchNumber}` : base;
}

/** A round's column title: "Quarter-finals" for a round of several, the match's own label for one. */
function roundTitle(first: Match | undefined, label: (m: Match) => string): string {
  if (!first) return '';
  return label(first).replace(/\s\d+$/, '');
}
