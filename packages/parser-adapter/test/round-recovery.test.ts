
import { describe, expect, it, vi } from 'vitest';
import { normalizeSnapshot } from '@who-ruined/match-domain';
import { parseDemoMatchSnapshot, readParticipationEvidenceFacts, toNormalizationInput, validateParsedMatchSnapshotEnvelope, type DemoParserPort, type UnknownRow } from '../src/index.js';

const roster = Array.from({ length: 10 }, (_, index) => ({
  steamid: `7656119800000100${index}`, team_number: index < 5 ? 2 : 3,
}));
const event = (event_name: string, tick: number) => ({ event_name, tick });
const death = { ...event('player_death', 640), attacker_steamid: roster[0]!.steamid, user_steamid: roster[9]!.steamid };
const baseRows = [event('cs_win_panel_match', 960), death, event('player_hurt', 639), event('smokegrenade_detonate', 480)];

function fixture(rows: typeof baseRows, options: { wrongWinner?: boolean; missingScore?: boolean; startsInFreeze?: boolean; fail?: string; source2?: boolean } = {}) {
  const parseTicks = vi.fn<DemoParserPort['parseTicks']>((_path, props, ticks) => (ticks ?? []).flatMap((tick): UnknownRow[] => {
    if (props.includes('is_freeze_period')) return [{
      tick, is_warmup_period: !options.startsInFreeze && tick < 50,
      is_freeze_period: (options.startsInFreeze || tick >= 64) && tick < 360 || tick >= 640,
      is_match_started: (options.startsInFreeze || tick >= 65) && tick < 640, total_rounds_played: tick >= 640 ? 1 : 0,
      round_win_status: tick >= 640 ? (options.wrongWinner ? 3 : 2) : 0,
    }];
    return roster.map(player => ({
      tick, steamid: player.steamid, team_num: player.team_number,
      team_rounds_total: options.missingScore && tick === 640 ? null : Number(player.team_number === 2 && tick >= 640),
      game_time: tick / 64, is_alive: true,
    }));
  }));
  const parseEvents = vi.fn<DemoParserPort['parseEvents']>((_path, names) => {
    if (options.fail && names.includes(options.fail)) throw new Error('test unread event stream');
    return rows.filter(row => names.includes(row.event_name));
  });
  const parser: DemoParserPort = {
    parseHeader: () => ({ map_name: 'de_test', ...(options.source2 ? { demo_version_name: 'valve_demo_2' } : {}) }),
    parsePlayerInfo: () => roster,
    listGameEvents: () => rows.map(row => row.event_name),
    parseTicks,
    parseEvents,
  };
  const load = () => {
    const envelope = parseDemoMatchSnapshot('synthetic.dem', parser);
    const { snapshot, participation } = validateParsedMatchSnapshotEnvelope(JSON.parse(JSON.stringify(envelope)));
    const match = normalizeSnapshot(toNormalizationInput({ matchId: 'm', fileSha256: 'a'.repeat(64), snapshot }));
    return { snapshot, match, participation };
  };
  return { load, parseTicks, parseEvents };
}

