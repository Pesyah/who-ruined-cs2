import { performance } from 'node:perf_hooks';
import { deepStrictEqual } from 'node:assert';
import { loadNativeParser, parseDemoMatchSnapshot, toNormalizationInput, toRows, validateParsedMatchSnapshotEnvelope } from '../packages/parser-adapter/dist/index.js';
import { scanStateTransitions } from '../packages/parser-adapter/dist/state-transition-scanner.js';
import { reconstructScannedActions } from '../packages/parser-adapter/dist/scanned-action-recovery.js';
import { assertMatchRelations, normalizeSnapshot } from '../packages/match-domain/dist/index.js';
import { matchDataSchema } from '../packages/contracts/dist/index.js';
import { computeMatchAnalytics } from '../packages/features/dist/index.js';

const sameDirection = (left, right) => typeof left.before === 'boolean'
  ? left.after === right.after : Math.sign(left.after - left.before) === Math.sign(right.after - right.before);
const within = (event, tick) => Math.abs(event.tick - tick) <= 1;
const measuredLoss = row => row.field === 'HEALTH' && row.before > row.after;

function validateTiming(coarse, refined, sampledTicks) {
  const rows = new Map(coarse.report.transitions.map(row => [row.id, row]));
  const result = { evaluated: 0, unavailableReference: 0, multiple: 0, absoluteError: 0, maximumError: 0 };
  for (const estimate of coarse.report.estimates) {
    const row = rows.get(estimate.transitionId);
    if (Array.from({ length: row.throughTick - row.afterTick - 1 }, (_, index) => row.afterTick + 1 + index)
      .some(tick => !sampledTicks.has(tick))) { result.unavailableReference++; continue; }
    const candidates = refined.exact.map(entry => entry.row).filter(candidate =>
      candidate.field === row.field && candidate.playerId === row.playerId && candidate.pawnId === row.pawnId
      && row.afterTick < candidate.throughTick && candidate.throughTick <= row.throughTick);
    if (candidates.length > 1) { result.multiple++; continue; }
    const actual = candidates[0];
    if (!actual || !sameDirection(row, actual)) { result.unavailableReference++; continue; }
    const error = Math.abs(actual.throughTick - estimate.estimatedTick);
    result.evaluated++;
    result.absoluteError += error;
    result.maximumError = Math.max(result.maximumError, error);
  }
  return { ...result, meanError: result.evaluated ? result.absoluteError / result.evaluated : null };
}

function maskActions(options, refined, protocol, file) {
  const shots = protocol.filter(row => row.event_name === 'fire_bullets');
  const bullets = protocol.filter(row => row.event_name === 'bullet_damage');
  const exact = refined.exact.map(entry => entry.row);
  const hit = exact.find(row => measuredLoss(row)
    && options.events.some(event => event.event_name === 'player_hurt' && event.user_steamid === row.playerId && event.tick === row.throughTick)
    && bullets.some(bullet => bullet.victim_steamid === row.playerId && bullet.tick === row.throughTick
      && exact.some(clip => clip.field === 'CLIP_AMMO' && clip.before - clip.after === 1
        && clip.playerId === bullet.attacker_steamid && clip.throughTick === bullet.tick
        && shots.some(shot => shot.user_steamid === clip.playerId && shot.tick === clip.throughTick && shot.weapon_id === clip.weaponHandle)
        && options.actions.some(action => action.eventName === 'weapon_fire' && action.playerId === clip.playerId && action.tick === clip.throughTick))));
  if (!hit) return null;
  const tick = hit.throughTick;
  const masked = scanStateTransitions({
    ...options,
    // Hide the game events around the target tick and their recorded action
    // copies. Ballistic messages are passed only once the scanner finds a gap.
    events: options.events.filter(event => !within(event, tick)),
    actions: options.actions.filter(action => !within(action, tick)),
  });
  if (!masked) throw new Error('Masked scan did not run');
  const recovered = reconstructScannedActions(masked, file, { parseEvents: () => shots }, bullets, true, true);
  const result = recovered.actions.filter(action => action.tick === tick);
  const expected = bullets.find(row => row.tick === tick && row.victim_steamid === hit.playerId);
  const impact = result.find(action => action.kind === 'BULLET_IMPACT' && action.targetId === hit.playerId);
  return {
    tick, intervalDiscovered: masked.report.transitions.some(row => row.id === hit.id),
    weapon: result.filter(action => action.kind === 'WEAPON_DISCHARGE' && action.actorId === expected.attacker_steamid).length,
    impact: Number(impact?.actorId === expected.attacker_steamid),
    wrong: Number(impact !== undefined && impact.actorId !== expected.attacker_steamid),
    withoutProtocols: reconstructScannedActions(masked, file, { parseEvents: () => [] }, [], false, true).actions.length,
  };
}

