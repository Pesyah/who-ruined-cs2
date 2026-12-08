import { alignDamageScopes, assertMatchRelations, enemyDamageFrameKey, matchDataSchema, type EncounterFrame, type MatchEvent, type PrimaryDemoEvidence,
  type ReplayProjectileOwner, type ServerReconciliation, type StateTransition } from '@who-ruined/contracts';
import { syntheticValidMatch } from '@who-ruined/testkit';
import { describe, expect, it } from 'vitest';
import { recoverLinkedMatchEvents } from '../src/linked-match-recovery.js';
import { reviewMatchCoverage } from '../src/match-coverage.js';

it('keeps unavailable source metadata without creating a round gap, and reports missing equipment only for observed starters', () => {
  const match = syntheticValidMatch();
  const [present, absent] = match.players;
  const round = match.rounds[0]!;
  const input = {
    ...match, rounds: [round], events: [],
    provenance: { ...match.provenance, unreadEventNames: ['item_pickup', 'player_death', 'weapon_fire', 'smokegrenade_expired'] },
  };
  const unread = reviewMatchCoverage(input);
  expect(unread.unreadEventNames).toEqual(input.provenance.unreadEventNames);
  expect(unread.roundsWithGaps).toBe(0);
  const scoped = reviewMatchCoverage(input, [{ roundId: round.id, boundaryComplete: true, players: [
    { playerId: present!.id, classification: 'PRESENT_VERIFIED', startObserved: true, startAlive: true },
    { playerId: absent!.id, classification: 'ABSENT_FULL_ROUND_VERIFIED', startObserved: false, startAlive: null },
  ] }]);
  expect(scoped.rounds[0]?.missingEquipment).toEqual([present!.id]);
  expect(scoped.rounds[0]?.families.find(row => row.family === 'ECONOMY_AND_INVENTORY'))
    .toMatchObject({ status: 'GAP', reasons: ['FREEZE_EQUIPMENT_INCOMPLETE'] });
});

