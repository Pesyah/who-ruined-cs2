import type { CanonicalMatchResult, EvpReport, MatchStatistics, PlayerRadarWithConfirmedEvidence } from '@who-ruined/contracts';
import { playerRoundScope, prepareMatchStatistics, type PreparedMatchStatistics } from '@who-ruined/features';
import { buildPlayerRadar } from '../player-radar.js';
import { projectMatchMeasurements } from './profile-measurements.js';
import { preparePlayerStyleProjection } from './projection.js';
import type { PlayerStyleReplayWeapon } from './replay-weapon.js';

export function projectCanonicalStatistics(
  canonical: CanonicalMatchResult, evp: EvpReport | null,
  prepared?: PreparedMatchStatistics, replayWeapons?: PlayerStyleReplayWeapon,
): MatchStatistics {
  const { match } = canonical.artifact;
  const seed = canonical.schemaVersion === 'match-result@2' ? canonical.internal.recomputeSeed : undefined;
  const facts = prepared ?? prepareMatchStatistics(match, seed ? playerRoundScope(seed.profiles, seed.roundStarts) : undefined);
  let radar: PlayerRadarWithConfirmedEvidence | null = null;
  try {
    radar = buildPlayerRadar(canonical, evp, true, prepared);
  } catch (error) {
    if (!(error instanceof Error && error.name === 'ZodError')) throw error;
  }
  const publication = canonical.schemaVersion === 'match-result@2'
    ? projectMatchMeasurements(canonical, new Date(canonical.createdAt), '0', evp, radar, facts) : null;
  const style = preparePlayerStyleProjection({
    match, canonical, radar, evp, publication, ...(replayWeapons ? { replayWeapons } : {}),
  }, facts);
  return {
    schemaVersion: 'match-statistics@1',
    style: { MATCH: style('MATCH'), T: style('T'), CT: style('CT') },
    profilePlayers: publication?.players ?? [],
    ...(radar ? { classicRadar: radar } : {}),
  };
}
