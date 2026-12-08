# PARSER-RECOVERY-01C · Layered reconstruction

This continues [event and state recovery](parser-recovery-events.md). The six input demos are the development cases FUT–Liquid Cache, Aurora–Spirit Mirage and Valve Office, the Valve Dust2 control, and the Anubis and Nuke holdouts. No production recovery predicate checks a map, match, player or recording provider.

## Confirmed data

- **Direct events previously dropped by Core.** The main demoparser2 query now retains `weapon_fire`, `item_pickup`, and explicitly recorded `item_drop` or `item_purchase` when the demo advertises them. The adapter separates these after the read, so primary event indexes, raw tick selection and same-tick order remain stable. New rows carry their own source index, tick, item and roster-bound actor. A recorded pickup can be default or acquired equipment. A recorded weapon action can be a grenade throw or a shot, including a shotgun shot. Neither is used to infer transfers, purchases, accuracy or projectile count. If optional rows exceed 24,000 or the optional read fails, primary evidence is retained and the affected stream is marked unread.
- **Endpoint recovery after entity reuse.** An unmatched start could make the parser discard a later genuine interval with the same entity slot. Replay now requires a uniquely matching latest start using kind, entity ID, owner and exact recorded origin from the expiry. It withholds ambiguous or conflicting pairs and preserves first-pass pairs. `grenade-lifetime-recovery@1` records the entity ID and original endpoint even when the displayed interval is clipped to the round. Lifecycle and trajectory decode failures are independent. Older Replay artifacts remain readable.
- **ADR and KAST scope.** A disputed damage amount remains unavailable. Its valid recorded post-hit HP can anchor a later, independently consistent hit, including a hit by a different player. Player Style verified ADR and canonical KAST keep their measured numerator and denominator, and use the full match, T or CT exposure to determine availability. Missing side membership makes the expected count unknown for that side. The M2 KAST definition and H3, EVP, and Radar arithmetic are unchanged.

## Before and after

`ADR` and `KAST` below refer to Player Style players with the complete requested match scope. The previous projection could label a rate complete over its already filtered denominator. The classification correction is shown explicitly. `Equipment` lists observed freeze values; the newly preserved pickup events are counted separately.

| Real demo | Normalized original facts → total | Direct weapon / pickup actions added | Flash states available, before → after | Equipment values | Effects before → after | Full ADR before → after | Full canonical KAST before → after |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Cache | 1,275 → 4,599 | 2,266 / 1,058 | 129 → 129 | 180 → 180 | 168 → 172 | 0 → 0 | 10 → 10 |
| Office | 1,418 → 5,934 | 3,398 / 1,118 | 84 → 84 | 209 → 209 | 113 → 113 | 4 → 0 | 1 → 0 |
| Mirage | 1,629 → 6,057 | 2,958 / 1,470 | 166 → 166 | 220 → 220 | 245 → 247 | 10 → 10 | 10 → 10 |
| Dust2 control | 1,075 → 4,499 | 2,558 / 866 | 123 → 123 | 160 → 160 | 72 → 72 | 0 → 0 | 10 → 0 |
| Anubis holdout | 1,407 → 5,056 | 2,372 / 1,277 | 144 → 144 | 190 → 190 | 194 → 196 | 8 → 8 | 10 → 10 |
| Nuke holdout | 1,902 → 6,665 | 3,128 / 1,635 | 183 → 183 | 240 → 240 | 300 → 303 | 0 → 0 | 10 → 10 |

The flash figures on Cache, Mirage, Anubis and Nuke are target-only observations carried forward by 01B. Valve Office and Dust2 have original blind events.

All 24,104 added action rows already had an explicitly recorded participant. No previously unknown shooter, thrower or pickup giver was filled. All 11 new Replay intervals come from preserved exact endpoints. The raw Dust2 control, minus the new informational events, is byte-identical to a native pass that requests only the original streams. H3 values, player ordering, coverage and awards matched on all six demos. ADR coverage gained one additional verified player-round each on Cache and Office. Dust2 canonical KAST retained the same 150 verified player-rounds of the 160 requested. Office retained 190 of 210. Full team damage rounds and availability of flash offense remained unchanged.

## Independent sources

