# PARSER-RECOVERY-01B · Event and player-state recovery

This stage builds on [round recovery](parser-recovery.md). It keeps the original event rows and supplements selected incomplete observations in the existing parser child. Only confirmed observations are published.

## Baseline and cause

| Source | Damage and participation | Flash and utility | Equipment and team evidence |
| --- | --- | --- | --- |
| FUT–Liquid Cache | 448 recorded hits and 118 deaths. Health losses sometimes exceeded the reported integer damage by one. | 85 flash detonations, zero `player_blind` rows. The target's flash state was recorded. | 360 freeze/end equipment rows, 243 had an active weapon name. Ten stable players. |
| Valve Office | 683 recorded hits. Strict verified ADR was partial for all ten players. | 84 recorded blinds with durations. HE and inferno hits had the same integer HP gaps as gunfire. | 420 equipment rows. Two lacked equipment value and 10 lacked an active weapon name. Ten stable players. |
| Inferno `…825a03` | 214 recorded hits and 39 deaths. Ratings and full-match rates withheld. | 52 recorded blinds with durations. | Four distinct playing accounts, including in the independent decoder. |
| Inferno `…64b646` | 548 recorded hits and 113 deaths. KAST and ADR cannot be verified over a complete roster. | 135 recorded blinds. Four hurt rows lacked an attacker and weapon. | Ten accounts in the header, nine observed playing. Every round lacked a complete tick roster. |
| Valve Dust2, control | Independent decoder saw the same 462 hits and 113 deaths with matching participants and fields. Verified ADR still exposed gaps in integer HP evidence. | 123 recorded blinds with durations. | 320 freeze/end equipment rows, 313 had an active weapon name. Ten stable players. |

The Inferno files have SHA-256 `e1d83bb6343fe555e5c7ca262f0402eb7291ccbe5f0ba23d173a30d7ee825a03` and `33e5e173af9f6d979b429efa82b803cf7f4db4404c1c72638b148368a510b646` respectively. The comparison used the 21-round Office and the 16-round Dust2 from the prior stage's Valve controls.

Both decoders returned the same recorded hits and deaths on all five inputs. Matches were compared by tick, attacker and target, with weapon, reported damage, remaining health, assister and death flags where applicable. This rules out a missing run of hurt/death events on these examples. The previous adapter also substituted the victim when the native row contained no attacker. The corrected mapping preserves the absent actor.

## Publisher rules

- **Damage.** A one-HP discrepancy triggers a read of ticks `t−1` and `t` for that target. The original hurt row must have a known attacker, be the only recorded hurt for the target at `t`, and agree with the exact post-hit health. Both adjacent samples must agree on target identity, life state and side. An ambiguous same-tick hit does not get a proof. The persisted event keeps its raw damage and attaches the measured transition. M2 and the existing verified damage projection consume that measurement once. H3 continues to use its original prepared inputs.
- **Flash.** When there is no recorded blind stream, a detonation tick can trigger a read of adjacent `m_flFlashDuration` samples. A positive increase for the same live target yields `PLAYER_FLASH_STATE`. The fact includes a target and duration. Replay uses it for the blindness indicator. It cannot provide enemy/team flash credit, a flash assist or an attacker. The independent decoder can associate an effect with the first projectile in its tracked queue. That assignment does not establish a unique owner in overlapping cases. [demoparser2 properties](https://github.com/LaihoE/demoparser#player-properties), [demoinfocs v5.3.0 implementation](https://github.com/markus-wa/demoinfocs-golang/blob/v5.3.0/pkg/demoinfocs/datatables.go)
- **Equipment.** The existing tick read now requests the player balance property and uses it when the historical `cash` field is absent. A recorded zero is retained. The freeze observation records `PLAYER_BALANCE` as its source. If that optional property fails, the adapter retries the original tick projection. Inventory, active weapon, equipment value and armor remain scoped to observed values.

The additional state pass uses at most 16,000 distinct ticks and runs only for detected gaps. Existing attributed flashes are retained and no extra flash is added for the same target and tick. The optional contract `player-state-recovery@1` binds a proof to the original event or a target-only state and its adjacent tick. Older artifacts remain readable. No estimate enters scoring.

## Measured result

| Demo | Players with full verified ADR | Complete damage rounds | Full-match KAST | New measured flash states | HP proofs on existing hits | Normalized freeze balances | H3 players |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Cache | 0 → 0 | 1 → 11 | 10 → 10 | 129 | 96 | 0 → 180 | 10 → 10 |
| Office | 0 → 4 | 0 → 13 | 10 → 10 | 0 | 159 | 0 → 210 | 10 → 10 |
| Inferno `…825a03` | 0 → 0 | 0 → 0 | 0 → 0 | 0 | 0 | 0 → 0 | 0 → 0 |
| Inferno `…64b646` | 0 → 0 | 0 → 0 | 0 → 0 | 0 | 0 | 0 → 162 | 0 → 0 |
| Dust2 control | 0 → 0 | 0 → 15 | 10 → 10 | 0 | 111 | 0 → 160 | 10 → 10 |

Complete damage rounds require a verified round and consistent damage evidence for all ten players. The full verified ADR metric also requires each player's full counted exposure. The existing active-weapon, inventory and armor observations were not expanded. The recovery added no hurt/death events. Of the original hurt rows, 13 no longer carry a fictitious self-attribution when their attacker is absent. The independent parser confirmed all 366 adjacent HP pairs and all 129 new flash target/tick/duration tuples. H3 values, ordering and awards matched on the three rated inputs.

Player Style gained 51 `AVAILABLE` measurements on Office, including four verified ADR results. Cache and Dust2 gained complete damage rounds. Some availability counts fell after previously misattributed hurt rows were correctly marked with an unknown attacker. Those rows can govern completeness but never supply attributed enemy damage. Cache still has no source for offensive flash credit. No improvement is claimed for KAST, missing grenade owners, missing active weapon names, or the two rosters.

## Seeing the result and reprocessing safely

Start the existing dev stack from [the local runbook](local-dev.md) and upload one of these demos that has not already been analyzed in that database. Open the Office player report to inspect verified damage and ADR, or Cache Replay to inspect blindness at a flash detonation. The existing upload deduplication reuses historical matches. `RESCORE` reuses normalized evidence.

In-place regeneration needs a separate storage and job change. [The replay paths](../packages/artifacts/src/replay.ts) are immutable and currently derived only from the match ID and input SHA. Swapping the canonical/EVP pointers alone can leave the old Replay bound to the new report.

1. Add an explicit operator `REPARSE` admission under the existing per-match job serialization, queue capacity and fencing. Require a retained source in the match's owned storage and verify its SHA before parsing. Keep the existing status and artifact pointers readable while the job runs.
2. Publish and verify the new canonical result, EVP and Replay under a fresh immutable generation. Add a nullable Replay generation or index pointer with historical path fallback. The API resolves the round and visual files through the same selected index.
3. Use a single lease-fenced PostgreSQL transaction to swap every pointer and append a new match publication revision. Preserve match ID and relations. Reconciliation may remove an unreferenced generation only after publication can no longer commit.
4. Verify success, cancellation, rollback, crash before commit, concurrent rescore/delete and reading old links during a swap. No bulk operation is required.
