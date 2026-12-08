import assert from 'node:assert/strict';
import { assessRecoverySensitivity } from '../apps/core/worker/dist/recovery-sensitivity.js';
import { prepareParticipationSidecar } from '../apps/core/worker/dist/participation-sidecar.js';
import { computeMatchAnalytics } from '../packages/features/dist/index.js';
import { assertMatchRelations, normalizeSnapshot } from '../packages/match-domain/dist/index.js';
import { loadNativeParser, parseDemoMatchSnapshot, toNormalizationInput, toRows, validateParsedMatchSnapshotEnvelope } from '../packages/parser-adapter/dist/index.js';
import { buildH3MatchResult, roundStartEvidenceFromSidecars } from '../packages/scoring/dist/h3/index.js';

const demo = process.argv[2];
if (!demo) throw new Error('Supply one Valve control demo with two independently attributable same-round deaths');
const keepFatalHits = process.argv.includes('--linked-hurt');
const now = '2026-01-01T00:00:00.000Z';
const native = loadNativeParser();
const normalize = snapshot => normalizeSnapshot(toNormalizationInput({ matchId: 'offline', fileSha256: 'a'.repeat(64), snapshot, normalizedAt: now }));
const original = normalize(parseDemoMatchSnapshot(demo, native).snapshot);
const eligibleHit = event => {
  const nearby = original.events.filter(row => row.kind === 'PLAYER_HURT' && row.roundId === event.roundId
    && row.targetId === event.targetId && Math.abs(row.tick - event.tick) <= 1);
  return nearby.length === 1 && nearby[0].actorId === event.actorId && nearby[0].tick === event.tick
    && nearby[0].attrs.healthAfter === 0 && nearby[0].attrs.weapon === event.attrs.weapon;
};
const eligible = original.events.filter(event => event.kind === 'PLAYER_DEATH' && event.actorId && event.targetId
  && event.context?.actorTeamId && event.attrs.friendlyFire === false && event.attrs.suicide !== true
  && (!keepFatalHits || eligibleHit(event)));
const pair = eligible.flatMap(first => {
  const round = original.rounds.find(row => row.id === first.roundId && row.isValid && row.freezeEndTick !== null);
  if (!round || first.tick <= round.freezeEndTick + 32 || first.tick >= round.endTick - 32) return [];
  const second = eligible.find(row => row.roundId === first.roundId && row.actorId !== first.actorId && row.targetId !== first.targetId
    && row.context.actorTeamId === first.context.actorTeamId && row.tick > first.tick + 32 && row.tick < round.endTick - 32);
  return second ? [[first, second]] : [];
})[0];
assert.ok(pair);
const linked = new Set(['player_hurt', 'bullet_damage', 'weapon_fire', 'fire_bullets', 'player_sound']);
const port = { ...native, parseEvents(file, names, ...args) {
  return toRows(native.parseEvents(file, names, ...args)).flatMap(row => {
    const masked = pair.find(event => row.event_name === 'player_death' ? row.tick === event.tick && row.user_steamid === event.targetId
      : Math.abs(row.tick - event.tick) <= 1 && linked.has(row.event_name));
    if (!masked) return [row];
    if (keepFatalHits && row.event_name === 'player_hurt' && row.tick === masked.tick && row.user_steamid === masked.targetId) {
      return [{ ...row, attacker_steamid: null, attacker_name: null }];
    }
    return [];
  });
} };
const { snapshot, participation } = validateParsedMatchSnapshotEnvelope(
  JSON.parse(JSON.stringify(parseDemoMatchSnapshot(demo, port))),
);
const match = normalize(snapshot);
assertMatchRelations(match);
const recovered = match.events.filter(event => event.reconstruction === 'SERVER_ESTIMATED_ATTACKER');
assert.equal(recovered.length, pair.length);
for (const event of recovered) {
  assert.equal(event.kind, 'PLAYER_DEATH');
  assert.equal(event.actorId, pair.find(row => row.tick === event.tick && row.targetId === event.targetId)?.actorId);
  assert.equal(match.events.filter(row => row.kind === 'PLAYER_DEATH' && row.tick === event.tick && row.targetId === event.targetId).length, 1);
  if (keepFatalHits) {
    const hits = match.events.filter(row => row.kind === 'PLAYER_HURT' && row.tick === event.tick && row.targetId === event.targetId);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].linkedRecovery?.method, 'FATAL_HIT_ATTACKER');
    assert.equal(hits[0].actorId, event.actorId);
    assert.equal(event.linkedRecovery?.method, 'DEATH_WEAPON_FROM_FATAL_HIT');
    assert.equal(event.attrs.weapon, pair.find(row => row.tick === event.tick && row.targetId === event.targetId)?.attrs.weapon);
  }
}
const originalAnalytics = computeMatchAnalytics(original, now);
const analytics = computeMatchAnalytics(match, now);
const affected = analytics.players.filter(row => recovered.some(event => event.actorId === row.playerId || event.targetId === row.playerId));
for (const row of affected) {
  const actual = originalAnalytics.players.find(player => player.playerId === row.playerId);
  for (const key of ['kills', 'deaths', 'assists']) assert.equal(row[key], actual[key], key);
  assert.equal(row.adr, actual.adr, 'ADR of the recovered participant');
}
const sensitivity = assessRecoverySensitivity(match, candidate => {
  const { sidecar, base } = prepareParticipationSidecar(snapshot, candidate, participation);
  return buildH3MatchResult({ artifact: { schemaVersion: 'm2-artifact-1', match: candidate, analytics: computeMatchAnalytics(candidate, now) },
    sidecar, roundStarts: roundStartEvidenceFromSidecars(sidecar, base), equipment: [], productionReports: [], sourceDemoRetained: false, createdAt: now });
});
assert.ok(sensitivity?.compared);
console.log(JSON.stringify({ map: match.map, removed: pair.length, mergedDeaths: recovered.length,
  mergedHpLosses: match.events.filter(event => event.reconstruction === 'OBSERVED_HP_LOSS').length,
  linkedHits: keepFatalHits ? recovered.length : 0, linkedDeathWeapons: keepFatalHits ? recovered.length : 0,
  propagation: match.unifiedRecovery?.propagation,
  restoredAdr: affected.filter(row => row.adr !== null).length, kastAvailable: analytics.players.filter(row => row.kastRounds !== null).length,
  sensitivity }));