describe('sampled damage encounters', () => {
  const match = syntheticValidMatch();
  const round = match.rounds[0]!;
  const attacker = match.players[0]!;
  const victim = match.players[5]!;
  const tick = round.freezeEndTick! + 10;
  const base: MatchEvent = { id: 'hit', kind: 'PLAYER_HURT', tick, roundId: round.id,
    actorId: null, targetId: victim.id, assisterId: null,
    attrs: { healthAfter: 90, rawHealthDamage: 9, rawArmorDamage: 0, hitgroupName: 'generic', weapon: null },
    context: { phase: 'LIVE', actorTeamId: null, targetTeamId: victim.teamId, actorSide: null,
      targetSide: round.sideByTeamId[victim.teamId] ?? null, aliveByTeamId: null, secondsFromFreezeEnd: null,
      bombState: null, actorEquipmentValue: null, actorMoney: null },
    source: { rowIndex: 5, eventName: 'player_hurt' } };
  const frame = (overrides: Partial<EncounterFrame>): EncounterFrame => ({
    playerId: victim.id, tick, pawn: 20, position: [100, 0, 0], alive: true, health: 90, armor: 100,
    view: null, velocity: null, weaponHandle: null, weaponDefinition: null, magazine: null, hasBomb: null, flashDuration: null,
    ...overrides,
  });
  it('audits a historical null chronology cache only with a readable death stream and bound counter scope', () => {
    const auditMatch = {
      ...match,
      events: [],
      capture: { version: 'demo-capture@1' as const, listedEventNames: ['player_death'], serverCompletedRounds: null },
      serverReconciliation: {
        version: 'server-reconciliation@1' as const, deaths: [], scenarios: [], totals: [],
        rounds: [{
          roundId: round.id, ordinal: round.ordinal, beforeTick: round.freezeEndTick! - 1, throughTick: round.endTick,
          players: [{ playerId: attacker.id, side: round.sideByTeamId[attacker.teamId] === 'T' ? 2 as const : 3 as const,
            official: { kills: 1, deaths: null, assists: null, headshotKills: null,
              damage: null, utilityDamage: null, enemiesFlashed: null }, events: null, afterRecovery: null }],
        }],
      },
    };
    expect(reviewMatchCoverage(auditMatch).chronologyChecks[0]?.players[0]?.residuals.kills).toBe(1);
    expect(reviewMatchCoverage({ ...auditMatch, provenance: { ...match.provenance, unreadEventNames: ['player_death'] } })
      .chronologyChecks).toEqual([]);
    auditMatch.serverReconciliation.rounds[0]!.throughTick--;
    expect(reviewMatchCoverage(auditMatch).chronologyChecks).toEqual([]);
  });
  const fight = (events: MatchEvent[], frames: EncounterFrame[], ballistics?: PrimaryDemoEvidence['ballistics'],
    server?: ServerReconciliation, wire?: PrimaryDemoEvidence['wire']) => {
    const ticks = new Set(frames.map(row => row.tick));
    const primaryEvidence: PrimaryDemoEvidence = { version: 'primary-demo-evidence@1', ...(ballistics ? { ballistics } : {}), ...(wire ? { wire } : {}),
      encounters: { version: 'encounter-observations@1', requestedTicks: ticks.size, skippedTicks: 0, unavailableTicks: 0, frames },
      ...(server ? { enemyDamageFrames: frames.flatMap(row => row.health === null || row.alive === null ? []
        : [{ tick: row.tick, playerId: row.playerId, pawn: row.pawn, health: row.health, alive: row.alive }]) } : {}) };
    const result = recoverLinkedMatchEvents({ events, rounds: match.rounds, tickRate: match.tickRate, transitions: [],
      playerToTeam: new Map(match.players.map(row => [row.id, row.teamId])), primaryEvidence, ...(server ? { server } : {}) });
    const persisted = matchDataSchema.parse(JSON.parse(JSON.stringify({ ...match, events: result.events, primaryEvidence,
      ...(result.server ? { serverReconciliation: result.server } : {}),
      unifiedRecovery: { version: 'unified-recovery@1', propagation: result.summary } })));
    assertMatchRelations(persisted);
    return persisted;
  };
  it('fills missing fields on an existing death using its uniquely bound terminal hit', () => {
    const hurt: MatchEvent = { ...base, actorId: attacker.id,
      attrs: { healthAfter: 0, rawHealthDamage: 100, weapon: 'ak47', hitgroup: 1, friendlyFire: false },
      context: { ...base.context!, actorTeamId: attacker.teamId, actorSide: round.sideByTeamId[attacker.teamId] ?? null } };
    const death: MatchEvent = { ...base, id: 'existing', kind: 'PLAYER_DEATH', attrs: { weapon: 'ak47', headshot: null },
      source: { rowIndex: 6, eventName: 'player_death' } };
    expect(fight([hurt, death], []).events[1]).toMatchObject({
      id: 'existing', actorId: attacker.id, attrs: { headshot: true },
      linkedRecovery: { method: 'RECORDED_DEATH_FROM_HURT', hurtEventId: 'hit', fields: ['ATTACKER', 'HEADSHOT'] },
    });
    expect(fight([hurt, { ...death, attrs: { ...death.attrs, headshot: false } }], []).events[1]?.attrs.headshot).toBe(false);
    expect(fight([hurt, { ...hurt, id: 'competing' }, death], []).events[2]?.linkedRecovery).toBeUndefined();
  });
  it('fills a missing flash assister only when the server credit and a unique active effect agree', () => {
    const supporter = match.players[1]!;
    const rival = match.players[2]!;
    const actorContext = { ...base.context!, actorTeamId: attacker.teamId, actorSide: round.sideByTeamId[attacker.teamId] ?? null };
    const death: MatchEvent = { ...base, id: 'flash-death', kind: 'PLAYER_DEATH', actorId: attacker.id, context: actorContext,
      source: { rowIndex: 8, eventName: 'player_death' }, attrs: { weapon: 'ak47', friendlyFire: false, assistedFlash: true } };
    const flash: MatchEvent = { ...base, id: 'flash', kind: 'PLAYER_BLIND', actorId: supporter.id, context: actorContext,
      tick: tick - 4, attrs: { blindDuration: 1 }, source: { rowIndex: 4, eventName: 'player_blind' } };
    const scope: ServerReconciliation = { version: 'server-reconciliation@1', deaths: [], scenarios: [], totals: [],
      rounds: [{ roundId: round.id, ordinal: round.ordinal, beforeTick: round.freezeEndTick! - 1, throughTick: round.endTick,
        players: [{ playerId: supporter.id, side: 2, events: null, afterRecovery: null,
          official: { assists: 1, deaths: null, kills: null, headshotKills: null, damage: null, utilityDamage: null, enemiesFlashed: null } }] }] };
    expect(fight([flash, death], [], undefined, scope).events[1]).toMatchObject({
      assisterId: supporter.id, assistRecovery: { method: 'SERVER_ASSIST_AND_EFFECT', effect: 'FLASH', eventId: flash.id },
    });
    expect(fight([flash, death, { ...flash, id: 'other-flash', actorId: rival.id }], [], undefined, scope)
      .events.find(row => row.id === death.id)?.assistRecovery).toBeUndefined();
  });
  it('binds a delayed zero-HP C4 impulse to the planted entity and keeps competing damage independent', () => {
    const plant: MatchEvent = { ...base, id: 'plant', actorId: attacker.id, targetId: null, kind: 'BOMB_PLANTED', attrs: {},
      tick: tick - 3, source: { rowIndex: 1, eventName: 'bomb_planted' } };
    const blast: MatchEvent = { ...plant, id: 'blast', actorId: null, kind: 'BOMB_EXPLODED', tick,
      source: { rowIndex: 2, eventName: 'bomb_exploded' } };
    const native: MatchEvent = { ...base, id: 'native', tick: tick + 10, attrs: { ...base.attrs, weapon: 'planted_c4' } };
    const far = match.players[6]!;
    const pushed: MatchEvent = { ...base, id: 'pushed', tick: tick + 20, targetId: far.id,
      attrs: { ...base.attrs, rawHealthDamage: 0 } };
    const frames = [frame({ tick: native.tick - 1, position: [460, 0, 0], health: 100 }),
      frame({ tick: native.tick, position: [460, 0, 0] }),
      frame({ tick: pushed.tick - 1, playerId: far.id, position: [930, 0, 0] }),
      frame({ tick: pushed.tick, playerId: far.id, position: [930, 0, 0] }),
      frame({ tick: pushed.tick + 1, playerId: far.id, position: [932, 0, 0] })];
    const wire: PrimaryDemoEvidence['wire'] = { source: 'demoinfocs@6.0.0-rc.2', connections: [], infernos: [], refundObservations: [],
      plantedBombs: [{ entityId: 31, generation: 1, tick: plant.tick, ownerId: attacker.id, ticking: true, position: [0, 0, 1] }] };
    const result = fight([plant, blast, native, pushed], frames, undefined, undefined, wire);
    expect(result.events.find(row => row.id === plant.id)).toMatchObject({
      attrs: { plantedEntityId: 31, plantedEntityGeneration: 1, x: 0, y: 0, z: 1 }, linkedRecovery: { method: 'PLANTED_BOMB_ENTITY' },
    });
    expect(result.events.find(row => row.id === pushed.id)).toMatchObject({
      actorId: null, recoveryAccepted: true, circumstanceEstimate: { method: 'C4_WAVE', zeroHp: true, explosionEventId: 'blast' },
    });
    const shot = { eventName: 'bullet_damage' as const, rowIndex: 1, tick: pushed.tick, actorId: attacker.id, targetId: far.id, fields: {} };
    const contaminated = fight([plant, blast, native, pushed], frames, [shot], undefined, wire);
    expect(contaminated.events.find(row => row.id === pushed.id)?.circumstanceEstimate).toBeUndefined();
    result.primaryEvidence!.wire!.plantedBombs![0]!.ownerId = victim.id;
    expect(() => assertMatchRelations(result)).toThrow('MATCH_RELATIONSHIP_INVALID');
  });
  it('retains individual hostage, ownership and monetary observations without inferring gameplay rewards', () => {
    const teammate = match.players[1]!;
    const wire: PrimaryDemoEvidence['wire'] = { source: 'demoinfocs@6.0.0-rc.2', connections: [], infernos: [],
      hostageStates: [{ entityId: 7, generation: 1, tick, before: 2, after: 3, leaderId: attacker.id }],
      itemTransfers: [{ entityId: 44, generation: 9, definitionId: 7, previousOwnerId: teammate.id,
        newOwnerId: attacker.id, dropTick: tick - 3, pickupTick: tick }],
      refundObservations: [{ tick, playerId: teammate.id, item: 'AK-47', entityId: 33,
        money: { balanceBefore: 100, balanceAfter: 2800, spentBefore: 2700, spentAfter: 0 } }] };
    const result = fight([], [], undefined, undefined, wire);
    expect(result.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'HOSTAGE_STATE_CHANGED', actorId: attacker.id, tick }),
      expect.objectContaining({ kind: 'ITEM_TRANSFER', actorId: attacker.id, tick }),
      expect.objectContaining({ kind: 'ITEM_REFUND', actorId: teammate.id, attrs: { entityId: 33, item: 'AK-47', cost: 2700 } }),
    ]));
    result.primaryEvidence!.wire!.itemTransfers![0]!.generation = 3;
    expect(() => assertMatchRelations(result)).toThrow('MATCH_RELATIONSHIP_INVALID');
  });
  it('uses ground contact and position when the fall-speed channel is absent', () => {
    const frames = [frame({ tick: tick - 2, position: [100, 0, 21], onGround: false }),
      frame({ tick: tick - 1, position: [100, 0, 9], onGround: false, health: 100 }), frame({ onGround: true })];
    expect(fight([base], frames).events[0]).toMatchObject({ actorId: null, attrs: base.attrs,
      circumstanceEstimate: { method: 'FALL_LANDING', landingTick: tick } });
    expect(fight([base], [...frames.slice(0, 2), frame({ onGround: true, pawn: 21 })]).events[0]?.circumstanceEstimate).toBeUndefined();
    const native: MatchEvent = { ...base, id: 'fall', kind: 'PLAYER_FALL_DAMAGE', attrs: { rawHealthDamage: 9.5 },
      source: { rowIndex: 3, eventName: 'player_falldamage' } };
    const confirmed = fight([base, native], frames);
    expect(confirmed.events[0]).toMatchObject({ actorId: null, attrs: { weapon: 'fall' },
      linkedRecovery: { method: 'HURT_FROM_NATIVE_FALL', fallEventId: 'fall' } });
    expect(confirmed.events.filter(row => row.kind === 'PLAYER_HURT')).toHaveLength(1);
  });
  it('uses native discharge when the clip channel is unavailable and cannot reuse a shot assigned to an adjacent hit', () => {
    const frames = [frame({ tick: tick - 1, health: 100 }), frame({})];
    const fire: MatchEvent = { ...base, id: 'fire', kind: 'WEAPON_FIRE', targetId: null, actorId: attacker.id,
      attrs: { weapon: 'ak47' }, context: { ...base.context!, targetTeamId: null, targetSide: null,
        actorTeamId: attacker.teamId, actorSide: round.sideByTeamId[attacker.teamId] ?? null },
      source: { rowIndex: 2, eventName: 'weapon_fire' } };
    const shot = { eventName: 'fire_bullets' as const, rowIndex: 0, tick, actorId: attacker.id, targetId: null,
      fields: { item_def_index: 7, origin_x: 0, origin_y: 0, origin_z: 64, angles_x: 0, angles_y: 0 } };
    const result = fight([base, fire], frames, [shot]);
    expect(result.events[0]).toMatchObject({ actorId: attacker.id, recoveryAccepted: true, circumstanceEstimate: { method: 'PROJECTILE_WINDOW',
      actorId: attacker.id, weaponFireEventId: 'fire', weaponDefinition: 7 } });
    result.primaryEvidence!.ballistics![0]!.fields.item_def_index = 9;
    expect(() => assertMatchRelations(result)).toThrow('MATCH_RELATIONSHIP_INVALID');
    const earlierHit = { ...base, id: 'earlier-hurt', actorId: attacker.id, attrs: { ...base.attrs, healthAfter: 96, rawHealthDamage: 4 },
      context: { ...base.context!, actorTeamId: attacker.teamId, actorSide: round.sideByTeamId[attacker.teamId] ?? null },
      source: { rowIndex: 4, eventName: 'player_hurt' } };
    const independentHit = { ...base, attrs: { ...base.attrs, rawHealthDamage: 6 } };
    expect(fight([independentHit, earlierHit, fire], frames, [shot]).events[0]?.circumstanceEstimate).toBeUndefined();
  });
  it('uses a matching loss of both HP and armor when C4 has one observed casualty', () => {
    const explosion: MatchEvent = { ...base, id: 'bomb', kind: 'BOMB_EXPLODED', targetId: null, attrs: {},
      context: { ...base.context!, targetTeamId: null, targetSide: null },
      source: { rowIndex: 4, eventName: 'bomb_exploded' } };
    const hurt = { ...base, attrs: { ...base.attrs, rawArmorDamage: 10, armorAfter: 90 } };
    const frames = [frame({ tick: tick - 1, health: 100 }), frame({ armor: 90 })];
    expect(fight([explosion, hurt], frames).events[1]).toMatchObject({ actorId: null,
      circumstanceEstimate: { method: 'C4_EXPLOSION_WINDOW', explosionEventId: 'bomb' } });
    expect(fight([explosion, hurt], [frames[0]!, frame({ armor: 100 })]).events[1]?.circumstanceEstimate).toBeUndefined();
  });

  it('uses actual HP and the joint assignment of two server remainders without forcing ties', () => {
    const secondAttacker = match.players[1]!;
    const secondVictim = match.players[6]!;
    const [first, secondTick] = [tick, tick + 20];
    const next = { ...base, id: 'hit-next', tick: secondTick, targetId: secondVictim.id,
      attrs: { ...base.attrs, healthAfter: 89, rawHealthDamage: 10 } };
    const frames = [frame({ tick: first - 1, health: 100 }), frame({ tick: first }),
      frame({ tick: secondTick - 1, playerId: secondVictim.id, health: 100 }),
      frame({ tick: secondTick, playerId: secondVictim.id, health: 89 })];
    const counters = (latter: number): ServerReconciliation => ({
      version: 'server-reconciliation@1', totals: [], deaths: [], scenarios: [],
      rounds: [{ roundId: round.id, ordinal: round.ordinal, beforeTick: round.freezeEndTick! - 1, throughTick: round.endTick,
        players: match.players.map(player => ({ playerId: player.id, side: player.teamId === attacker.teamId ? 2 : 3,
          official: { kills: null, deaths: null, assists: null, headshotKills: null,
            damage: player === attacker ? 10 : player === secondAttacker ? latter : 0, utilityDamage: null, enemiesFlashed: null },
          events: null, afterRecovery: null })) }],
    });
    const accepted = fight([base, next], frames, undefined, counters(11));
    expect(accepted.events).toMatchObject([
      { actorId: attacker.id, recoveryAccepted: true, circumstanceEstimate: { method: 'ENEMY_DAMAGE_LEDGER', actualHp: 10 } },
      { actorId: secondAttacker.id, recoveryAccepted: true, circumstanceEstimate: { method: 'ENEMY_DAMAGE_LEDGER', actualHp: 11 } },
    ]);
    expect(reviewMatchCoverage(accepted).damageChecks[0]).toMatchObject({
      unclosedHits: 0, unassignedHp: 0, teams: [{ residual: 0 }, { residual: 0 }],
    });
    accepted.serverReconciliation!.rounds[0]!.players[0]!.official.damage = 9;
    expect(() => assertMatchRelations(accepted)).toThrow('MATCH_RELATIONSHIP_INVALID');
    expect(fight([{ ...base, attrs: { ...base.attrs, rawHealthDamage: null } }, next], frames, undefined, counters(11)).events[0])
      .toMatchObject({ actorId: attacker.id, attrs: { rawHealthDamage: null },
        circumstanceEstimate: { method: 'ENEMY_DAMAGE_LEDGER', actualHp: 10 } });
    const zeroHits = Array.from({ length: 18 }, (_, index) => ({ ...base, id: `zero-${index}`, tick: secondTick + 2 + index * 2,
      source: { rowIndex: 50 + index, eventName: 'player_hurt' }, attrs: { ...base.attrs, rawHealthDamage: 0 } }));
    const largerRound = fight([base, next, ...zeroHits],
      frames.concat(zeroHits.flatMap(row => [frame({ tick: row.tick - 1 }), frame({ tick: row.tick })])), undefined, counters(11));
    expect(largerRound.events.slice(0, 2).map(row => row.actorId)).toEqual([attacker.id, secondAttacker.id]);
    const tied = fight([base, { ...next, attrs: base.attrs }],
      [...frames.slice(0, -1), { ...frames.at(-1)!, health: 90 }], undefined, counters(10));
    expect(tied.events.every(row => row.actorId === null && !row.circumstanceEstimate)).toBe(true);
    const incomplete = fight([base, next], frames.slice(1), undefined, counters(11));
    expect(incomplete.events.every(row => row.actorId === null && !row.circumstanceEstimate)).toBe(true);
    const reverse = { ...base, id: 'opposite-side-gap', tick: tick + 24, actorId: victim.id, targetId: attacker.id,
      context: { ...base.context!, actorTeamId: victim.teamId, targetTeamId: attacker.teamId,
        actorSide: round.sideByTeamId[victim.teamId] ?? null, targetSide: round.sideByTeamId[attacker.teamId] ?? null } };
    const partial = fight([base, next, reverse], frames, undefined, counters(11));
    expect(partial.events.slice(0, 2).map(row => row.actorId)).toEqual([attacker.id, secondAttacker.id]);
    expect(reviewMatchCoverage(partial).damageChecks[0]).toMatchObject({
      unclosedHits: 1, teams: [{ residual: 0 }, { residual: null }],
    });
  });
});

