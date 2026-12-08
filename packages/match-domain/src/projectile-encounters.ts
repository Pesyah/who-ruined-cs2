import { isPlayerDamageWeapon, projectileWindowTicks, sampledHealthSequence, sampledLanding,
  type EncounterFrame, type MatchEvent, type PrimaryDemoEvidence } from '@who-ruined/contracts';

type Shot = NonNullable<PrimaryDemoEvidence['ballistics']>[number];
export type ProjectileCandidate = {
  actorId: string;
  shotRowIndex: number;
  shotTick: number;
  tickDelta: number;
  weaponDefinition: number;
  horizontalError: number;
  contactHeight: number;
  magazineDrop: boolean;
  weaponFireEventId?: string;
  corroboratedWeapon: boolean;
};

const degrees = Math.PI / 180;
const nonFirearm = /^(?:hegrenade|inferno|molotov|incgrenade|knife.*|bayonet|taser)$/u;

export function plausibleProjectileCandidates(candidates: readonly ProjectileCandidate[]): ProjectileCandidate[] {
  return candidates.filter(row => row.horizontalError <= 10 && row.contactHeight >= -16 && row.contactHeight <= 88
    && (row.tickDelta === 0 ? row.magazineDrop || row.weaponFireEventId :
      row.magazineDrop && row.weaponFireEventId)
    && (row.corroboratedWeapon || row.weaponFireEventId));
}

export function selectProjectileCandidate(eligible: readonly ProjectileCandidate[]): ProjectileCandidate | undefined {
  // Compare distinct lines of support. Small differences in ray error cannot decide ownership.
  const support = (row: ProjectileCandidate) =>
    Number(row.tickDelta === 0) + Number(row.magazineDrop) + Number(row.weaponFireEventId !== undefined);
  const ranked = [...eligible]
    .sort((a, b) => support(b) - support(a) || a.horizontalError - b.horizontalError || a.shotRowIndex - b.shotRowIndex);
  const [best] = ranked;
  if (!best || ranked.some(row => support(row) === support(best)
    && (row.actorId !== best.actorId || row.weaponDefinition !== best.weaponDefinition))) return;
  return best;
}

/** Source 2's shot origin and orientation describe the initial ray, not its path through the map. */
export function indexProjectileEncounters(
  frames: readonly EncounterFrame[], ballistics: readonly Shot[], discharges: readonly MatchEvent[],
) {
  const states = new Map(frames.map(frame => [`${frame.tick}:${frame.playerId}`, frame]));
  const fires = new Map<string, MatchEvent | null>();
  for (const event of discharges) {
    if (!event.actorId || !isPlayerDamageWeapon(event.attrs.weapon) || nonFirearm.test(event.attrs.weapon)) continue;
    const key = `${event.roundId}:${event.tick}:${event.actorId}`;
    fires.set(key, fires.has(key) ? null : event);
  }
  const byTick = new Map<number, Shot[]>();
  for (const shot of ballistics) {
    if (shot.eventName !== 'fire_bullets' || shot.actorId === null) continue;
    const acrossTick = byTick.get(shot.tick) ?? [];
    acrossTick.push(shot);
    byTick.set(shot.tick, acrossTick);
  }
  const state = (playerId: string, tick: number) => states.get(`${tick}:${playerId}`);
  const number = (shot: Shot, field: string) => {
    const value = shot.fields[field];
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  };
  return {
    state,
    healthSequence(hits: readonly MatchEvent[]): boolean {
      const first = hits[0];
      if (!first?.targetId) return false;
      return sampledHealthSequence(state(first.targetId, first.tick - 1), state(first.targetId, first.tick),
        hits.map(event => ({ healthAfter: event.attrs.healthAfter, reportedDamage: event.attrs.rawHealthDamage })));
    },
    landing(hit: MatchEvent): number | undefined {
      if (!hit.targetId || hit.attrs.rawArmorDamage !== 0 || hit.attrs.weapon != null
        || (hit.attrs.hitgroup !== 0 && hit.attrs.hitgroupName !== 'generic')) return;
      const target = hit.targetId;
      return [hit.tick, hit.tick + 1].find(tick => sampledLanding(state(target, tick - 1), state(target, tick), state(target, tick - 2)));
    },
    candidates(hit: MatchEvent): ProjectileCandidate[] {
      if (hit.kind !== 'PLAYER_HURT' || hit.targetId === null || typeof hit.attrs.healthAfter !== 'number'
        || (typeof hit.attrs.weapon === 'string' && (!isPlayerDamageWeapon(hit.attrs.weapon) || nonFirearm.test(hit.attrs.weapon)))) return [];
      const victim = state(hit.targetId, hit.tick - 1);
      if (!victim || victim.alive !== true) return [];
      const candidates: ProjectileCandidate[] = [];
      for (let tick = hit.tick - projectileWindowTicks; tick <= hit.tick; tick++) {
        for (const shot of byTick.get(tick) ?? []) {
          const actor = shot.actorId;
          if (!actor || actor === hit.targetId) continue;
          const shooter = state(actor, tick - 1);
          const handle = number(shot, 'weapon_id');
          const weapon = number(shot, 'item_def_index');
          if (shooter?.alive === false || weapon === null || !Number.isSafeInteger(weapon) || weapon <= 0
            || (shooter?.weaponHandle != null && handle !== null && shooter.weaponHandle !== handle)
            || (shooter?.weaponDefinition != null && shooter.weaponDefinition !== weapon)) continue;
          const x = number(shot, 'origin_x'), y = number(shot, 'origin_y'), z = number(shot, 'origin_z');
          const yaw = number(shot, 'angles_y'), pitch = number(shot, 'angles_x');
          if (x === null || y === null || z === null || yaw === null || pitch === null) continue;
          const dx = victim.position[0] - x;
          const dy = victim.position[1] - y;
          const azimuth = yaw * degrees;
          const forward = dx * Math.cos(azimuth) + dy * Math.sin(azimuth);
          if (forward <= 0) continue;
          const side = dy * Math.cos(azimuth) - dx * Math.sin(azimuth);
          const after = state(actor, tick + 1);
          const fire = fires.get(`${hit.roundId}:${tick}:${actor}`);
          candidates.push({ actorId: actor, shotRowIndex: shot.rowIndex, shotTick: tick, tickDelta: tick - hit.tick,
            weaponDefinition: weapon, horizontalError: Math.atan2(Math.abs(side), forward) / degrees,
            contactHeight: z - Math.tan(pitch * degrees) * forward - victim.position[2],
            corroboratedWeapon: shooter?.weaponHandle != null && shooter.weaponHandle === handle
              && shooter.weaponDefinition === weapon,
            magazineDrop: Boolean(shooter && after && handle !== null && after.pawn === shooter.pawn
              && shooter.weaponHandle === handle && after.weaponHandle === handle && after.magazine !== null
              && shooter.magazine !== null && after.magazine < shooter.magazine),
            ...(fire ? { weaponFireEventId: fire.id } : {}) });
        }
      }
      return candidates;
    },
  };
}
