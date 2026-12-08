import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { matchDataSchema } from '../packages/contracts/dist/index.js';
import { computeMatchAnalytics } from '../packages/features/dist/index.js';
import { assertMatchRelations, prepareMatchNormalization, reviewMatchCoverage } from '../packages/match-domain/dist/index.js';
import { parseDemoMatchSnapshot, parseDemoReplaySnapshot, toNormalizationInput } from '../packages/parser-adapter/dist/index.js';

const [id, file] = process.argv.slice(2);
assert.match(id ?? '', /^[a-f0-9-]{36}$/u, 'Supply a completed dev match ID and its authorized Valve demo file');
assert.ok(file);
const storedResponse = await fetch(`http://127.0.0.1:5173/api/v1/matches/${id}`, { signal: AbortSignal.timeout(30_000) });
assert.equal(storedResponse.status, 200);
const stored = matchDataSchema.parse(await storedResponse.json());
const hash = createHash('sha256');
for await (const chunk of createReadStream(file)) hash.update(chunk);
assert.equal(hash.digest('hex'), stored.fileSha256, 'The source must match the existing result');
const { snapshot } = parseDemoMatchSnapshot(file);
const prepared = prepareMatchNormalization(toNormalizationInput({ matchId: id, fileSha256: stored.fileSha256, snapshot }));
assert.notEqual(prepared.tickRate, null);
const replay = parseDemoReplaySnapshot(file, { rounds: prepared.rounds, tickRate: prepared.tickRate, sampleRateHz: 4 });
const initial = matchDataSchema.parse(prepared.finish());
const compared = matchDataSchema.parse(prepared.finish(replay.grenades?.smokeRoundResets));
assertMatchRelations(initial);
assertMatchRelations(compared);
const added = compared.events.filter(event => event.linkedRecovery?.method === 'SMOKE_END_AT_ROUND_RESET');
assert.ok(added.length, 'Expected a natural missing smoke endpoint');
const originalIds = new Set(initial.events.map(event => event.id));
const finalIds = new Set(compared.events.map(event => event.id));
assert.equal(finalIds.size, compared.events.length);
assert.ok([...originalIds].every(event => finalIds.has(event)), 'Existing observations must survive supplemental projectile evidence');
for (const event of added) {
  const { detonationEventId } = event.linkedRecovery;
  assert.equal(added.filter(other => other.linkedRecovery.detonationEventId === detonationEventId).length, 1);
}
const summarize = match => {
  const coverage = reviewMatchCoverage(match);
  const metrics = computeMatchAnalytics(match, '2026-01-01T00:00:00.000Z');
  return { rounds: match.rounds.length, gapRounds: coverage.roundsWithGaps,
    utilityGapRounds: coverage.rounds.filter(row => row.families.some(family => family.family === 'UTILITY_LIFETIME_AND_TRAJECTORY'
      && family.status === 'GAP')).length, recoveredFacts: coverage.recoveredFacts,
    adrPlayers: metrics.players.filter(row => row.adr !== null).length,
    kastPlayers: metrics.players.filter(row => row.kastPercent !== null).length };
};
const before = summarize(initial);
const after = summarize(compared);
assert.ok(after.utilityGapRounds < before.utilityGapRounds);
console.log(JSON.stringify({ map: stored.map, before, after, addedEnds: added.length,
  affectedRounds: [...new Set(added.map(event => compared.rounds.find(round => round.id === event.roundId)?.ordinal))] }));
