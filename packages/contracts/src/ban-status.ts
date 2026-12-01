import { z } from 'zod';
import { idSchema } from './internal.js';
import { profileSteamIdSchema } from './player-profiles.js';

const date = z.iso.datetime({ offset: true });
export const banLookupErrorSchema = z.enum([
  'NETWORK', 'TIMEOUT', 'RATE_LIMITED', 'ACCESS_DENIED', 'HTTP_ERROR', 'INVALID_RESPONSE', 'PAGE_LIMIT',
]);
export const banLookupFailureSchema = z.union([
  z.object({ status: z.literal('NOT_CONFIGURED'), checkedAt: z.null(), error: z.null(), data: z.null() }),
  z.object({
    status: z.enum(['UNAVAILABLE', 'ERROR']), checkedAt: date, error: banLookupErrorSchema, data: z.null(),
  }),
]);
export type BanLookupError = z.infer<typeof banLookupErrorSchema>;
export type BanLookupFailure = z.infer<typeof banLookupFailureSchema>;

const steamData = z.object({
  vacBanned: z.boolean(),
  vacBanCount: z.number().int().nonnegative(),
  gameBanCount: z.number().int().nonnegative(),
  daysSinceLastBan: z.number().int().nonnegative(),
});
const steamStatus = z.intersection(z.object({ source: z.literal('STEAM') }), z.union([
  banLookupFailureSchema,
  z.object({ status: z.enum(['BANS_FOUND', 'NO_BANS']), checkedAt: date, error: z.null(), data: steamData }),
]));
export type SteamBanStatus = z.infer<typeof steamStatus>;

export const faceitSanctionSchema = z.object({
  type: z.string().max(128).nullable(),
  reason: z.string().max(512).nullable(),
  category: z.enum(['CHEATING', 'BEHAVIOR']).nullable(),
  game: z.string().max(64).nullable(),
  startsAt: date.nullable(),
  endsAt: date.nullable(),
  active: z.boolean().nullable(),
});
export type FaceitSanction = z.infer<typeof faceitSanctionSchema>;
const faceitData = z.object({
  playerId: z.uuid(),
  sanctions: z.array(faceitSanctionSchema).max(300),
});
const faceitStatus = z.intersection(z.object({ source: z.literal('FACEIT') }), z.union([
  banLookupFailureSchema,
  z.object({ status: z.literal('ACCOUNT_NOT_FOUND'), checkedAt: date, error: z.null(), data: z.null() }),
  z.object({ status: z.enum(['BANS_FOUND', 'NO_BANS']), checkedAt: date, error: z.null(), data: faceitData }),
  z.object({ status: z.literal('PARTIAL'), checkedAt: date, error: banLookupErrorSchema, data: faceitData }),
]));
export type FaceitBanStatus = z.infer<typeof faceitStatus>;

export const matchBanStatusSchema = z.object({
  schemaVersion: z.literal('match-ban-status@1'),
  matchId: idSchema,
  players: z.array(z.object({
    steamId: profileSteamIdSchema,
    playerIds: z.array(idSchema).min(1),
    steam: steamStatus,
    faceit: faceitStatus,
  })).max(32),
  unverifiedPlayerIds: z.array(idSchema),
});
export type MatchBanStatus = z.infer<typeof matchBanStatusSchema>;
