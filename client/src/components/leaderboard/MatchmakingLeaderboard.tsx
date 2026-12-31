/**
 * The matchmaking ladder, on Leaderboards' Matchmaking mode: players with
 * enough rated matches in the last 30 days, best rating first, and under it
 * the ones who still need matches for a place.
 */
import { useEffect, useState } from 'react';
import {
  Box,
  CircularProgress,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  Typography,
} from '@mui/material';
import { useTranslation } from 'react-i18next';
import { Panel } from '../common/ui';
import { PlayerChip } from '../player/PlayerChip';
import { textSize } from '../../theme/tokens';
import { fmtNum, fmtShare } from '../../utils/number';

interface Row {
  /** Only a placed player has one. */
  rank?: number;
  id: string;
  name: string;
  elo: number;
  /** Rated matches in the last 30 days, and the ones won. */
  recentGames: number;
  recentWins: number;
}

interface Board {
  players: Row[];
  unplaced: Row[];
  minGames: number;
}

/** `needed`: the rows have no place yet, and show how many matches they have of it. */
function LadderTable({
  rows,
  label,
  needed,
  testId,
}: {
  rows: Row[];
  label: string;
  needed?: number;
  testId: string;
}) {
  const { t } = useTranslation();
  return (
    <Box sx={{ overflowX: 'auto' }}>
      <Table
        size="small"
        aria-label={label}
        data-testid={testId}
        sx={{ '& .MuiTableCell-root': { px: { xs: 0.75, sm: 2 } } }}
      >
        <TableHead>
          <TableRow>
            <TableCell sx={{ width: { xs: 48, sm: 80 } }}>
              {t('matchmaking.leaderboard.place')}
            </TableCell>
            <TableCell>{t('matchmaking.result.player')}</TableCell>
            <TableCell align="right">{t('matchmaking.result.rating')}</TableCell>
            <TableCell align="right">{t('matchmaking.leaderboard.games')}</TableCell>
            <TableCell align="right">{t('matchmaking.leaderboard.winRate')}</TableCell>
          </TableRow>
        </TableHead>
        <TableBody>
          {rows.map((r) => (
            <TableRow key={r.id}>
              <TableCell>{r.rank ?? ''}</TableCell>
              <TableCell component="th" scope="row">
                <PlayerChip id={r.id} name={r.name} />
              </TableCell>
              <TableCell align="right" sx={{ fontWeight: 700 }}>
                {fmtNum(r.elo)}
              </TableCell>
              <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                {needed
                  ? t('matchmaking.leaderboard.ofNeeded', { count: r.recentGames, needed })
                  : r.recentGames}
              </TableCell>
              <TableCell align="right">
                {fmtShare(r.recentGames ? r.recentWins / r.recentGames : 0)}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Box>
  );
}

export function MatchmakingLeaderboard() {
  const { t } = useTranslation();
  const [board, setBoard] = useState<Board | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetch('/api/matchmaking/leaderboard?mode=5v5', { credentials: 'same-origin' })
      .then(async (res) => {
        if (cancelled) return;
        if (!res.ok) {
          setFailed(true);
          return;
        }
        const body = (await res.json()) as Board;
        setBoard({ ...body, unplaced: body.unplaced ?? [] });
      })
      .catch(() => setFailed(true));
    return () => {
      cancelled = true;
    };
  }, []);

  if (failed) {
    return (
      <Panel sx={{ p: 3 }}>
        <Typography>{t('matchmaking.play.unavailable')}</Typography>
      </Panel>
    );
  }
  if (!board) {
    return (
      <Box display="flex" justifyContent="center" py={10}>
        <CircularProgress />
      </Box>
    );
  }
  const { players, unplaced, minGames } = board;
  if (players.length === 0 && unplaced.length === 0) {
    return (
      <Panel sx={{ p: 3 }} data-testid="mm-leaderboard-empty">
        <Typography>{t('matchmaking.leaderboard.empty', { count: minGames })}</Typography>
      </Panel>
    );
  }
  return (
    <Panel component="section" aria-labelledby="mm-ladder" sx={{ p: { xs: 2, sm: 3 } }}>
      <Typography id="mm-ladder" component="h2" sx={{ fontSize: textSize.lg, fontWeight: 600 }}>
        {t('matchmaking.leaderboard.heading')}
      </Typography>
      <Typography sx={{ color: 'text.secondary', fontSize: textSize.sm, mb: 2 }}>
        {t('matchmaking.leaderboard.window', { mode: '5v5' })}
      </Typography>
      {players.length > 0 && (
        <LadderTable
          rows={players}
          label={t('matchmaking.leaderboard.heading')}
          testId="mm-leaderboard"
        />
      )}
      {unplaced.length > 0 && (
        <Box sx={{ mt: players.length > 0 ? 4 : 0 }}>
          <Typography component="h3" sx={{ fontWeight: 600 }}>
            {t('matchmaking.leaderboard.unplaced')}
          </Typography>
          <Typography sx={{ color: 'text.secondary', fontSize: textSize.sm, mb: 1 }}>
            {t('matchmaking.leaderboard.unplacedHint', { count: minGames })}
          </Typography>
          <LadderTable
            rows={unplaced}
            label={t('matchmaking.leaderboard.unplaced')}
            needed={minGames}
            testId="mm-leaderboard-unplaced"
          />
        </Box>
      )}
    </Panel>
  );
}