it('propagates a confirmed casualty into a provisional C4 attribution without attributing a kill', () => {
  const match = syntheticValidMatch();
  const round = match.rounds[0]!;
  const victim = match.players[0]!;
  const peer = match.players[5]!;
  const makeEvent = (rowIndex: number, eventName: string, kind: string, target: typeof victim | null): MatchEvent => ({
    id: 'event-' + rowIndex, kind, roundId: round.id, tick: round.endTick - 1,
    actorId: null, targetId: target?.id ?? null, assisterId: null,
    attrs: target ? { healthAfter: target === victim ? 0 : 20, rawHealthDamage: 80 } : {},
    source: { rowIndex, eventName },
    context: { phase: 'LIVE', actorTeamId: null, targetTeamId: target?.teamId ?? null, actorSide: null,
      targetSide: target ? round.sideByTeamId[target.teamId] ?? null : null, aliveByTeamId: null, secondsFromFreezeEnd: null,
      bombState: null, actorEquipmentValue: null, actorMoney: null },
  });
  const blast = makeEvent(40, 'bomb_exploded', 'BOMB_EXPLODED', null);
  const hit = makeEvent(41, 'player_hurt', 'PLAYER_HURT', victim);
  const second = makeEvent(42, 'player_hurt', 'PLAYER_HURT', peer);
  const observed = { kills: 0, deaths: 0, assists: 0, headshotKills: 0 };
  const server: ServerReconciliation = {
    version: 'server-reconciliation@1', totals: [], deaths: [], scenarios: [], rounds: [{
      roundId: round.id, ordinal: round.ordinal, beforeTick: round.freezeEndTick! - 1, throughTick: round.endTick,
      players: match.players.map(player => ({ playerId: player.id, side: player.teamId === victim.teamId ? 2 : 3,
        official: { ...observed, deaths: Number(player === victim), damage: null, utilityDamage: null, enemiesFlashed: null },
        events: observed, afterRecovery: observed })),
    }],
  };
  const input = { rounds: match.rounds, tickRate: match.tickRate, server,
    playerToTeam: new Map(match.players.map(row => [row.id, row.teamId])), transitions: [] };
  const recovered = recoverLinkedMatchEvents({ ...input, events: [blast, hit, second] });
  const death = recovered.events.find(event => event.kind === 'PLAYER_DEATH')!;
  expect(death).toMatchObject({ actorId: null, targetId: victim.id, tick: hit.tick,
    linkedRecovery: { method: 'DEATH_FROM_FATAL_HURT_AND_COUNTER', hurtEventId: hit.id } });
  expect(recovered.summary).toMatchObject({ firstWaveFacts: 1, laterWaveFacts: 2, waves: 3 });
  expect(recovered.events.find(event => event.id === hit.id)).toMatchObject({ actorId: null,
    damageSourceEstimate: { status: 'ESTIMATED', cause: 'C4_BLAST', deathEventId: death.id, peerHurtEventId: second.id } });
  expect(recovered.events.find(event => event.id === second.id)).toMatchObject({ actorId: null,
    circumstanceEstimate: { status: 'ESTIMATED', method: 'C4_BURST_PEER', supportedHurtEventId: hit.id } });
  const persisted = matchDataSchema.parse(JSON.parse(JSON.stringify({ ...match, events: recovered.events,
    serverReconciliation: recovered.server, unifiedRecovery: { version: 'unified-recovery@1', propagation: recovered.summary } })));
  expect(() => assertMatchRelations(persisted)).not.toThrow();
  persisted.events.find(event => event.id === hit.id)!.damageSourceEstimate!.peerHurtEventId = hit.id;
  expect(() => assertMatchRelations(persisted)).toThrow('MATCH_RELATIONSHIP_INVALID');
  const singleHit = recoverLinkedMatchEvents({ ...input, events: [blast, hit] });
  expect(singleHit.events.find(event => event.id === hit.id)?.damageSourceEstimate).toBeUndefined();
  expect(singleHit.summary).toMatchObject({ firstWaveFacts: 1, laterWaveFacts: 0 });
});

