import { performance } from 'node:perf_hooks';
import { deepStrictEqual } from 'node:assert';
import { loadNativeParser, parseDemoMatchSnapshot, toNormalizationInput, toRows, validateParsedMatchSnapshotEnvelope } from '../packages/parser-adapter/dist/index.js';
import { assertMatchRelations, normalizeSnapshot } from '../packages/match-domain/dist/index.js';
import { computeMatchAnalytics } from '../packages/features/dist/index.js';
import { prepareParticipationSidecar } from '../apps/core/worker/dist/participation-sidecar.js';
import { prepareJointEvidence, projectH3, roundStartEvidenceFromSidecars } from '../packages/scoring/dist/h3/index.js';
import { buildRatingReportFields, calculateEvpAwards, prepareEvpMatchInput, toParticipationRatingPreparedProfiles } from '../packages/scoring/dist/index.js';

const normalizedAt = '2026-01-01T00:00:00.000Z';
const metrics = ['kills', 'deaths', 'assists', 'headshotKills'];
const native = loadNativeParser();
const normalize = snapshot => normalizeSnapshot(toNormalizationInput({
  matchId: 'offline', fileSha256: 'a'.repeat(64), snapshot, normalizedAt,
}));

function discrepancies(report, field) {
  const rows = report?.rounds.flatMap(round => round.players.flatMap(player => metrics.flatMap(key =>
    player[field]?.[key] != null && player.official[key] != null && player[field][key] !== player.official[key]
      ? [{ round: round.ordinal, metric: key, delta: player.official[key] - player[field][key] }] : []))) ?? [];
  return { fields: rows.length, rounds: new Set(rows.map(row => row.round)).size };
}

function selectMask(match) {
  const relevant = match.events.filter(event => event.kind === 'PLAYER_DEATH' && event.actorId && event.targetId
    && event.actorId !== event.targetId && event.attrs.friendlyFire === false && event.context?.actorTeamId);
  for (const event of relevant) {
    const round = match.rounds.find(row => row.id === event.roundId && row.isValid);
    if (!round || round.freezeEndTick == null || event.tick <= round.freezeEndTick + 32 || event.tick >= round.endTick - 32) continue;
    const partner = relevant.find(row => row.roundId === event.roundId && row.context.actorTeamId === event.context.actorTeamId
      && row.actorId !== event.actorId && row.targetId !== event.targetId && Math.abs(row.tick - event.tick) > 32
      && row.tick > round.freezeEndTick + 32 && row.tick < round.endTick - 32);
    if (partner) return [event, partner];
  }
  throw new Error('No two eligible same-round controls');
}

function hideLinks(path, hidden) {
  const wrapped = {
    ...native,
    parseEvents(file, names, ...extra) {
      return toRows(native.parseEvents(file, names, ...extra)).filter(row => !hidden.some(event => {
        if (row.event_name === 'player_death') return row.tick === event.tick && row.user_steamid === event.targetId;
        if (Math.abs(row.tick - event.tick) > 1) return false;
        return ['player_hurt', 'bullet_damage', 'weapon_fire', 'fire_bullets', 'player_sound'].includes(row.event_name);
      }));
    },
  };
  return parseDemoMatchSnapshot(path, wrapped);
}

function projectAwards(input, match) {
  const { sidecar, base } = prepareParticipationSidecar(input.snapshot, match, input.participation);
  const profiles = toParticipationRatingPreparedProfiles(sidecar.profiles)
    .map((profile, index) => ({ ...profile, countedRoundIds: sidecar.profiles[index].countedRoundIds }));
  const h3 = projectH3(prepareJointEvidence(match, profiles, roundStartEvidenceFromSidecars(sidecar, base), []));
  const artifact = { schemaVersion: 'm2-artifact-1', match, analytics: computeMatchAnalytics(match, normalizedAt) };
  const rating = buildRatingReportFields(artifact, sidecar, h3.players);
  const evp = calculateEvpAwards(prepareEvpMatchInput({
    artifact, mvpPlayerId: h3.awards.mvp.playerId, scenario: rating.scenario,
    participation: rating.players.map(row => ({
      playerId: row.playerId, eligible: row.availability.status === 'CALCULATED_RESEARCH_ONLY',
      verifiedRounds: row.coverage.verifiedRounds, unknownRounds: row.coverage.unknownRounds, reasonCodes: row.coverage.causeCodes,
    })),
  }));
  return { h3, evp };
}

