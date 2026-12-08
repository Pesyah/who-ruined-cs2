import type { MatchData } from '@who-ruined/contracts';
import {
  PARTICIPATION_FAMILY_POLICY,
  projectParticipationRatings,
  selectParticipationAwards,
  type ParticipationEpisodeContribution,
  type ParticipationRatingPreparedProfile,
  type ParticipationRatingProjection,
} from '../index.js';

import { buildCanonicalTradeLinks, type CanonicalTradeLink, type CanonicalTradeResult, type SameTickPolicy } from '@who-ruined/features';

export { buildCanonicalTradeLinks, H2_E2_TRADE_CONTRACT_VERSION, type CanonicalTradeLink, type CanonicalTradeResult, type SameTickPolicy } from '@who-ruined/features';
export const H2_E2_EXPERIMENT_VERSION = 'h2-e2-death-neutralization@1-research' as const;
export type H2E2ResearchProfile = ParticipationRatingPreparedProfile & {
  countedRoundIds: readonly string[];
};

export type H2E2Variant = {
  projections: ParticipationRatingProjection[];
  hypotheticalAwards: ReturnType<typeof selectParticipationAwards>;
};

export type H2E2Experiment = {
  schemaVersion: typeof H2_E2_EXPERIMENT_VERSION;
  trades: CanonicalTradeResult;
  baseline: H2E2Variant;
  canonicalOnly: H2E2Variant | null;
  tradedDeathNeutralized: H2E2Variant | null;
  neutralizedAnchorsByPlayer: Record<string, string[]>;
  contextAnchorByRevengeEventId: Record<string, string>;
  unavailableContextEventIds: string[];
};

function scoreInput(profile: H2E2ResearchProfile): ParticipationRatingPreparedProfile {
  return {
    profileKey: profile.profileKey,
    playerId: profile.playerId,
    teamId: profile.teamId,
    status: profile.status,
    reason: profile.reason,
    prepared: profile.prepared,
  };
}

function teamScores(match: MatchData): Array<{ teamId: string; score: number | null }> {
  const lastRound = [...match.rounds]
    .filter((round) => round.isValid)
    .sort((left, right) => right.ordinal - left.ordinal)[0];
  return match.teams.map((team) => ({
    teamId: team.id,
    score: lastRound?.scoreAfter[team.id] ?? null,
  }));
}

function variant(
  match: MatchData,
  profiles: readonly H2E2ResearchProfile[],
): H2E2Variant {
  const projections = projectParticipationRatings(profiles.map(scoreInput));
  return {
    projections,
    hypotheticalAwards: selectParticipationAwards(projections, teamScores(match)),
  };
}

function cloneProfiles(profiles: readonly H2E2ResearchProfile[]): H2E2ResearchProfile[] {
  return structuredClone([...profiles]);
}

function withoutTradeTags(episode: ParticipationEpisodeContribution): ParticipationEpisodeContribution {
  return {
    ...episode,
    tags: episode.tags.filter((tag) => tag !== 'TRADE' && tag !== 'FAST_TRADE'),
  };
}

function retagProfile(profile: H2E2ResearchProfile): void {
  for (const row of [profile.prepared.p4BPlus, profile.prepared.p4CPlus]) {
    if (row.episodeContributions) {
      row.episodeContributions = row.episodeContributions.map(withoutTradeTags);
    }
  }
}

function findContextAnchor(
  match: MatchData,
  profile: H2E2ResearchProfile,
  link: CanonicalTradeLink,
): string | null {
  const episodes = profile.prepared.p4BPlus.episodeContributions ?? [];
  const positiveAnchors = new Set(episodes
    .filter((episode) => episode.base > 0 && (episode.family === 'COMBAT' || episode.family === 'SUPPORT'))
    .map((episode) => episode.anchorId));
  if (positiveAnchors.has(link.revengeDeathEventId)) return link.revengeDeathEventId;
  const death = match.events.find((event) => event.id === link.revengeDeathEventId);
  if (!death) return null;
  const candidates = match.events.filter((event) => (
    event.kind === 'PLAYER_HURT'
    && positiveAnchors.has(event.id)
    && event.roundId === death.roundId
    && event.actorId === death.actorId
    && event.targetId === death.targetId
    && event.attrs.healthAfter === 0
    && (event.tick < death.tick
      || (event.tick === death.tick && event.source.rowIndex < death.source.rowIndex))
    && death.tick - event.tick <= 1
  ));
  return candidates.length === 1 ? candidates[0]!.id : null;
}

function addTradeTag(
  profile: H2E2ResearchProfile,
  anchorId: string,
  fast: boolean,
): void {
  for (const row of [profile.prepared.p4BPlus, profile.prepared.p4CPlus]) {
    const episode = row.episodeContributions?.find((candidate) => candidate.anchorId === anchorId);
    if (!episode) continue;
    episode.tags = [...new Set([...episode.tags, 'TRADE', ...(fast ? ['FAST_TRADE'] : [])])].sort();
  }
}