it('projects exact defuse and equip state once and validates their links after serialization', () => {
  const match = syntheticValidMatch();
  const round = match.rounds[0]!;
  const player = match.players[5]!;
  const event = (id: string, kind: string, tick: number): MatchEvent => ({
    id, kind, roundId: round.id, tick, actorId: player.id, targetId: null, assisterId: null,
    attrs: { site: 'A' },
    context: { phase: 'LIVE', actorTeamId: player.teamId, actorSide: 'CT', targetTeamId: null, targetSide: null,
      secondsFromFreezeEnd: null, aliveByTeamId: null, bombState: 'PLANTED', actorEquipmentValue: null, actorMoney: null },
    source: { rowIndex: tick, eventName: id },
  });
  const plant = event('plant', 'BOMB_PLANTED', 1300);
  const defused = event('defused', 'BOMB_DEFUSED', 1750);
  const active = event('equip', 'ITEM_EQUIP', 1550);
  const observed = (id: string, field: StateTransition['field'], tick: number,
    before: StateTransition['before'], after: StateTransition['after']): StateTransition => ({
    id, field, playerId: player.id, pawnId: 31, before, after, afterTick: tick - 1, throughTick: tick,
    certainty: 'EXACT_TICK', source: 'DEMOPARSER_ENTITY_SNAPSHOTS',
  });
  const defuse = observed('defusing', 'DEFUSING', 1400, false, true);
  const newWeapon = { ...observed('active', 'ACTIVE_WEAPON', 1500, 100, 200), equippedDefinitionId: 7 };
  const duplicate = { ...newWeapon, id: 'later-active', afterTick: 1549, throughTick: 1550 };
  const transitions = [defuse, newWeapon, duplicate];
  const inputs = { rounds: match.rounds, tickRate: match.tickRate, playerToTeam: new Map(match.players.map(row => [row.id, row.teamId])), transitions };
  const result = recoverLinkedMatchEvents({ ...inputs, events: [plant, active, defused] });
  expect(result.events.filter(row => row.linkedRecovery)).toMatchObject([
    { kind: 'BOMB_BEGIN_DEFUSE', tick: 1400, attrs: { site: 'A' } },
    { kind: 'ITEM_EQUIP', tick: 1500, attrs: { weaponDefinitionId: 7 } },
  ]);
  const persisted = matchDataSchema.parse(JSON.parse(JSON.stringify({
    ...match, events: result.events,
    unifiedRecovery: { version: 'unified-recovery@1', propagation: result.summary },
    stateReconstruction: { version: 'state-reconstruction@1', coverage: 'SAMPLED', coarseTicks: 1, fineTicks: 3,
      suspiciousIntervals: 1, exactTransitions: 3, actions: [], estimates: [], transitions },
  })));
  expect(() => assertMatchRelations(persisted)).not.toThrow();
  persisted.events.find(row => row.kind === 'ITEM_EQUIP' && row.linkedRecovery)!.attrs.weaponDefinitionId = 8;
  expect(() => assertMatchRelations(persisted)).toThrow('MATCH_RELATIONSHIP_INVALID');
  const interrupted = recoverLinkedMatchEvents({ ...inputs, events: [plant, event('abort', 'BOMB_ABORT_DEFUSE', 1600), defused] });
  expect(interrupted.events.some(row => row.kind === 'BOMB_BEGIN_DEFUSE')).toBe(false);
  const recordedEquip: MatchEvent = { ...active, tick: 1500, attrs: { item: 'weapon_ak47', weaponDefinitionId: 0 },
    source: { rowIndex: 1500, eventName: 'item_equip' } };
  const exactWeapon = { ...newWeapon, equippedName: 'AK-47' };
  const matched = recoverLinkedMatchEvents({ ...inputs, events: [recordedEquip], transitions: [exactWeapon] });
  expect(matched.events).toMatchObject([{ id: recordedEquip.id, attrs: { weaponDefinitionId: 7, item: 'weapon_ak47' },
    linkedRecovery: { method: 'EQUIP_FIELDS_FROM_WEAPON_STATE', transitionId: exactWeapon.id } }]);
  const incompatible = recoverLinkedMatchEvents({ ...inputs, events: [recordedEquip],
    transitions: [{ ...exactWeapon, equippedName: 'AWP' }] });
  expect(incompatible.events).toEqual([recordedEquip]);
});

