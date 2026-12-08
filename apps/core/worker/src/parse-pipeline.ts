import {
  matchArtifactSchema,
  matchDataSchema,
  type MatchArtifact, type MatchData,
  type H3RoundStartEvidence,
  type H3EquipmentObservation,
  type ParticipationSidecar,
} from '@who-ruined/contracts';
import { computeMatchAnalytics, playerRoundScope, prepareMatchStatistics, type PreparedMatchStatistics } from '@who-ruined/features';
import { assertMatchRelations, prepareMatchNormalization, reviewMatchCoverage } from '@who-ruined/match-domain';
import { buildH3MatchResult, roundStartEvidenceFromSidecars } from '@who-ruined/scoring/h3';
import {
  toNormalizationInput,
  type ParsedReplaySnapshot,
} from '@who-ruined/parser-adapter';
import {
  parseInKillableProcess,
  parseReplayInKillableProcess,
} from './parser-boundary.js';
import { prepareParticipationSidecar } from './participation-sidecar.js';
import { readRatingEquipment } from './rating-equipment.js';
import { REPLAY_SAMPLE_RATE_HZ } from './replay-artifact.js';
import { assessRecoverySensitivity } from './recovery-sensitivity.js';
import type { WorkerRuntimeConfig } from './runtime-config.js';
import {
  reachOwnedStage,
  type JobFaultHooks,
} from './job-lifecycle.js';

export interface ParsedMatchPipelineResult {
  artifact: MatchArtifact;
  preparedSidecar: ParticipationSidecar;
  roundStarts: H3RoundStartEvidence[];
  equipment: H3EquipmentObservation[];
  statisticsFacts: PreparedMatchStatistics;
  replaySnapshot: ParsedReplaySnapshot | null;
}

export async function runParsePipeline(options: {
  dataRoot: string;
  jobId: string;
  matchId: string;
  leaseToken: string;
  rawFilePath: string;
  fileSha256: string;
  config: WorkerRuntimeConfig;
  signal?: AbortSignal;
  hooks?: JobFaultHooks;
  assertOwned: () => Promise<void>;
  onStage: (stage: 'PARSING' | 'NORMALIZING' | 'VALIDATING' | 'FEATURIZING') => void;
}): Promise<ParsedMatchPipelineResult> {
  const reach = async (
    stage: 'PARSING' | 'NORMALIZING' | 'VALIDATING' | 'FEATURIZING',
  ): Promise<void> => {
    options.onStage(stage);
    await reachOwnedStage(
      options.jobId,
      options.leaseToken,
      stage,
      options.config,
      options.hooks,
    );
  };

  await reach('PARSING');
  const outputRelative = 'worker-tmp/' + options.jobId + '/'
    + options.leaseToken + '.snapshot.json.gz';
  const parsed = await parseInKillableProcess({
    dataRoot: options.dataRoot,
    rawRelative: options.rawFilePath,
    outputRelative,
    config: options.config,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const { snapshot, participation } = parsed;
  await options.assertOwned();

  await reach('NORMALIZING');
  const prepared = prepareMatchNormalization(toNormalizationInput({
    matchId: options.matchId,
    fileSha256: options.fileSha256,
    snapshot,
  }));

  let replaySnapshot: ParsedReplaySnapshot | null = null;
  if (prepared.tickRate !== null && prepared.rounds.length > 0) {
    try {
      const replayOutputRelative = 'worker-tmp/' + options.jobId + '/'
        + options.leaseToken + '.replay-snapshot.json.gz';
      replaySnapshot = await parseReplayInKillableProcess({
        dataRoot: options.dataRoot,
        rawRelative: options.rawFilePath,
        outputRelative: replayOutputRelative,
        replay: {
          tickRate: prepared.tickRate,
          sampleRateHz: REPLAY_SAMPLE_RATE_HZ,
          rounds: prepared.rounds.map(
            ({ id, ordinal, startTick, freezeEndTick, endTick }) => ({
              id,
              ordinal,
              startTick,
              freezeEndTick,
              endTick,
            }),
          ),
        },
        config: options.config,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      console.warn(JSON.stringify({
        level: 'warn',
        event: 'replay_parse_unavailable',
        code: error instanceof Error ? error.message : 'REPLAY_PARSE_FAILED',
      }));
    }
  }

  await options.assertOwned();
  await reach('VALIDATING');
  const validated = matchDataSchema.parse(prepared.finish(replaySnapshot?.grenades?.smokeRoundResets, replaySnapshot?.grenades?.projectileOwners));
  if (replaySnapshot?.rows.length === 0) replaySnapshot = null;
  assertMatchRelations(validated);
  await options.assertOwned();

  const { sidecar: preparedSidecar, base } = prepareParticipationSidecar(
    snapshot,
    validated,
    participation,
  );
  const roundStarts = roundStartEvidenceFromSidecars(preparedSidecar, base);
  if (validated.capture) {
    const audit = reviewMatchCoverage(validated, roundStarts);
    validated.qualityIssues = validated.qualityIssues.filter(issue => issue.code !== 'DEMO_CAPTURE_GAPS');
    if (audit.roundsWithGaps > 0) validated.qualityIssues.push({
      code: 'DEMO_CAPTURE_GAPS', message: `${audit.roundsWithGaps} rounds have unresolved demo evidence.`,
    });
  }
  const equipment = await readRatingEquipment(validated, {
    dataRoot: options.dataRoot, rawRelative: options.rawFilePath,
    outputRelative: 'worker-tmp/' + options.jobId + '/' + options.leaseToken + '.equipment-snapshot.json.gz',
    config: options.config, ...(options.signal ? { signal: options.signal } : {}),
  });
  await options.assertOwned();

  await reach('FEATURIZING');
  const statisticsScope = playerRoundScope(preparedSidecar.profiles, roundStarts);
  const statisticsFacts = prepareMatchStatistics(validated, statisticsScope);
  const analytics = computeMatchAnalytics(validated, undefined, statisticsScope, statisticsFacts);
  if (validated.unifiedRecovery) {
    const project = (match: MatchData) => {
      const prepared = match === validated ? { sidecar: preparedSidecar, base } : prepareParticipationSidecar(snapshot, match, participation);
      const variantStarts = roundStartEvidenceFromSidecars(prepared.sidecar, prepared.base);
      return buildH3MatchResult({
        artifact: { schemaVersion: 'm2-artifact-1', match, analytics: match === validated ? analytics
          : computeMatchAnalytics(match, analytics.generatedAt, playerRoundScope(prepared.sidecar.profiles, variantStarts)) },
        sidecar: prepared.sidecar, roundStarts: variantStarts, equipment,
        productionReports: [], sourceDemoRetained: options.config.retainSourceDemo,
      });
    };
    const sensitivity = assessRecoverySensitivity(validated, project);
    if (sensitivity) validated.unifiedRecovery.sensitivity = sensitivity;
  }
  const artifact = matchArtifactSchema.parse({
    schemaVersion: 'm2-artifact-1',
    match: validated,
    analytics,
  });

  return { artifact, preparedSidecar, replaySnapshot, roundStarts, equipment, statisticsFacts };
}
