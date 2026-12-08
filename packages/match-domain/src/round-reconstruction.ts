import { roundRecoveryVersion, type MatchData, type MatchRound, type Side } from '@who-ruined/contracts';
import type { NormalizationEventInput, NormalizationInput, NormalizationTickInput } from './normalization-input.js';

interface TeamTickState { sideByTeamId: Record<string, Side>; scoreByTeamId: Record<string, number>; issues: string[] }
type Recovery = NonNullable<MatchRound['recovery']>;

function readTeamTickState(rows: readonly NormalizationTickInput[], teams: MatchData['teams'], playerToTeam: ReadonlyMap<string, string>): TeamTickState {
  const sideValues = new Map<string, Set<Side>>();
  const scoreValues = new Map<string, Set<number>>();
  for (const row of rows) {
    const playerId = row.playerId;
    const teamId = playerId ? playerToTeam.get(playerId) : undefined;
    if (!teamId || !playerId) continue;
    const side = row.sideNumber === 2 ? 'T' : row.sideNumber === 3 ? 'CT' : null;
    if (side) {
      const values = sideValues.get(teamId) ?? new Set<Side>();
      values.add(side);
      sideValues.set(teamId, values);
    }
    if (row.teamScore !== null) {
      const values = scoreValues.get(teamId) ?? new Set<number>();
      values.add(row.teamScore);
      scoreValues.set(teamId, values);
    }
  }
  const issues: string[] = [];
  const sideByTeamId: Record<string, Side> = {};
  const scoreByTeamId: Record<string, number> = {};
  for (const team of teams) {
    const teamSides = sideValues.get(team.id) ?? new Set<Side>();
    const teamScores = scoreValues.get(team.id) ?? new Set<number>();
    if (teamSides.size !== 1) issues.push('SIDE_MAPPING_MISSING'); else sideByTeamId[team.id] = [...teamSides][0]!;
    if (teamScores.size !== 1) issues.push('TEAM_SCORE_MISSING'); else scoreByTeamId[team.id] = [...teamScores][0]!;
  }
  if (new Set(Object.values(sideByTeamId)).size !== 2) issues.push('SIDES_NOT_OPPOSED');
  return { sideByTeamId, scoreByTeamId, issues: [...new Set(issues)] };
}

function uniqueTicks(events: readonly NormalizationEventInput[], kinds: readonly string[]): number[] {
  return [...new Set(events.flatMap(event => event.tick !== null && event.name !== null && kinds.includes(event.name) ? [event.tick] : []))]
    .sort((a, b) => a - b);
}

function winnerFromScore(before: Record<string, number>, after: Record<string, number>, ids: readonly string[]): string | null {
  if (ids.length !== 2 || ids.some(id => before[id] === undefined || after[id] === undefined)) return null;
  const winners = ids.filter(id => (after[id] ?? -1) - (before[id] ?? -1) === 1
    && ids.every(other => other === id || (after[other] ?? -1) === (before[other] ?? -1)));
  return winners.length === 1 ? winners[0]! : null;
}

const messages = {
  noEnd: 'Для live-раунда не найден подтверждённый конец.',
  noRounds: 'Не удалось восстановить игровые раунды.',
};

