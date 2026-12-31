/**
 * The way back to a match found in matchmaking, while it is played: the panel
 * on Play (in place of the modes and Find match) and the bar at the bottom of
 * every other page. Both say where the match is: the map vote, a server on
 * its way, a server players can join, or live with the score.
 */
import { Box, Button, Typography } from '@mui/material';
import type { TFunction } from 'i18next';
import { Link as RouterLink, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Panel } from '../common/ui';
import { getMapDisplayName } from '../../constants/maps';
import { matchPagePath, paths, playLobbyPath } from '../../paths';
import { fontDisplay, radii, textSize, tokens } from '../../theme/tokens';
import type { MatchmakingMe } from './matchmakingStore';

const { color } = tokens;

type Lobby = NonNullable<MatchmakingMe['lobby']>;

/** What a ready lobby's match says about itself. `line` is null when there is nothing to add. */
export function lobbyMatchText(lobby: Lobby, t: TFunction) {
  const match = lobby.match ?? null;
  const phase = match?.phase ?? 'server';
  const map = lobby.map ? getMapDisplayName(lobby.map) : null;
  const score =
    phase === 'live' && match && match.own !== null && match.other !== null
      ? t('matchmaking.match.score', { own: match.own, other: match.other })
      : null;
  let short: string | null = map;
  let line: string | null = map ? t('matchmaking.match.mapIs', { map }) : null;
  if (phase === 'vote') {
    short =
      match?.action && match.yourTurn !== null
        ? t(`matchmaking.match.turn.${match.action}.${match.yourTurn ? 'own' : 'other'}`)
        : null;
    line = short;
  } else if (score) {
    short = map ? t('matchmaking.match.mapScore', { map, score }) : score;
    line = short;
  }
  return {
    phase,
    title: t(`matchmaking.match.phase.${phase}`),
    /** For the bar: "Mirage". */
    short,
    /** For the panel, a sentence: "The map is Mirage." */
    line: line ? t('matchmaking.match.sentence', { text: line }) : null,
  };
}

/** On Play: the match you are in, instead of the modes and Find match. */
export function MatchInProgressPanel({ lobby }: { lobby: Lobby }) {
  const { t } = useTranslation();
  const { title, line, phase } = lobbyMatchText(lobby, t);
  const mode = lobby.mode ?? '5v5';
  return (
    <Panel
      component="section"
      aria-labelledby="mm-match-title"
      data-testid="mm-match-panel"
      data-phase={phase}
      sx={{
        p: { xs: 3, md: 5 },
        display: 'flex',
        flexDirection: 'column',
        gap: 3,
        border: `1px solid ${color.accent}`,
      }}
    >
      <Box role="status">
        <Typography sx={{ color: color.ink2 }}>
          {t('matchmaking.match.modeLine', {
            title: t(`matchmaking.play.modeTitle.${mode}`, { defaultValue: mode }),
            mode,
          })}
        </Typography>
        <Typography
          id="mm-match-title"
          component="h2"
          sx={{
            mt: 0.5,
            mb: 1,
            fontFamily: fontDisplay,
            fontWeight: 700,
            fontSize: { xs: '1.75rem', md: '2.5rem' },
            lineHeight: 1.15,
            overflowWrap: 'anywhere',
          }}
        >
          {title}
        </Typography>
        {line && <Typography sx={{ color: color.ink2 }}>{line}</Typography>}
      </Box>
      <Button
        component={RouterLink}
        to={playLobbyPath(lobby.id)}
        variant="contained"
        data-testid="mm-match-back"
        sx={{
          minHeight: 72,
          borderRadius: radii.pill,
          fontFamily: fontDisplay,
          fontSize: '1.375rem',
          fontWeight: 700,
          textAlign: 'center',
        }}
      >
        {t('matchmaking.play.backToMatch')}
      </Button>
      <Typography sx={{ fontSize: textSize.sm, color: color.ink2 }}>
        {t('matchmaking.match.searchAfter')}
      </Typography>
    </Panel>
  );
}

/** Whether a page has the bar: a match is on, and it is not Play or the match's own page. */
export function hasMatchBar(lobby: Lobby | null | undefined, pathname: string): lobby is Lobby {
  if (lobby?.status !== 'ready') return false;
  const here = pathname.replace(/\/+$/, '');
  return (
    here !== paths.play &&
    here !== playLobbyPath(lobby.id) &&
    !(lobby.matchSlug && here === matchPagePath(lobby.matchSlug))
  );
}

/** At the bottom of every page but Play and the match's own, where the search bar sits. */
export function MatchBar({ lobby }: { lobby: Lobby }) {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  if (!hasMatchBar(lobby, pathname)) return null;
  const { title, short, phase } = lobbyMatchText(lobby, t);
  const ready = phase === 'live' || phase === 'join';
  return (
    <Box
      role="status"
      data-testid="mm-match-bar"
      data-phase={phase}
      sx={(theme) => ({
        position: 'fixed',
        left: '50%',
        bottom: 16,
        transform: 'translateX(-50%)',
        zIndex: theme.zIndex.snackbar - 1,
        display: 'flex',
        alignItems: 'center',
        gap: 2,
        pl: 2.5,
        pr: 1.75,
        py: 1.5,
        bgcolor: color.navGlass,
        backdropFilter: 'blur(14px)',
        border: `1px solid ${color.accent}`,
        borderRadius: '22px',
        width: 'min(560px, calc(100vw - 32px))',
        boxSizing: 'border-box',
      })}
    >
      <Box
        aria-hidden
        sx={{
          width: 10,
          height: 10,
          borderRadius: '50%',
          flex: 'none',
          bgcolor: ready ? color.live : color.warning,
        }}
      />
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography sx={{ fontWeight: 600, lineHeight: 1.3 }}>{title}</Typography>
        {short && (
          <Typography sx={{ fontSize: textSize.sm, color: color.ink2 }}>{short}</Typography>
        )}
      </Box>
      <Button
        component={RouterLink}
        to={playLobbyPath(lobby.id)}
        variant="contained"
        data-testid="mm-match-bar-back"
        sx={{
          flex: 'none',
          maxWidth: '50%',
          minHeight: 44,
          borderRadius: radii.pill,
          fontWeight: 600,
          textAlign: 'center',
          lineHeight: 1.2,
        }}
      >
        {phase === 'vote' ? t('matchmaking.match.goToVote') : t('matchmaking.play.backToMatch')}
      </Button>
    </Box>
  );
}
