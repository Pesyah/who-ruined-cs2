# Primary demo evidence

The Core Worker keeps Source 2 observations in the optional `primaryEvidence` section of the normalized match. Its version is `primary-demo-evidence@1`. Existing match, parser snapshot and Replay versions can be read with this section absent. When present, `sourceVersion` reports the patch and FullPacket versions from the recording header. A missing version remains unknown.

| Evidence | Source and interpretation |
|---|---|
| Purchases | `item_purchase` is an explicit demoparser2 derived query whose availability is independent of `listGameEvents`. The match retains source row order, cost, slot, sale marker and available state deltas. A positive-cost purchase becomes one `ITEM_PURCHASE` only when one candidate for that player and tick agrees with balance, round spend and an inventory increase. The active item handle is optional and requires a corroborating item name and handle change. A sale marker alone has no effect on economy. A conflicting demoinfocs refund observation remains a disagreement between derived sources. |
| Deaths and ballistics | Death properties stay attached to the original event and appear as optional `combatContext` on Replay kills. `bullet_damage`, `fire_bullets` and `weapon_zoom` rows retain their stream, row index, bound identities and source fields. Event tick, attack tick and render tick retain their own values and available fractions. Typed observations do not produce additional hurt or death events. The scanner reuses the same shot read. |
| Defuse | A live timeline can return from `DEFUSING` to `POSTPLANT` after a measured true-to-false interval on the same pawn handle and planted-bomb episode. Native abort, completion and explosion retain their own meaning. The interval entry references the original plant and begin events and has no invented event ID, winner or cause. |
| Fire | The supplemental decoder preserves each observed `CInferno` by entity ID and serial number. Consecutive identical samples form intervals. Missing flags and positions remain null. Leaving the observation set or a gap breaks continuity. A complete transition to all patches inactive is separate from entity deletion. No causal link to a smoke grenade is inferred. Existing Replay timing stays authoritative for presentation. |
| Connections | A Source 2 wire `player_connect` carries a decimal XUID and the observed demo tick, with the original server tick when supplied. Core projects an early lifecycle event only for a roster member bound to a subsequent native `player_connect_full`. Duplicate native events and unresolved identities do not create an additional player. |

Primary readers leave ambiguous observations available on the match for recovery consumers. Existing combat, economy and participation calculations keep their established inputs. Repeated representations of a purchase or hit do not count as independent evidence.

## Worker deployment

The Worker image builds `wrc-demo-evidence` from the pinned Go module in `apps/core/worker/demo-evidence`. The Worker starts it at most once after parsing a Source 2 match. It shares the job cancellation signal, uses a 45-second maximum runtime and validates up to 8 MiB from its temporary output. If the optional read fails, the Worker continues with the primary parse. Replay and equipment reads do not invoke the additional decoder.

For a native development Worker, build the binary separately and set `CORE_DEMO_EVIDENCE_DECODER_PATH` to its absolute path. Windows example from the repository root with Go 1.27 installed:

```powershell
go -C apps/core/worker/demo-evidence build -mod=readonly -trimpath -o "$env:TEMP/wrc-demo-evidence.exe" .
$env:CORE_DEMO_EVIDENCE_DECODER_PATH = "$env:TEMP/wrc-demo-evidence.exe"
```

Decoding requires access to the original demo. Reading existing match results does not re-open the recording. The new evidence does not require a database migration.