export function reconstructRounds(
  input: NormalizationInput, teams: MatchData['teams'], playerToTeam: ReadonlyMap<string, string>,
): { rounds: MatchRound[]; issues: MatchData['qualityIssues'] } {
  const issues: MatchData['qualityIssues'] = [];
  const explicitStarts = uniqueTicks(input.events, ['round_prestart', 'round_start']);
  const alternateStarts = uniqueTicks(input.events, ['round_poststart']);
  const rawFreezes = uniqueTicks(input.events, ['round_freeze_end']);
  const officialEnds = uniqueTicks(input.events, ['round_officially_ended']);
  const legacyEnds = uniqueTicks(input.events, ['round_end']);
  const matchEnds = uniqueTicks(input.events, ['cs_win_panel_match']);
  const observed = input.observedRounds ?? [];
  const statesByFreeze = new Map(observed.map(row => [row.freezeEndTick, row]));
  const freezes = [...new Set([...rawFreezes, ...statesByFreeze.keys()])].sort((a, b) => a - b);
  const originalFreezes = new Set(rawFreezes);
  const ends = officialEnds.length > 0 ? [...officialEnds] : [...legacyEnds];
  const lastFreeze = freezes.at(-1);
  const finalMatchEnd = matchEnds.find(tick => lastFreeze !== undefined && tick > lastFreeze);
  if (finalMatchEnd !== undefined && !ends.some(tick => tick >= finalMatchEnd) && ends.length < freezes.length) ends.push(finalMatchEnd);
  ends.sort((a, b) => a - b);
  const byTick = new Map<number, NormalizationTickInput[]>();
  for (const row of input.ticks) {
    if (row.tick === null) continue;
    const bucket = byTick.get(row.tick) ?? [];
    bucket.push(row);
    byTick.set(row.tick, bucket);
  }
  const read = (tick: number) => readTeamTickState(byTick.get(tick) ?? [], teams, playerToTeam);
  const rounds: MatchRound[] = [];
  const teamIds = teams.map(team => team.id);
  const priorScore = Object.fromEntries(teams.map(team => [team.id, 0]));
  for (const [index, freezeTick] of freezes.entries()) {
    const nextFreeze = freezes[index + 1] ?? Infinity;
    const priorEnd = rounds.at(-1)?.endTick ?? -1;
    const priorOrdinal = rounds.at(-1)?.ordinal ?? 0;
    const observedRound = statesByFreeze.get(freezeTick);
    const inWindow = (tick: number) => tick >= freezeTick && tick < nextFreeze;
    const availableEnds = ends.filter(inWindow);
    const preferredEnd = availableEnds[0];
    const before = read(freezeTick);
    const primaryAfter = preferredEnd === undefined ? null : read(preferredEnd);
    const usualWinner = primaryAfter !== null && winnerFromScore(priorScore, primaryAfter.scoreByTeamId, teamIds);
    const needsEnd = preferredEnd === undefined || !usualWinner || availableEnds.length > 1
      || (preferredEnd === finalMatchEnd && !officialEnds.length && !legacyEnds.length);
    const exactAfter = observedRound && inWindow(observedRound.liveEndTick) ? read(observedRound.liveEndTick) : null;
    const verified = exactAfter && observedRound && observedRound.ordinal > priorOrdinal
      && before.issues.length === 0 && exactAfter.issues.length === 0
      && Object.values(before.scoreByTeamId).reduce((a, b) => a + b, 0) === observedRound.ordinal - 1
      ? winnerFromScore(before.scoreByTeamId, exactAfter.scoreByTeamId, teamIds) : null;
    const exactEnd = verified && observedRound
      && before.sideByTeamId[verified] === (observedRound.winnerSideNumber === 2 ? 'T' : 'CT') ? observedRound.liveEndTick : null;
    const ordinal = exactEnd !== null && observedRound ? observedRound.ordinal : Math.max(index + 1, priorOrdinal + 1);
    const recovery: Recovery = { version: roundRecoveryVersion };
    let endTick = preferredEnd;
    let scoreObservation: TeamTickState | undefined;
    let scoreBefore = { ...priorScore };

    if (needsEnd && exactEnd !== null) {
      endTick = exactEnd;
      scoreBefore = { ...before.scoreByTeamId };
      recovery.liveEnd = { status: 'RECOVERED', source: 'GAME_RULES_TRANSITION', ticks: [exactEnd - 1, exactEnd] };
    } else if (needsEnd && !usualWinner) {
      const candidates = legacyEnds.filter(inWindow).filter(tick => {
        const after = read(tick);
        return before.issues.length === 0 && after.issues.length === 0
          && teamIds.every(id => before.scoreByTeamId[id] === priorScore[id])
          && winnerFromScore(before.scoreByTeamId, after.scoreByTeamId, teamIds) !== null;
      });
      if (candidates.length === 1 && candidates[0] !== preferredEnd) {
        endTick = candidates[0]!;
        recovery.liveEnd = { status: 'RECOVERED', source: 'ROUND_END_WITH_SCORE', ticks: [freezeTick, endTick] };
      }
    }
    if (endTick === undefined && originalFreezes.has(freezeTick) && Number.isFinite(nextFreeze)
      && before.issues.length === 0 && teamIds.every(id => before.scoreByTeamId[id] === priorScore[id])) {
      const verifiedStart = [...explicitStarts, ...alternateStarts].filter(tick => tick > freezeTick + 1 && tick < nextFreeze)
        .sort((a, b) => a - b).find(tick => {
          const next = read(tick);
          if (next.issues.length > 0 || !winnerFromScore(before.scoreByTeamId, next.scoreByTeamId, teamIds)) return false;
          scoreObservation = next;
          return true;
        });
      if (verifiedStart !== undefined) {
        endTick = verifiedStart - 1;
        recovery.liveEnd = { status: 'ESTIMATED', source: 'NEXT_START_WITH_SCORE', afterTick: freezeTick, throughTick: verifiedStart };
      }
    }
    // A freeze tick seen only through the state scan is admitted only as part of a verified round.
    if (!originalFreezes.has(freezeTick)) {
      if (exactEnd === null || freezeTick <= priorEnd) continue;
      recovery.freezeEnd = { status: 'RECOVERED', source: 'GAME_RULES_TRANSITION', ticks: [freezeTick - 1, freezeTick] };
    }
    if (endTick === undefined) {
      issues.push({ code: 'ROUND_END_MISSING', message: messages.noEnd, roundOrdinal: ordinal });
      continue;
    }

    const usableStart = (tick: number) => tick <= freezeTick && tick >= priorEnd;
    let phaseStart = explicitStarts.filter(usableStart).at(-1);
    if (phaseStart === undefined) {
      const exactStart = exactEnd !== null ? observedRound?.startTick : null;
      if (exactStart != null && exactStart > priorEnd && usableStart(exactStart)) {
        phaseStart = exactStart;
        recovery.start = { status: 'RECOVERED', source: 'GAME_RULES_TRANSITION', ticks: [exactStart - 1, exactStart] };
      } else {
        const postStarts = alternateStarts.filter(tick => tick > priorEnd && usableStart(tick));
        if (postStarts.length === 1 && before.issues.length === 0) {
          phaseStart = postStarts[0]!;
          recovery.start = { status: 'RECOVERED', source: 'ROUND_POSTSTART', ticks: [phaseStart] };
        }
      }
    }
    const startTick = Math.max(phaseStart ?? freezeTick, priorEnd + 1);
    if (phaseStart === undefined && exactEnd !== null && startTick === freezeTick) {
      // Some GOTV recordings open during the first freeze. The exact live interval
      // still stands on its own; its start is the earliest safe replay bound.
      recovery.start = { status: 'UNAVAILABLE', reason: 'PRE_LIVE_START_UNOBSERVED' };
    }
    const after = scoreObservation ?? (endTick === preferredEnd && primaryAfter ? primaryAfter : read(endTick));
    const scoreAfter = { ...after.scoreByTeamId };
    const winnerTeamId = winnerFromScore(scoreBefore, scoreAfter, teamIds);
    const winnerSide = winnerTeamId ? before.sideByTeamId[winnerTeamId] ?? null : null;
    const decisions = input.primaryEvidence?.sourceVersion?.patch && winnerTeamId
      ? legacyEnds.filter(tick => tick >= freezeTick && tick <= endTick) : [];
    const roundIssues = [...before.issues, ...after.issues];
    if (phaseStart === undefined && recovery.start?.status !== 'UNAVAILABLE') roundIssues.unshift('ROUND_START_MISSING');
    if (teamIds.some(id => before.scoreByTeamId[id] !== scoreBefore[id])) roundIssues.push('SCORE_BEFORE_MISMATCH');
    if (!teamIds.every(id => before.sideByTeamId[id] === after.sideByTeamId[id])
      && !teamIds.every(id => before.sideByTeamId[id] !== after.sideByTeamId[id])) roundIssues.push('SIDE_MAPPING_INCONSISTENT_AT_BOUNDARY');
    if (!winnerTeamId) roundIssues.push('WINNER_TEAM_MISSING');
    if (teams.length !== 2 || !teamIds.every(id => (scoreAfter[id] ?? 0) - (scoreBefore[id] ?? 0) === (id === winnerTeamId ? 1 : 0))) {
      roundIssues.push('SCORE_TRANSITION_UNVERIFIED');
    }
    const uniqueIssues = [...new Set(roundIssues)];
    const observedStarts = (byTick.get(freezeTick) ?? []).filter(row => row.isAlive === true && row.playerId !== null
      && before.sideByTeamId[playerToTeam.get(row.playerId) ?? ''] === (row.sideNumber === 2 ? 'T' : row.sideNumber === 3 ? 'CT' : null));
    const liveStartPlayerIds = [...new Set(observedStarts.map(row => row.playerId!))].sort();
    const observedStartTeams = new Set(liveStartPlayerIds.map(id => playerToTeam.get(id)));
    rounds.push({ id: 'round_' + ordinal, ordinal, startTick, freezeEndTick: freezeTick, endTick,
      ...(decisions.length === 1 ? { winnerDecidedTick: decisions[0]! } : {}),
      winnerTeamId, winnerSide, sideByTeamId: before.sideByTeamId, scoreBefore, scoreAfter,
      ...(observedStartTeams.size === 2 ? { liveStartPlayerIds } : {}),
      isOvertime: Object.values(scoreBefore).reduce((sum, score) => sum + score, 0) >= 24,
      isValid: uniqueIssues.length === 0, issues: uniqueIssues,
      ...(recovery.start || recovery.freezeEnd || recovery.liveEnd ? { recovery } : {}) });
    for (const id of teamIds) priorScore[id] = scoreAfter[id] ?? priorScore[id] ?? 0;
  }
  if (rounds.length === 0) issues.push({ code: 'ROUNDS_MISSING', message: messages.noRounds });
  if (rounds.length !== freezes.length) issues.push({ code: 'ROUND_COVERAGE',
    message: 'Восстановлено ' + rounds.length + ' из ' + freezes.length + ' live-раундов.' });
  return { rounds, issues };
}
