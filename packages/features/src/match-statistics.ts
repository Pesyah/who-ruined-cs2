import type { MatchData, MatchEvent } from '@who-ruined/contracts';
import { measureEnemyDamage, prepareDamageMeasurements } from './damage.js';
import { isEnemyKill, measureKastRounds, statisticsTrades, type PlayerRoundScope } from './kast.js';

/** Reuse the same round facts when consumers slice the match into different scopes. */
export function prepareMatchStatistics(match: MatchData, participation?: PlayerRoundScope) {
  const validRoundIds = new Set(match.rounds.filter(round => round.isValid).map(round => round.id));
  const hp = prepareDamageMeasurements(match, validRoundIds);
  const trades = statisticsTrades(match);
  type Hit = Parameters<NonNullable<Parameters<typeof measureEnemyDamage>[3]>>;
  const damageByPlayer = new Map<string, { rounds: ReturnType<typeof measureEnemyDamage>; hits: Hit[] }>();
  const live = match.events.filter(event => validRoundIds.has(event.roundId) && event.context?.phase === 'LIVE'
    && event.kind !== 'PLAYER_DEATH_NONLIVE');
  const deaths = live.filter(event => event.kind === 'PLAYER_DEATH').sort((a, b) =>
    a.tick - b.tick || a.source.rowIndex - b.source.rowIndex);
  const teams = new Map(match.players.map(player => [player.id, player.teamId]));
  const enemyKillIds = new Set(deaths.filter(event => isEnemyKill(event, teams)).map(event => event.id));
  const deathsByRound = new Map<string, MatchEvent[]>();
  for (const event of deaths) {
    const round = deathsByRound.get(event.roundId);
    if (round) round.push(event);
    else deathsByRound.set(event.roundId, [event]);
  }
  const kast = measureKastRounds(match, participation, trades.links, enemyKillIds);
  return {
    participation, hp, live, deaths, deathsByRound, enemyKillIds, trades, kast,
    damage(playerId: string, roundIds: ReadonlySet<string>, observe?: (...hit: Hit) => void) {
      let prepared = damageByPlayer.get(playerId);
      if (!prepared) {
        const hits: Hit[] = [];
        const rounds = measureEnemyDamage(match, playerId, validRoundIds, (...hit) => hits.push(hit), hp);
        prepared = { rounds, hits };
        damageByPlayer.set(playerId, prepared);
      }
      if (observe) for (const hit of prepared.hits) if (roundIds.has(hit[0].roundId)) observe(...hit);
      return prepared.rounds.filter(round => roundIds.has(round.roundId));
    },
  };
}

export type PreparedMatchStatistics = ReturnType<typeof prepareMatchStatistics>;
