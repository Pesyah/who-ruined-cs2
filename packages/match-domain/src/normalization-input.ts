import type { EventFieldRecovery, PrimaryDemoEvidence, ReconstructedLifeState, ServerCounterEvidence, StateReconstruction } from '@who-ruined/contracts';

export interface NormalizationPlayerInput {
  sourceRowIndex: number;
  candidateSteamId: string | null;
  localId?: string | null;
  displayName: string | null;
  initialSideNumber: number | null;
}

export interface NormalizationEventInput {
  sourceRowIndex: number;
  name: string | null;
  tick: number | null;
  attackerPlayerId: string | null;
  actorPlayerId: string | null;
  subjectPlayerId: string | null;
  targetPlayerId: string | null;
  combatContext?: Record<string, string | number | boolean | null>;
  wireConnection?: { rowIndex: number; fullTick: number };
  assisterPlayerId: string | null;
  weapon: string | null;
  headshot: boolean | null;
  assistedFlash: boolean | null;
  healthAfter: number | null;
  armorAfter: number | null;
  rawHealthDamage: number | null;
  rawArmorDamage: number | null;
  hitgroup: number | null;
  hitgroupName?: string;
  item?: string;
  objectId?: number;
  blindDuration: number | null;
  entityId: number | null;
  site: string | null;
  hasKit: boolean | null;
  x: number | null;
  y: number | null;
  z: number | null;
  flashOrigin?: [number, number, number];
  healthBefore?: number;
  weaponDefinitionId?: number;
  weaponEntityHandle?: number;
  observedSideNumber?: number;
  fieldRecovery?: EventFieldRecovery;
}

export interface NormalizationTickInput {
  sourceRowIndex: number;
  tick: number | null;
  gameTime: number | null;
  playerId: string | null;
  sideNumber: number | null;
  teamScore: number | null;
  isAlive: boolean | null;
  equipmentValue: number | null;
  equipmentValueSource?: 'SERVER_FREEZE_END_EQUIPMENT_VALUE';
  inventory: string[];
  armorValue: number | null;
  hasHelmet: boolean | null;
  hasDefuser: boolean | null;
  cash: number | null;
  cashSource?: 'PLAYER_BALANCE';
}

export interface ObservedRoundBoundaries {
  ordinal: number;
  startTick: number | null;
  freezeEndTick: number;
  liveEndTick: number;
  winnerSideNumber: 2 | 3;
}

export interface PlayerStateObservation {
  tick: number;
  playerId: string;
  before: number;
  after: number;
}

export interface ObservedPlayerStates {
  healthLoss: Array<PlayerStateObservation & { eventRowIndex: number }>;
  flash: PlayerStateObservation[];
}

export interface RecordedPlayerAction {
  eventName: 'weapon_fire' | 'item_pickup' | 'item_drop' | 'item_purchase';
  rowIndex: number;
  tick: number;
  playerId: string | null;
  item: string | null;
  definitionId: number | null;
}

export interface NormalizationInput {
  matchId: string;
  fileSha256: string;
  map: string | null;
  players: NormalizationPlayerInput[];
  events: NormalizationEventInput[];
  ticks: NormalizationTickInput[];
  observedRounds?: ObservedRoundBoundaries[];
  observedPlayerStates?: ObservedPlayerStates;
  reconstructedLifeStates?: ReconstructedLifeState[];
  stateReconstruction?: StateReconstruction;
  serverCounterEvidence?: ServerCounterEvidence;
  recordedActions?: RecordedPlayerAction[];
  primaryEvidence?: PrimaryDemoEvidence;
  unreadEventNames?: string[];
  listedEventNames?: string[];
  provenance: {
    parser: string;
    parserVersion: string;
  };
  normalizedAt?: string;
}

export type NormalizeInput = NormalizationInput;
