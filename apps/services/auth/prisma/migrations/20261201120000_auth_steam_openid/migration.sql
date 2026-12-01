ALTER TYPE "AuthPlayerLinkSource" ADD VALUE 'STEAM';
ALTER TYPE "AuthPlayerLinkVerification" ADD VALUE 'VERIFIED';
CREATE INDEX "AuthPlayerLink_steamId_idx" ON "AuthPlayerLink"("steamId");

CREATE TABLE "AuthSteamFlow" (
    "digest" CHAR(64) NOT NULL,
    "proofDigest" CHAR(64) NOT NULL,
    "origin" TEXT NOT NULL,
    "userId" UUID,
    "sessionId" UUID,
    "replacesId" VARCHAR(17),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "claimedAt" TIMESTAMP(3),
    "steamId" VARCHAR(17),
    CONSTRAINT "AuthSteamFlow_pkey" PRIMARY KEY ("digest")
);
CREATE INDEX "AuthSteamFlow_expiresAt_idx" ON "AuthSteamFlow"("expiresAt");