export function neutralizeDeathAnchor(
  profile: H2E2ResearchProfile, anchorId: string, mode: 'REMOVE_ANCHOR' | 'DEBIT_ONLY' = 'REMOVE_ANCHOR',
): { base: number; applied: number; clipped: boolean } | null {
  const { p4BPlus, p4CPlus } = profile.prepared;
  const objectiveOnlyUnknown = profile.prepared.scenario === 'UNKNOWN'
    && p4CPlus.status === 'UNKNOWN_APPLICABILITY' && p4CPlus.reason === 'SCENARIO_UNKNOWN';
  const rows = objectiveOnlyUnknown ? [p4BPlus] : [p4BPlus, p4CPlus];
  const edits = [];
  for (const row of rows) {
    const episodes = row.episodeContributions;
    const current = row.familyContributions?.DEATH_RELATED;
    const anchors = episodes?.filter((episode) => episode.anchorId === anchorId);
    const anchor = anchors?.length === 1 ? anchors[0] : undefined;
    if (row.status !== 'CALCULATED_RESEARCH_ONLY' || !episodes || current === undefined || !Number.isFinite(current)
      || anchor?.chosenAxis !== 'ownDeaths' || anchor.family !== 'DEATH_RELATED'
      || !Number.isFinite(anchor.base) || anchor.base >= 0) return null;
    edits.push({ row, episodes, current, anchor });
  }
  const base = edits[0]!.anchor.base;
  const current = edits[0]!.current;
  if (edits.some((edit) => edit.anchor.base !== base || edit.current !== current)) return null;
  const requested = -base * PARTICIPATION_FAMILY_POLICY.scoreScale;
  // Keep already-positive centering intact. The E7 neutralization may clear a
  // debit, but cannot create a new positive physical family contribution.
  const applied = mode === 'DEBIT_ONLY' ? Math.min(requested, Math.max(0, -current)) : requested;
  if (applied === 0) return { base, applied, clipped: true };
  for (const { row, episodes, current, anchor } of edits) {
    row.episodeContributions = episodes.filter((episode) => episode !== anchor);
    row.familyContributions = {
      ...row.familyContributions,
      DEATH_RELATED: current + applied,
    };
  }
  return { base, applied, clipped: applied < requested };
}

export function evaluateH2E2Experiment(
  match: MatchData,
  profiles: readonly H2E2ResearchProfile[],
  options: { sameTickPolicy?: SameTickPolicy } = {},
): H2E2Experiment {
  const trades = buildCanonicalTradeLinks(match, options);
  const baseline = variant(match, profiles);
  if (trades.availability.status !== 'AVAILABLE') {
    return {
      schemaVersion: H2_E2_EXPERIMENT_VERSION,
      trades,
      baseline,
      canonicalOnly: null,
      tradedDeathNeutralized: null,
      neutralizedAnchorsByPlayer: {},
      contextAnchorByRevengeEventId: {},
      unavailableContextEventIds: [],
    };
  }

  const canonicalProfiles = cloneProfiles(profiles);
  for (const profile of canonicalProfiles) retagProfile(profile);
  const profileByPlayer = new Map(canonicalProfiles.map((profile) => [profile.playerId, profile]));
  const contextAnchorByRevengeEventId: Record<string, string> = {};
  const unavailableContextEventIds: string[] = [];

  for (const link of trades.links) {
    const trader = profileByPlayer.get(link.traderPlayerId);
    if (!trader || trader.status !== 'ELIGIBLE' || !trader.countedRoundIds.includes(link.roundId)) continue;
    const anchorId = findContextAnchor(match, trader, link);
    if (!anchorId) {
      unavailableContextEventIds.push(link.revengeDeathEventId);
      continue;
    }
    contextAnchorByRevengeEventId[link.revengeDeathEventId] = anchorId;
    addTradeTag(trader, anchorId, link.delaySeconds <= 1);
  }

  const neutralizedProfiles = cloneProfiles(canonicalProfiles);
  const neutralizedProfileByPlayer = new Map(neutralizedProfiles.map((profile) => [profile.playerId, profile]));
  const neutralizedAnchorsByPlayer: Record<string, string[]> = {};
  for (const link of trades.links) {
    const victim = neutralizedProfileByPlayer.get(link.victimPlayerId);
    if (!victim || victim.status !== 'ELIGIBLE' || !victim.countedRoundIds.includes(link.roundId)) continue;
    if (neutralizeDeathAnchor(victim, link.originalDeathEventId) === null) continue;
    (neutralizedAnchorsByPlayer[victim.playerId] ??= []).push(link.originalDeathEventId);
  }
  for (const anchors of Object.values(neutralizedAnchorsByPlayer)) anchors.sort();

  return {
    schemaVersion: H2_E2_EXPERIMENT_VERSION,
    trades,
    baseline,
    canonicalOnly: variant(match, canonicalProfiles),
    tradedDeathNeutralized: variant(match, neutralizedProfiles),
    neutralizedAnchorsByPlayer,
    contextAnchorByRevengeEventId,
    unavailableContextEventIds: unavailableContextEventIds.sort(),
  };
}