it('binds a single anonymous flash to independent target state without rewriting its recorded duration', () => {
  const match = syntheticValidMatch();
  const round = match.rounds[0]!;
  const [actor, target] = [match.players[0]!, match.players[5]!];
  const tick = round.freezeEndTick! + 1;
  const context = { phase: 'LIVE' as const, actorTeamId: null, targetTeamId: null, actorSide: null, targetSide: null,
    secondsFromFreezeEnd: null, aliveByTeamId: null, bombState: null, actorEquipmentValue: null, actorMoney: null };
  const detonation: MatchEvent = { id: 'flash', kind: 'FLASH_DETONATE', tick, roundId: round.id,
    actorId: actor.id, targetId: null, assisterId: null, attrs: {}, context: { ...context, actorTeamId: actor.teamId },
    source: { rowIndex: 1, eventName: 'flashbang_detonate' } };
  const before = { ...detonation, id: 'blind', kind: 'PLAYER_BLIND', actorId: null, attrs: { blindDuration: 2 },
    source: { rowIndex: 2, eventName: 'player_blind' } };
  const state: MatchEvent = { ...before, id: 'flash-state', kind: 'PLAYER_FLASH_STATE', targetId: target.id,
    context: { ...context, targetTeamId: target.teamId },
    source: { rowIndex: 3, eventName: 'parseTicks:flash' },
    recovery: { version: 'player-state-recovery@1', method: 'ADJACENT_FLASH_TICKS', beforeTick: tick - 1, before: 0, after: 2 } };
  const recover = (events: MatchEvent[]) => recoverLinkedMatchEvents({ rounds: match.rounds, tickRate: match.tickRate,
    playerToTeam: new Map(match.players.map(row => [row.id, row.teamId])), transitions: [], events }).events;
  expect(recover([detonation, before, state]).filter(event => event.kind === 'PLAYER_BLIND')).toMatchObject([
    { id: before.id, actorId: actor.id, targetId: target.id, attrs: { blindDuration: 2 },
      linkedRecovery: { method: 'BLIND_FROM_FLASH_STATE', detonationEventId: detonation.id, flashStateEventId: state.id } },
  ]);
  expect(recover([detonation, before, { ...state, id: 'second', targetId: match.players[6]!.id }, state])
    .find(event => event.id === before.id)).toEqual(before);
  const anonymousDetonation = { ...detonation, actorId: null, attrs: { entityId: 183 } };
  const projectile: ReplayProjectileOwner = {
    kind: 'FLASH', entityId: 183, detonationTick: tick,
    observations: [{ tick: tick - 1, actorId: actor.id, position: [1, 2, 3] },
      { tick, actorId: actor.id, position: [1, 2, 3] }],
  };
  const primaryEvidence = { version: 'primary-demo-evidence@1' as const, replayProjectileOwners: [projectile] };
  const result = recoverLinkedMatchEvents({ rounds: match.rounds, tickRate: match.tickRate, transitions: [], primaryEvidence,
    playerToTeam: new Map(match.players.map(row => [row.id, row.teamId])), events: [anonymousDetonation, before, state] });
  expect(result.events).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: detonation.id, actorId: actor.id,
      linkedRecovery: { method: 'REPLAY_PROJECTILE_OWNER', evidenceIndex: 0 } }),
    expect.objectContaining({ id: before.id, actorId: actor.id, targetId: target.id }),
  ]));
  expect(result.summary.laterWaveFacts).toBe(1);
});