function sensitivity(input, match) {
  const original = projectAwards(input, match);
  const rank = projection => projection.players.filter(row => row.rating != null).slice()
    .sort((a, b) => b.rating - a.rating || a.profileKey.localeCompare(b.profileKey)).map(row => row.playerId).join('|');
  const h3Winners = projection => [projection.awards.mvp.playerId, projection.awards.whoRuined.playerId].join('|');
  const evpWinners = projection => projection.awards.map(row => `${row.playerId}:${row.specializationId}`).join('|');
  const projections = [];
  const cases = (match.serverReconciliation?.scenarios ?? []).slice(0, 2).map(scenario => {
    const map = new Map(scenario.assignments.map(row => [row.transitionId, row.playerId]));
    const events = match.events.map(row => {
      if (row.kind !== 'PLAYER_DEATH_CONFIRMED_STATE' || !row.stateTransitionId || !map.get(row.stateTransitionId)) return row;
      const actorId = map.get(row.stateTransitionId);
      const team = match.players.find(player => player.id === actorId)?.teamId;
      const round = match.rounds.find(candidate => candidate.id === row.roundId);
      return { ...row, kind: 'PLAYER_DEATH', actorId,
        attrs: { ...row.attrs, friendlyFire: false },
        context: { ...row.context, actorTeamId: team ?? null, actorSide: round?.sideByTeamId[team] ?? null } };
    });
    const result = projectAwards(input, { ...match, events });
    projections.push(result);
    const ratingDelta = result.h3.players.flatMap((row, i) => row.rating == null || original.h3.players[i]?.rating == null ? []
      : [Math.abs(row.rating - original.h3.players[i].rating)]);
    return {
      rank: scenario.rank, orderingChanged: rank(original.h3) !== rank(result.h3),
      h3WinnersChanged: h3Winners(original.h3) !== h3Winners(result.h3),
      evpApplicable: result.evp.applicable, evpSelectionChanged: evpWinners(original.evp) !== evpWinners(result.evp),
      maxRatingDelta: Math.max(0, ...ratingDelta),
    };
  });
  const [first, second] = projections;
  const disagreement = first && second ? {
    ordering: rank(first.h3) !== rank(second.h3),
    h3Winners: h3Winners(first.h3) !== h3Winners(second.h3),
    evpSelection: evpWinners(first.evp) !== evpWinners(second.evp),
  } : null;
  return { cases, disagreement, usesSavedRatings: false, equipmentEvidence: 'WITHHELD_IN_EXPERIMENT' };
}

