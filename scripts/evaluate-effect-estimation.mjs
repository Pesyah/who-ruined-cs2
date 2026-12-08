import { resolve } from 'node:path';
import { normalizeSnapshot } from '../packages/match-domain/dist/index.js';
import { loadNativeParser, parseDemoSnapshot, toNormalizationInput } from '../packages/parser-adapter/dist/index.js';
import { readReplayGrenades } from '../packages/parser-adapter/dist/replay-grenades.js';

const files = { '--train': [], '--holdout': [] };
let group;
for (const argument of process.argv.slice(2)) {
  if (Object.hasOwn(files, argument)) group = files[argument];
  else if (group && argument.toLowerCase().endsWith('.dem')) group.push(resolve(argument));
  else throw new Error('Expected demo paths after --train or --holdout');
}
if (Object.values(files).some(paths => paths.length < 2)) throw new Error('Use at least two training and two holdout demos');

function readReference(path) {
  const parser = loadNativeParser();
  const match = normalizeSnapshot(toNormalizationInput({ matchId: 'offline-reference', fileSha256: '0'.repeat(64),
    snapshot: parseDemoSnapshot(path, parser) }));
  if (!match.map || !match.tickRate) throw new Error('Expected a known map and tick rate');
  const { map, tickRate } = match;
  const raw = readReplayGrenades(path, parser, tickRate);
  const reference = (raw?.effects ?? []).flatMap(effect => {
    if (effect.kind === 'DECOY') return [];
    const start = effect.start[0];
    const round = match.rounds.find(row => row.isValid && row.freezeEndTick !== null && start >= row.freezeEndTick && effect.endTick <= row.endTick);
    return round ? [{ kind: effect.kind, tickRate, start, end: effect.endTick, bound: round.endTick }] : [];
  });
  if (!reference.length) throw new Error(`Missing verified effect endpoints on ${map}`);
  return { map, reference };
}

const training = files['--train'].map(readReference);
const holdout = files['--holdout'].map(readReference);
const trainingMaps = new Set(training.map(match => match.map));
if (holdout.some(match => trainingMaps.has(match.map))) throw new Error('Holdout maps must be disjoint from training maps');
const rows = training.flatMap(match => match.reference);
const durations = new Map();
for (const kind of ['SMOKE', 'FIRE']) {
  const sorted = rows.filter(row => row.kind === kind).map(row => (row.end - row.start) / row.tickRate).sort((a, b) => a - b);
  if (sorted.length < 10) throw new Error(`Insufficient training labels for ${kind}`);
  durations.set(kind, sorted[Math.floor(sorted.length / 2)]);
}

function estimate(method, observation) {
  const { kind, start, tickRate, lastActive, firstInactive } = observation;
  if (lastActive === null || firstInactive === null || firstInactive <= lastActive) return null;
  const proposal = method === 'midpoint' ? Math.round((lastActive + firstInactive) / 2)
    : start + Math.round(durations.get(kind) * tickRate);
  return Math.max(lastActive + 1, Math.min(firstInactive, proposal));
}

const results = [];
for (const { map, reference } of holdout) {
  for (const kind of ['SMOKE', 'FIRE']) {
    const slice = reference.filter(row => row.kind === kind);
    const metrics = {};
    for (const method of ['midpoint', 'trainedMedian']) {
      const errors = [];
      let discarded = 0;
      let falseRecovery = 0;
      for (const { start, end, tickRate, bound } of slice) {
        // Hide the endpoint. Expose active/inactive only on a fixed one-Hz observation grid.
        const step = Math.round(tickRate);
        const lastActive = Math.floor((end - 1) / step) * step;
        const firstInactive = lastActive + step;
        const observation = { kind, tickRate, start, lastActive: lastActive >= start ? lastActive : null,
          firstInactive: firstInactive <= bound ? firstInactive : null };
        const value = estimate(method, observation);
        if (value === null) discarded += 1;
        else errors.push(Math.abs(value - end));
        if (estimate(method, { ...observation, firstInactive: null }) !== null) falseRecovery += 1;
      }
      errors.sort((a, b) => a - b);
      metrics[method] = { estimated: errors.length, discarded, exact: errors.filter(error => error === 0).length,
        maeTicks: errors.length ? errors.reduce((sum, error) => sum + error, 0) / errors.length : null,
        p95Ticks: errors.length ? errors[Math.ceil(0.95 * errors.length) - 1] : null,
        rightCensored: slice.length, falseRecovery };
    }
    results.push({ map, kind, labels: slice.length, tickRates: [...new Set(slice.map(row => row.tickRate))], metrics });
  }
}
console.log(JSON.stringify({ trainingMaps: [...trainingMaps], trainingLabels: rows.length, learnedDurationSeconds: Object.fromEntries(durations), holdout: results }, null, 2));