it('binds a sampled defuse stop to its sole native attempt without adding an abort event', () => {
  const match = syntheticValidMatch();
  const round = match.rounds[0]!;
  const player = match.players[5]!;
  const event = (id: string, kind: string, tick: number, eventName: string): MatchEvent => ({
    id, kind, roundId: round.id, tick, actorId: player.id, targetId: null, assisterId: null, attrs: {},
    source: { rowIndex: tick, eventName },
    context: { phase: 'LIVE', actorTeamId: player.teamId, actorSide: 'CT', targetTeamId: null, targetSide: null,
      secondsFromFreezeEnd: null, aliveByTeamId: null, bombState: 'PLANTED', actorEquipmentValue: null, actorMoney: null },
  });
  const plant = event('plant', 'BOMB_PLANTED', 1300, 'bomb_planted');
  const begin = event('begin', 'BOMB_BEGIN_DEFUSE', 1400, 'bomb_begindefuse');
  const primaryEvidence = {
    version: 'primary-demo-evidence@1' as const,
    defuseStops: [{ playerId: player.id, pawnHandle: 123, plantTick: 1300, beginTick: 1400,
      lastActiveTick: 1490, firstInactiveTick: 1500 }],
  };
  const input = {
    rounds: match.rounds, tickRate: match.tickRate, playerToTeam: new Map(match.players.map(row => [row.id, row.teamId])),
    transitions: [], events: [plant, begin], primaryEvidence,
  };
  const result = recoverLinkedMatchEvents(input);
  expect(result.events).toEqual([plant, {
    ...begin, linkedRecovery: { method: 'DEFUSE_STOP_FROM_STATE', plantEventId: 'plant', observationIndex: 0 },
  }]);
  const persisted = matchDataSchema.parse(JSON.parse(JSON.stringify({ ...match, events: result.events, primaryEvidence,
    unifiedRecovery: { version: 'unified-recovery@1', propagation: result.summary } })));
  expect(() => assertMatchRelations(persisted)).not.toThrow();
  persisted.events[1]!.linkedRecovery = { method: 'DEFUSE_STOP_FROM_STATE', plantEventId: 'plant', observationIndex: 1 };
  expect(() => assertMatchRelations(persisted)).toThrow('MATCH_RELATIONSHIP_INVALID');
  const abort = event('abort', 'BOMB_ABORT_DEFUSE', 1495, 'bomb_abortdefuse');
  const checked = recoverLinkedMatchEvents({ ...input, events: [plant, begin, abort] });
  expect(checked.events).toEqual([plant, begin, abort]);
});