const files = process.argv.slice(2);
if (files.length !== 4 || new Set(files.map(file => file.toLowerCase())).size !== files.length) {
  throw new Error('Usage: node scripts/evaluate-server-reconciliation.mjs <Valve-problem-a.dem> <Valve-problem-b.dem> <Valve-control.dem> <different-Valve-holdout.dem>');
}
for (const [index, path] of files.entries()) {
  const start = performance.now();
  const goodEnvelope = validateParsedMatchSnapshotEnvelope(JSON.parse(JSON.stringify(parseDemoMatchSnapshot(path))));
  const elapsedMs = Math.round(performance.now() - start);
  const good = normalize(goodEnvelope.snapshot);
  assertMatchRelations(good);
  const report = good.serverReconciliation;
  const { serverCounterEvidence: counterEvidence, ...oldSnapshot } = goodEnvelope.snapshot;
  if (!counterEvidence) throw new Error('Valve match has no server phase samples');
  const old = normalize(oldSnapshot);
  const oldAnalytics = computeMatchAnalytics(old, normalizedAt);
  const goodAnalytics = computeMatchAnalytics(good, normalizedAt);
  if (!report?.deaths.length && discrepancies(report, 'events').fields === 0) deepStrictEqual(goodAnalytics, oldAnalytics);
  if (index >= 2 && !report?.deaths.length && discrepancies(report, 'events').fields === 0) {
    deepStrictEqual(projectAwards(goodEnvelope, old), projectAwards(goodEnvelope, good));
  }
  const rawDamageComparisons = report?.totals.filter(row => row.scope === 'COMPLETE_MATCH' && row.official.damage != null
    && goodAnalytics.players.some(player => player.playerId === row.playerId && player.enemyDamage != null));
  const result = {
    map: good.map, elapsedMs, playerRounds: report?.rounds.reduce((sum, row) => sum + row.players.length, 0),
    comparableRounds: report?.rounds.filter(row => row.players.some(player => player.events)).length,
    officialTotals: report?.totals.reduce((sum, row) => sum + Object.values(row.official).filter(value => value != null).length, 0),
    completeTotalsPlayers: report?.totals.filter(player => player.scope === 'COMPLETE_MATCH').length,
    damageCompared: rawDamageComparisons?.length,
    damageDifferences: rawDamageComparisons?.filter(row => goodAnalytics.players.find(p => p.playerId === row.playerId)?.enemyDamage !== row.official.damage).length,
    natural: discrepancies(report, 'events'), naturalRecovered: report?.deaths.length, masked: null,
  };
  if (index >= 2) {
    const hidden = selectMask(good);
    const masked = validateParsedMatchSnapshotEnvelope(JSON.parse(JSON.stringify(hideLinks(path, hidden))));
    const match = normalize(masked.snapshot);
    assertMatchRelations(match);
    const reconciliation = match.serverReconciliation;
    const maskedAnalytics = computeMatchAnalytics(match, normalizedAt);
    const { serverCounterEvidence: ignored, ...withoutCounters } = masked.snapshot;
    if (!ignored) throw new Error('Masked sample lost its independent server observations');
    const baseline = computeMatchAnalytics(normalize(withoutCounters), normalizedAt);
    const fieldCoverage = (data, key) => data.players.filter(player => player[key] !== null).length;
    const kdaMatches = (data) => data.players.filter((row, i) =>
      ['kills', 'deaths', 'assists'].every(key => row[key] === goodAnalytics.players[i][key])).length;
    const attribution = hidden.map(event => {
      const restored = reconciliation?.deaths.find(death => death.victimId === event.targetId && death.tick === event.tick);
      const estimate = restored?.attacker;
      return { tick: event.tick, verifiedDeath: restored !== undefined, status: estimate?.status ?? 'UNAVAILABLE',
        correct: estimate?.playerId == null ? null : estimate.playerId === event.actorId };
    });
    result.masked = {
      attribution, removed: hidden.length,
      before: discrepancies(reconciliation, 'events'), after: discrepancies(reconciliation, 'afterRecovery'),
      aggregateKdaPlayers: [kdaMatches(baseline), kdaMatches(maskedAnalytics)],
      adrAvailable: [fieldCoverage(baseline, 'adr'), fieldCoverage(maskedAnalytics, 'adr')],
      adrMatchingUnmasked: maskedAnalytics.players.filter((row, i) => row.adr !== null && row.adr === goodAnalytics.players[i].adr).length,
      kastAvailable: [fieldCoverage(baseline, 'kastPercent'), fieldCoverage(maskedAnalytics, 'kastPercent')],
      sensitivity: sensitivity(masked, match),
    };
  }
  console.log(JSON.stringify(result));
}