describe('bounded round and event recovery', () => {
  it('validates a round with a disconnected roster member and admits a missing freeze value from the correct server property', () => {
    const { load, parseTicks } = fixture([event('round_prestart', 64), event('round_freeze_end', 360), event('round_officially_ended', 912)], { source2: true });
    const freezeProperty = 'CCSPlayerPawn.m_unFreezetimeEndEquipmentValue';
    const active = roster.slice(1);
    parseTicks.mockImplementation((_path, props, ticks) => (ticks ?? []).flatMap(tick => active.map((player, index) => ({
      tick, steamid: player.steamid, team_num: player.team_number,
      team_rounds_total: Number(player.team_number === 2 && tick >= 912),
      game_time: tick / 64, is_alive: true,
      current_equip_value: index === 0 ? null : 800,
      ...(props.includes(freezeProperty) ? { [freezeProperty]: 750 } : {}),
    }))));
    const { match } = load();
    expect(match.players).toHaveLength(10);
    expect(match.rounds[0]).toMatchObject({ isValid: true, winnerSide: 'T', liveStartPlayerIds: active.map(player => player.steamid) });
    expect(match.events.filter(row => row.kind === 'ECONOMY_SNAPSHOT')).toHaveLength(9);
    expect(match.events.find(row => row.kind === 'ECONOMY_SNAPSHOT' && row.actorId === active[0]!.steamid)?.attrs)
      .toMatchObject({ equipmentValue: 750, equipmentValueSource: 'SERVER_FREEZE_END_EQUIPMENT_VALUE' });
  });
  it('does not scan round state when all original boundaries are present', () => {
    const { load, parseTicks, parseEvents } = fixture([
      event('round_prestart', 64), event('round_freeze_end', 360), event('round_officially_ended', 912), ...baseRows,
    ]);
    const { snapshot, match } = load();
    expect(parseEvents).toHaveBeenCalledTimes(1);
    expect(parseTicks.mock.calls.filter(([, props]) => props.includes('is_freeze_period'))).toHaveLength(0);
    expect(snapshot.observedRounds).toBeUndefined();
    expect(match.rounds[0]).toMatchObject({ isValid: true, endTick: 912 });
    expect(match.rounds[0]?.recovery).toBeUndefined();
  });

  it('recovers all three exact boundaries and binds the kill at the terminal tick once', () => {
    const { load, parseTicks } = fixture(baseRows);
    const { snapshot, match } = load();
    expect(parseTicks.mock.calls.filter(([, props]) => props.includes('is_freeze_period'))).toHaveLength(2);
    expect(snapshot.observedRounds).toEqual([
      { ordinal: 1, startTick: 64, freezeEndTick: 360, liveEndTick: 640, winnerSideNumber: 2 },
    ]);
    expect(match.rounds).toMatchObject([{
      startTick: 64, freezeEndTick: 360, endTick: 640, isValid: true, winnerSide: 'T',
      recovery: { version: 'round-recovery@1', start: { ticks: [63, 64] }, freezeEnd: { ticks: [359, 360] }, liveEnd: { ticks: [639, 640] } },
    }]);
    expect(match.events.filter(row => row.kind === 'PLAYER_DEATH')).toHaveLength(1);
  });

  it.each([{ wrongWinner: true }, { missingScore: true }])('declines uncorroborated state recovery: %j', (options) => {
    const { match } = fixture(baseRows, options).load();
    expect(match.rounds).toEqual([]);
  });

  it('keeps the verified live interval when the recording opens during freeze time', () => {
    const { match } = fixture(baseRows, { startsInFreeze: true }).load();
    expect(match.rounds).toMatchObject([{
      startTick: 360, freezeEndTick: 360, endTick: 640, isValid: true,
      recovery: { start: { status: 'UNAVAILABLE', reason: 'PRE_LIVE_START_UNOBSERVED' } },
    }]);
  });

  it('retains the round with a bounded end when the next observed start confirms its score', () => {
    const { load, parseTicks } = fixture([
      event('round_prestart', 64), event('round_freeze_end', 360), death,
      event('round_prestart', 800), event('round_freeze_end', 900), event('round_officially_ended', 1200),
    ]);
    function withScore(confirm: boolean) {
      parseTicks.mockImplementation((_path, props, ticks) => {
        if (props.includes('is_freeze_period')) return [];
        return (ticks ?? []).flatMap(tick => roster.map(player => ({
          tick, steamid: player.steamid, team_num: player.team_number,
          team_rounds_total: player.team_number === 2 ? (tick >= 1200 ? 2 : Number(confirm && tick >= 800)) : 0,
          game_time: tick / 64, is_alive: true,
        })));
      });
      return load().match;
    }
    expect(withScore(true).rounds[0]).toMatchObject({ isValid: true, endTick: 799, recovery: { liveEnd: {
      status: 'ESTIMATED', source: 'NEXT_START_WITH_SCORE', afterTick: 360, throughTick: 800,
    } } });
    expect(withScore(false).rounds.some(round => round.freezeEndTick === 360)).toBe(false);
  });

  it('retains independently decoded rows and marks a failed optional event group unavailable', () => {
    const { load, parseEvents } = fixture([
      event('round_prestart', 64), event('round_freeze_end', 360), event('round_officially_ended', 912),
      event('player_hurt', 640), death, event('smokegrenade_detonate', 480),
    ], { fail: 'smokegrenade_detonate' });
    const { match, snapshot } = load();
    expect(parseEvents).toHaveBeenCalledTimes(4);
    expect(snapshot.unreadEventNames).toEqual(['smokegrenade_detonate']);
    expect(match.provenance.unreadEventNames).toEqual(['smokegrenade_detonate']);
    expect(match.events.filter(row => row.kind === 'PLAYER_DEATH')).toHaveLength(1);
    expect(match.rounds[0]?.isValid).toBe(true);
    expect(snapshot.events.filter(row => row.tick === 640).map(row => row.event_name)).toEqual(['player_hurt', 'player_death']);
  });

  it('keeps the primary match snapshot when the lifecycle supplement fails', () => {
    const { match, snapshot, participation } = fixture([
      event('round_prestart', 64), event('round_freeze_end', 360), event('round_officially_ended', 912),
      event('player_spawn', 80), ...baseRows,
    ], { fail: 'player_spawn' }).load();
    expect(participation.unread).toMatchObject({ evidenceLifecycle: true, preparedLifecycle: true });
    expect(readParticipationEvidenceFacts(snapshot, participation).lifecycleEventNames).toEqual([]);
    expect(match.rounds[0]?.isValid).toBe(true);
  });

  it('does not publish an all-zero scoreboard when death decoding fails', () => {
    const { match } = fixture([
      event('round_prestart', 64), event('round_freeze_end', 360), event('round_officially_ended', 912), ...baseRows,
    ], { fail: 'player_death' }).load();
    expect(match.quality).toBe('PARTIAL');
    expect(match.players.every(row => row.scoreboard === undefined)).toBe(true);
    expect(match.qualityIssues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'DEATH_EVENTS_UNREAD' })]));
    expect(match.events.some(row => row.kind === 'PLAYER_HURT')).toBe(true);
  });
});