it('splits a deferred damage counter across measured rounds without a prior counter scope', () => {
  const match = syntheticValidMatch();
  const [previous, current] = match.rounds;
  const actor = match.players[0]!;
  const target = match.players.find(player => player.teamId !== actor.teamId)!;
  const official = { kills: null, deaths: null, assists: null, headshotKills: null, utilityDamage: null, enemiesFlashed: null };
  const scope: ServerReconciliation['rounds'][number] = {
    roundId: current!.id, ordinal: current!.ordinal, beforeTick: current!.freezeEndTick! - 1, throughTick: current!.endTick,
    players: [actor, target].map(player => ({ playerId: player.id, side: current!.sideByTeamId[player.teamId] === 'T' ? 2 : 3,
      events: null, afterRecovery: null, official: { ...official, damage: player === actor ? 87 : null } })),
  };
  const events = [previous!, current!].map((round, index): MatchEvent => ({
    id: 'hit-' + index, kind: 'PLAYER_HURT', tick: round.freezeEndTick! + 1, roundId: round.id,
    actorId: actor.id, targetId: target.id, assisterId: null,
    attrs: { rawHealthDamage: index === 0 ? 61 : 26, healthAfter: index === 0 ? 39 : 74 },
    context: { phase: 'LIVE', actorTeamId: actor.teamId, targetTeamId: target.teamId, actorSide: null, targetSide: null,
      aliveByTeamId: null, secondsFromFreezeEnd: null, actorEquipmentValue: null, actorMoney: null, bombState: null },
    source: { eventName: 'player_hurt', rowIndex: index },
  }));
  const frames = new Map(events.flatMap((event, index) => [[event.tick - 1, 100], [event.tick, index === 0 ? 39 : 74]]
    .map(([tick, health]) => [enemyDamageFrameKey(target.id, tick!), { playerId: target.id, tick: tick!, health: health!, alive: true, pawn: 1 }] as const)));
  const counters = [previous!.freezeEndTick! - 1, previous!.endTick, scope.beforeTick, scope.throughTick - 1, scope.throughTick]
    .map((tick, index) => ({ tick, playerId: actor.id, damage: index === 4 ? 504 : 417 }));
  const teams = new Map(match.players.map(player => [player.id, player.teamId]));
  const aligned = alignDamageScopes(match.rounds, [scope], events, frames, counters, teams);
  expect(aligned.carries).toEqual([{ playerId: actor.id, roundId: current!.id, previousRoundId: previous!.id, amount: 61 }]);
  expect(aligned.aligned.get(previous!.id)?.players[0]?.official.damage).toBe(61);
  expect(aligned.aligned.get(current!.id)?.players[0]?.official.damage).toBe(26);
  expect(scope.players[0]?.official.damage).toBe(87);
  expect(alignDamageScopes(match.rounds, [scope], events, frames, counters.slice(1), teams).carries).toEqual([]);
  const competing = { ...events[1]!, actorId: null };
  expect(alignDamageScopes(match.rounds, [scope], [events[0]!, competing], frames, counters, teams).carries).toEqual([]);
});
