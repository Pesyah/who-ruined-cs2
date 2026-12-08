import assert from 'node:assert/strict';
import { grenadeLifecycleKinds } from '../packages/contracts/dist/index.js';
import { assertMatchRelations, normalizeSnapshot } from '../packages/match-domain/dist/index.js';
import { loadNativeParser, parseDemoSnapshot, toNormalizationInput, toRows } from '../packages/parser-adapter/dist/index.js';

const demos = process.argv.slice(2);
assert.ok(demos.length, 'Supply authorized Valve control demos');
const native = loadNativeParser();
const sourceNames = new Set(['smokegrenade_detonate', 'smokegrenade_expired', 'inferno_startburn', 'inferno_expire',
  'decoy_started', 'decoy_detonate']);
const liveKey = (name, tick, entity) => JSON.stringify([name, tick, entity]);
for (const file of demos) {
  const normalize = port => normalizeSnapshot(toNormalizationInput({ matchId: 'offline', fileSha256: 'a'.repeat(64),
    snapshot: parseDemoSnapshot(file, port), normalizedAt: '2026-01-01T00:00:00.000Z' }));
  const original = normalize(native);
  const observed = original.events.filter(event => sourceNames.has(event.source.eventName) && event.context?.phase === 'LIVE');
  const orderedRounds = original.rounds.filter(round => round.isValid);
  assert.ok(orderedRounds.length >= 6, 'The fixture needs substantial control intervals');
  const selected = orderedRounds.slice(2, 5);
  const masked = new Map();
  for (const [startKind, endKind] of grenadeLifecycleKinds) {
    const starts = observed.filter(event => event.kind === startKind && typeof event.attrs.entityId === 'number');
    let pairs = 0;
    for (const end of observed.filter(event => event.kind === endKind)) {
      if (!selected.some(round => round.id === end.roundId)) continue;
      const start = starts.findLast(row => row.roundId === end.roundId && row.tick < end.tick && row.attrs.entityId === end.attrs.entityId);
      if (!start || !['x', 'y', 'z'].every(key => typeof start.attrs[key] === 'number' && start.attrs[key] === end.attrs[key])) continue;
      const hidden = pairs++ % 2 === 0 ? end : start;
      masked.set(liveKey(hidden.source.eventName, hidden.tick, hidden.attrs.entityId), hidden);
    }
  }
  assert.ok(masked.size > 5, 'The fixture needs multiple masked endpoints');
  const port = { ...native, parseEvents(path, names, ...args) {
    return toRows(native.parseEvents(path, names, ...args)).filter(row => !masked.has(liveKey(row.event_name, row.tick, row.entityid)));
  } };
  const match = normalize(port);
  assertMatchRelations(match);
  const estimates = match.events.filter(event => event.grenadeLifetimeEstimate);
  const expected = [...masked.values()];
  const ties = (actual, target) => actual.kind === target.kind && actual.roundId === target.roundId
    && actual.attrs.entityId === target.attrs.entityId && ['x', 'y', 'z'].every(key => actual.attrs[key] === target.attrs[key]);
  const TP = new Set();
  let exactTicks = 0;
  let withinOneTick = 0;
  let timeError = 0;
  let maxTimeError = 0;
  let incorrect = 0;
  let extra = 0;
  for (const estimate of estimates) {
    const hidden = expected.find(target => ties(estimate, target));
    if (!hidden) {
      if (!original.events.some(previous => previous.grenadeLifetimeEstimate && ties(previous, estimate) && previous.tick === estimate.tick)) extra++;
      continue;
    }
    if (TP.has(hidden.id) || estimate.actorId !== hidden.actorId) { incorrect++; continue; }
    TP.add(hidden.id);
    const difference = Math.abs(hidden.tick - estimate.tick);
    exactTicks += Number(difference === 0);
    withinOneTick += Number(difference <= 1);
    timeError += difference;
    maxTimeError = Math.max(maxTimeError, difference);
  }
  const missedByKind = {};
  for (const event of expected.filter(row => !TP.has(row.id))) {
    const key = `${event.kind}${event.actorId === null ? ':owner-unavailable' : ''}`;
    missedByKind[key] = (missedByKind[key] ?? 0) + 1;
  }
  const sampledDurations = {};
  for (const [startKind, endKind] of grenadeLifecycleKinds) {
    const starts = observed.filter(event => event.kind === startKind);
    const counts = {};
    for (const end of observed.filter(event => event.kind === endKind)) {
      const start = starts.findLast(row => row.roundId === end.roundId && row.tick < end.tick && row.attrs.entityId === end.attrs.entityId);
      if (!start || !['x', 'y', 'z'].every(key => typeof start.attrs[key] === 'number' && start.attrs[key] === end.attrs[key])) continue;
      const duration = end.tick - start.tick;
      counts[duration] = (counts[duration] ?? 0) + 1;
    }
    sampledDurations[startKind] = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 5);
  }
  console.log(JSON.stringify({ map: match.map, roundsMasked: selected.length, masked: expected.length, correctAttribution: TP.size,
    exactTicks, withinOneTick, maxTimeError, incorrect, unexpected: extra, missed: expected.length - TP.size, missedByKind, sampledDurations,
    meanAbsoluteTimingErrorTicks: TP.size ? timeError / TP.size : null }));
}
