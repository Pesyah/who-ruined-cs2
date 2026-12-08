import type { MatchEvent } from './matches.js';
import { plantedBombEvidence } from './planted-bomb-evidence.js';
import { hasNearbyBurningPatch, sampledHealthAmounts, sampledLanding, type EncounterFrame, type PrimaryDemoEvidence } from './primary-demo-evidence.js';

// 21 native C4 damage anchors on Dust2 and Cache fit the same arrival envelope.
// The envelope is corroboration. Map geometry and other damage sources still matter.
const waveUnitsPerSecond = 3_000;
const arrivalToleranceTicks = 1.5;

export function bombWaveBindings(events: readonly MatchEvent[], primary: PrimaryDemoEvidence | undefined,
  tickRate: number | null, players: ReadonlySet<string>) {
  const bindings = new Map<string, { explosionEventId: string; zeroHp: boolean }>();
  const wire = primary?.wire?.plantedBombs;
  const frames = primary?.encounters?.frames;
  if (!wire?.length || !frames?.length || tickRate === null || tickRate <= 0) return bindings;
  const bulletSlots = new Set(primary?.ballistics?.flatMap(row => row.eventName === 'bullet_damage' && row.targetId
    ? [`${row.targetId}:${row.tick}`] : []) ?? []);
  const byPlayerTick = new Map(frames.map(frame => [`${frame.playerId}:${frame.tick}`, frame]));
  const state = (playerId: string, tick: number) => byPlayerTick.get(`${playerId}:${tick}`);
  const rounds = new Map<string, MatchEvent[]>();
  for (const event of events) {
    const bucket = rounds.get(event.roundId) ?? [];
    bucket.push(event);
    rounds.set(event.roundId, bucket);
  }
  const scenes = [...rounds.values()].flatMap(rows => {
    const explosions = rows.filter(event => event.kind === 'BOMB_EXPLODED' && event.source.eventName === 'bomb_exploded');
    const plants = rows.filter(event => event.kind === 'BOMB_PLANTED');
    const [blast] = explosions;
    const [plant] = plants;
    if (explosions.length !== 1 || plants.length !== 1 || !plant || !blast || plant.tick >= blast.tick) return [];
    const origin = plantedBombEvidence(plant, wire)?.position;
    if (!origin) return [];
    const candidates = rows.flatMap(event => {
      if (event.kind !== 'PLAYER_HURT' || event.source.eventName !== 'player_hurt' || !event.targetId
        || event.actorId !== null || event.localParticipants?.actorId || event.tick <= blast.tick
        || (event.attrs.weapon != null && event.attrs.weapon !== 'planted_c4' && event.attrs.weapon !== 'c4')
        || (event.context?.phase !== 'LIVE' && event.context?.phase !== 'POST_ROUND')) return [];
      const before = state(event.targetId, event.tick - 1);
      const after = state(event.targetId, event.tick);
      if (!before || !after) return [];
      const radial = before.position.map((coordinate, i) => coordinate - origin[i]!);
      const distance = Math.hypot(...radial);
      if (Math.abs(event.tick - blast.tick - distance * tickRate / waveUnitsPerSecond) > arrivalToleranceTicks) return [];
      const hits = rows.filter(row => row.kind === 'PLAYER_HURT' && row.targetId === event.targetId && row.tick === event.tick);
      if (hits.length !== 1 || sampledLanding(before, after, state(event.targetId, event.tick - 2))
        || bulletSlots.has(`${event.targetId}:${event.tick}`)
        || hasNearbyBurningPatch(primary?.wire, event.tick, before.position)
        || rows.some(row => row.kind === 'HE_DETONATE' && Math.abs(row.tick - event.tick) <= 1)) return [];
      let amount = sampledHealthAmounts(before, after, [{ healthAfter: event.attrs.healthAfter,
        reportedDamage: event.attrs.rawHealthDamage }])?.[0];
      if (amount === undefined && before.alive === true && before.pawn === after.pawn
        && before.health !== null && after.health !== null && after.health === event.attrs.healthAfter
        && before.health > after.health && typeof event.attrs.rawHealthDamage === 'number'
        && event.attrs.rawHealthDamage >= before.health - after.health) amount = before.health - after.health;
      if (amount === undefined) return [];
      const next = state(event.targetId, event.tick + 1);
      const impulse = amount === 0 && distance > 0 && next?.pawn === after.pawn
        && outwardImpulse(before, after, next, radial, distance);
      return [{ event, amount, impulse }];
    });
    const nativeSupport = candidates.some(({ event, amount }) => event.attrs.weapon != null && amount > 0);
    const atBlast = [...players].map(player => state(player, blast.tick - 1));
    const alive = atBlast.filter(frame => frame?.alive === true);
    const victims = new Set(candidates.map(({ event }) => event.targetId));
    const completeWave = atBlast.length === 10 && atBlast.every(frame => frame?.alive != null)
      && alive.length >= 2 && alive.length === candidates.length && alive.every(frame => victims.has(frame!.playerId))
      && candidates.some(row => row.amount > 0 || row.impulse);
    return [{ blast, candidates, nativeSupport, completeWave }];
  });
  const calibrated = scenes.some(scene => scene.nativeSupport);
  for (const { blast, candidates, nativeSupport, completeWave } of scenes) {
    for (const { event, amount, impulse } of candidates) {
      if (event.attrs.weapon != null || (event.attrs.hitgroup !== 0 && event.attrs.hitgroupName !== 'generic')) continue;
      if (amount === 0 ? !impulse || (!calibrated && !completeWave) : !nativeSupport && !completeWave) continue;
      bindings.set(event.id, { explosionEventId: blast.id, zeroHp: amount === 0 });
    }
  }
  return bindings;
}

function outwardImpulse(before: EncounterFrame, at: EncounterFrame, after: EncounterFrame,
  radial: number[], distance: number): boolean {
  const projection = (left: EncounterFrame, right: EncounterFrame) => radial.reduce((sum, component, i) =>
    sum + component * (right.position[i]! - left.position[i]!) / distance, 0);
  const displacement = projection(at, after);
  return displacement > 0 && displacement - projection(before, at) > 0.5;
}