function maskDeath(options, refined) {
  const death = refined.exact.map(entry => entry.row).find(row => row.field === 'ALIVE' && row.deathCounter
    && options.events.some(event => event.event_name === 'player_death' && event.user_steamid === row.playerId && event.tick === row.throughTick));
  if (!death) return null;
  const tick = death.throughTick;
  const masked = scanStateTransitions({
    ...options, events: options.events.filter(event => !within(event, tick)), actions: options.actions.filter(action => !within(action, tick)),
  });
  const proof = masked?.report.transitions.find(row => row.id === death.id);
  return { tick, verifiedDeathState: proof?.deathCounter !== undefined };
}

const files = process.argv.slice(2);
if (files.length !== 4 || new Set(files.map(file => file.toLowerCase())).size !== 4) {
  throw new Error('Usage: node scripts/evaluate-state-reconstruction.mjs <Valve-problem-a.dem> <Valve-problem-b.dem> <Valve-control.dem> <different-Valve-holdout.dem>');
}
for (const [index, path] of files.entries()) {
  const parser = loadNativeParser();
  const stateAtTick = new Map();
  const auxiliarySignals = [];
  const wrapped = {
    ...parser,
    parseEvents(file, names) {
      const result = parser.parseEvents(file, names);
      if (names.includes('item_equip')) auxiliarySignals.push(...toRows(result).filter(row => row.event_name === 'item_equip' || row.event_name === 'bomb_abortdefuse'));
      return result;
    },
    parseTicks(file, props, wanted) {
      const rows = parser.parseTicks(file, props, wanted);
      if (props.includes('is_scoped')) for (const row of toRows(rows)) {
        const bucket = stateAtTick.get(row.tick) ?? [];
        bucket.push(row);
        stateAtTick.set(row.tick, bucket);
      }
      return rows;
    },
  };
  const start = performance.now();
  const envelope = parseDemoMatchSnapshot(path, wrapped);
  const ms = Math.round(performance.now() - start);
  const { snapshot } = validateParsedMatchSnapshotEnvelope(JSON.parse(JSON.stringify(envelope)));
  const report = snapshot.stateReconstruction;
  if (!report) throw new Error('Scanner unavailable for an expected Valve input');
  const normalizedAt = '2026-01-01T00:00:00.000Z';
  const normalized = value => matchDataSchema.parse(normalizeSnapshot(toNormalizationInput({
    snapshot: value, matchId: 'offline', fileSha256: 'a'.repeat(64), normalizedAt,
  })));
  const { stateReconstruction: removed, ...baseline } = snapshot;
  if (!removed) throw new Error('Expected state reconstruction data');
  const old = normalized(baseline);
  const latest = normalized(snapshot);
  assertMatchRelations(latest);
  deepStrictEqual(latest.events.filter(event => !event.stateTransitionId), old.events);
  deepStrictEqual(computeMatchAnalytics(latest, normalizedAt), computeMatchAnalytics(old, normalizedAt));
  const options = {
    path, parser: { parseTicks: (_path, _props, ticks) => ticks.flatMap(tick => stateAtTick.get(tick) ?? []) },
    events: [...snapshot.events, ...auxiliarySignals], rawTicks: snapshot.ticks, actions: snapshot.recordedActions ?? [],
    observedRounds: snapshot.observedRounds ?? [],
  };
  const refined = index >= 2 ? scanStateTransitions(options) : null;
  const timing = refined ? validateTiming(scanStateTransitions({ ...options, fineTickLimit: 0 }), refined, stateAtTick) : null;
  const gaps = snapshot.events.filter(row => row.event_name === 'player_hurt' && row.attacker_steamid == null);
  const protocol = refined || gaps.length ? toRows(parser.parseEvents(path, ['fire_bullets', 'bullet_damage'])) : [];
  const masked = refined ? maskActions(options, refined, protocol, path) : null;
  const maskedDeath = refined ? maskDeath(options, refined) : null;
  const unmatchedDamage = {
    missingAttacker: gaps.length,
    withBallisticVictimLink: gaps.filter(event => protocol.some(row => row.event_name === 'bullet_damage'
      && row.tick === event.tick && row.victim_steamid === event.user_steamid && row.attacker_steamid != null)).length,
  };
  const example = report.estimates[0] && report.transitions.find(row => row.id === report.estimates[0].transitionId);
  console.log(JSON.stringify({
    map: latest.map, quality: latest.quality, ms,
    coarseTicks: report.coarseTicks, fineTicks: report.fineTicks, suspicious: report.suspiciousIntervals,
    exact: report.exactTransitions, publishedExact: report.transitions.filter(row => row.certainty === 'EXACT_TICK').length,
    bounded: report.transitions.filter(row => row.certainty === 'BOUNDED_INTERVAL').length,
    weapon: report.actions.filter(action => action.kind === 'WEAPON_DISCHARGE').length,
    impacts: report.actions.filter(action => action.kind === 'BULLET_IMPACT').length,
    estimates: report.estimates.length,
    estimateExample: example && [example.field, example.afterTick, example.throughTick, report.estimates[0].estimatedTick],
    timing, masked, maskedDeath, unmatchedDamage,
  }));
}