`demoinfocs v6.0.0-alpha.0` ran on the six inputs. It reproduced every recovered effect start tick, entity slot and end tick. For the restored Cache inferno the source was `InfernoFireOut`, which distinguishes flame-out from entity destruction. All 7,424 persisted pickup rows matched by tick, Steam ID and item name. All 16,680 native weapon rows matched by the same fields when the Go parser's synthesized Source 1 compatibility events were disabled. Its default stream includes entity-derived actions such as grenade projectile creation, which can differ in timing. v6 also reported entity-derived flashes on GOTV recordings. This stage does not turn those into new attacker credit. [demoinfocs v6 release](https://github.com/markus-wa/demoinfocs-golang/releases/tag/v6.0.0-alpha.0)

Awpy 3.3.1 was reviewed for damage and blind streams, enriched shots, the combined grenade/smoke/fire pass, player snapshots, and item transactions. Its effect tables use explicit game-event endpoints distinct from projectile visibility. It infers purchases from money changes and drops from an inventory release with an entity still present on the ground. Those derived records require event/entity validation before using them as identical to recorded economic events. The official Windows wheel download failed with `schannel: failed to receive handshake` from `files.pythonhosted.org`, so there is no Awpy runtime comparison. Additional properties passed to the installed `parseGrenades` did not expose usable active-smoke or active-inferno state on the native probe. [Awpy datasets and methods](https://docs.rs/awpy/latest/awpy/demo/struct.Parser.html), [Awpy wheel](https://pypi.org/project/awpy/3.3.1/)

## Blinded experiment

The [offline prototype](../scripts/evaluate-effect-estimation.mjs) learned duration medians from 510 exact Smoke/Fire intervals on Cache, Office and Mirage. It hid each holdout endpoint and exposed only the last active and first inactive observation on a simulated fixed 1 Hz grid. The reference tick is used for masking and evaluation only. The estimator receives the resulting bracket, start, effect kind and tick rate. All six recordings are real; the packet-gap model is controlled and does not claim that the current native parser exposes such a bracket in every damaged demo.

| Holdout | Labeled / estimated | Midpoint MAE | Trained median MAE | Median P95 | Exact median |
| --- | ---: | ---: | ---: | ---: | ---: |
| Anubis Smoke | 111 / 111 | 15.87 ticks | 0.00 ticks | 0 ticks | 111 |
| Nuke Smoke | 161 / 161 | 15.01 ticks | 0.00 ticks | 0 ticks | 161 |
| Anubis Fire | 83 / 83 | 16.54 ticks | 12.84 ticks | 55 ticks | 48 |
| Nuke Fire | 133 / 131 | 16.18 ticks | 20.27 ticks | 59 ticks | 46 |

All rows use 64 Hz. The prototype returned no boundary on 488 right-censored masks without a first inactive observation. Two Nuke fire intervals lacked an in-round closing observation on the fixed grid and were withheld. The learned smoke duration generalized across these maps, while fire did not consistently beat the midpoint. The present production source could not supply a certified bracket when a real expiry was missing, so the estimate stays offline. The count of approximations in production is zero.

## Verification

25 focused tests passed, including five new regression cases. Source and relevant test typechecks, the worker build, Web typecheck, changed-file ESLint and `git diff --check` passed. A real Cache pass went through the owned match and Replay parser children, produced H3, validated EVP, projected Radar and Player Style, and published all 18 Replay rounds. Reading those hashed Replay artifacts recovered all four added intervals with their original endpoint metadata. The test used temporary files.

## Reproduce locally

Upload a copy of an Anubis or Nuke test demo that has not yet been analyzed by the current dev database. Check its Replay smoke effects. An identical upload can reuse a historical result, and `RESCORE` does not re-read the demo. This stage does not rewrite existing matches.

Reproduce the masked experiment from the repo root after `pnpm.cmd exec turbo run build --filter=@who-ruined/parser-adapter`.

~~~powershell
$pro = 'F:\CS2 Demos\pro-players'
$valve = 'F:\CS2 Demos\pgsql'
node scripts/evaluate-effect-estimation.mjs `
  --train "$pro\fut-vs-liquid-m1-cache.dem" "$pro\aurora-vs-spirit-m1-mirage.dem" "$valve\match730_003851789916593717377_1555013623_185.dem" `
  --holdout "$pro\aurora-vs-spirit-m2-anubis.dem" "$pro\mouz-vs-spirit-m3-nuke.dem"
~~~
