import { expect, it } from 'vitest';
import type { MatchData, MatchEvent } from '@who-ruined/contracts';
import { reconstructRoundTimelines, type RoundStartEvidence } from '../src/h3/round-timeline.js';

const playerId = '76561198000001001';
const roundId = 'round-1';
const winner = 't';

function objective(kind: string, tick: number): MatchEvent {
  return {
    id: kind, kind, tick, roundId, actorId: playerId, targetId: null, assisterId: null, attrs: {},
    source: { eventName: kind === 'BOMB_BEGIN_DEFUSE' ? 'bomb_begindefuse' : kind.toLowerCase(), rowIndex: tick },
    context: { phase: 'LIVE', actorTeamId: 'ct', targetTeamId: null, actorSide: 'CT',
      targetSide: null, aliveByTeamId: null, secondsFromFreezeEnd: null, bombState: 'PLANTED',
      actorEquipmentValue: null, actorMoney: null },
  };
}

const match: MatchData = {
  schemaVersion: '1', matchId: 'defuse-fixture', fileSha256: 'a'.repeat(64), map: 'de_train', tickRate: 64,
  quality: 'VALID', qualityIssues: [],
  provenance: { parser: 'synthetic', parserVersion: '1', normalizedAt: '2026-12-01T00:00:00.000Z' },
  teams: [{ id: 'ct', playerIds: [playerId], label: 'CT' }, { id: 't', playerIds: [], label: 'T' }],
  players: [{ id: playerId, steamId: playerId, teamId: 'ct', displayName: 'Player' }],
  rounds: [{ id: roundId, ordinal: 1, startTick: 0, freezeEndTick: 50, endTick: 180, winnerTeamId: winner,
    winnerSide: 'T', sideByTeamId: { ct: 'CT', t: 'T' }, scoreBefore: { t: 0, ct: 0 }, scoreAfter: { t: 1, ct: 0 },
    isValid: true, issues: [] }],
  events: [objective('BOMB_PLANTED', 100), objective('BOMB_BEGIN_DEFUSE', 120)],
  primaryEvidence: { version: 'primary-demo-evidence@1', defuseStops: [
    { playerId, pawnHandle: 234, plantTick: 100, beginTick: 120, lastActiveTick: 134, firstInactiveTick: 139 },
  ] },
};

const start: RoundStartEvidence = {
  roundId, liveStart: 50, liveEnd: 180, boundaryComplete: true, boundaryReasons: [], scenario: 'BOMB',
  players: [{ playerId, classification: 'PRESENT_VERIFIED', counted: true, startObserved: true, startAlive: true }],
  supplementalEvents: [],
};

it('ends defuse activity at the first inactive sample without manufacturing an abort or changing the winner', () => {
  const round = reconstructRoundTimelines(match, [start]).rounds[0]!;
  expect(round.timeline.find(entry => entry.evidenceSource === 'ENTITY_STATE')).toMatchObject({
    tick: 139, eventIds: [], actionTypes: ['DEFUSE_ACTIVITY_STOPPED'],
    before: { phase: 'DEFUSING' }, after: { phase: 'POSTPLANT' },
    observationInterval: { afterTick: 134, throughTick: 139 },
    evidenceAnchorIds: ['BOMB_PLANTED', 'BOMB_BEGIN_DEFUSE'],
  });
  expect(round.terminalState.winnerTeamId).toBe(winner);
});

it('preserves a native defuse when its completion occurs within the observation interval', () => {
  const completed = { ...match, events: [...match.events, objective('BOMB_DEFUSED', 137)] };
  const timeline = reconstructRoundTimelines(completed, [start]).rounds[0]!.timeline;
  expect(timeline.some(entry => entry.evidenceSource === 'ENTITY_STATE')).toBe(false);
  expect(timeline.at(-1)?.after.phase).toBe('DEFUSED');
});

it('uses only the published defuse binding when the recovery graph has run', () => {
  const unifiedRecovery = { version: 'unified-recovery@1' as const, propagation: {
    revision: 'round-feedback@2' as const, waves: 1, evaluatedRules: 1, firstWaveFacts: 0, laterWaveFacts: 0,
    retractedFacts: 0, conflicts: 0, limitReached: false,
  } };
  const graphMatch = { ...match, unifiedRecovery };
  expect(reconstructRoundTimelines(graphMatch, [start]).rounds[0]?.timeline.some(entry => entry.evidenceSource === 'ENTITY_STATE')).toBe(false);
  const begin = { ...graphMatch.events[1]!, linkedRecovery: {
    method: 'DEFUSE_STOP_FROM_STATE' as const, plantEventId: 'BOMB_PLANTED', observationIndex: 0,
  } };
  const published = { ...graphMatch, events: [graphMatch.events[0]!, begin] };
  expect(reconstructRoundTimelines(published, [start]).rounds[0]?.timeline.some(entry => entry.evidenceSource === 'ENTITY_STATE')).toBe(true);
});

it('updates alive state from a confirmed death without crediting a kill', () => {
  const death = { ...objective('PLAYER_DEATH_CONFIRMED_STATE', 95), actorId: null, targetId: playerId };
  const timeline = reconstructRoundTimelines({ ...match, events: [death] }, [start]).rounds[0]?.timeline;
  expect(timeline?.find(entry => entry.eventIds.includes(death.id))).toMatchObject({ eventIds: [death.id], actorIds: [], advantage: null,
    before: { alivePlayerIdsByTeamId: { ct: [playerId] } }, after: { alivePlayerIdsByTeamId: { ct: [] } } });
});
