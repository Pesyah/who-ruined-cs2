# Round-by-round demo completeness

The adapter records the event names listed by the demo and preserves independently readable streams. The normalized match is the timeline for recorded and reconstructed events. It retains field anchors, server reconciliation, state transitions and approximate boundaries. Downstream analytics, H3, EVP, Radar, Player Style and Replay consume that timeline in their usual scopes. The report shows a single risk notice for approximate or partial data.

| Family | Recorded source and corroboration | Remaining limits |
| --- | --- | --- |
| Rounds and sides | Phase events, scores at boundaries, game-rules transitions and terminal server counters. Team IDs remain tied to rosters. | The next observed start can bound a missing end when exactly one score point changed. The true terminal tick may still be unknown. Missing or contradictory round counts fail completeness. |
| Kills, deaths and assists | Death stream, pawn transitions, kill, death, assist and headshot counters, ordered attacker assignments. | Incomplete player scopes and non-unique assignments can leave attribution or counts unknown. |
| Damage, HP and armor | Hurt rows, prior and subsequent pawn HP, bullet observations and compatible server damage. | A sampled HP or armor ledger does not prove that every change was observed. An unknown source remains unknown. Recorded C4 damage updates HP without crediting a player. |
| Fire, reloads and ammo | Fire and reload events, bullet effects, equipped weapon definition and entity-local clip changes. | Counts from a sampled clip cannot establish every shot, inventory transfer or ammunition update. |
| Utility and projectile paths | Detonation and expiry streams, player weapon fire, projectile samples and same-match duration anchors. | Sparse decoys, recycled entity IDs, early inferno termination and blind spots between path samples can leave unresolved boundaries. |
| Blinds | Blind events, target and attacker bindings, adjacent flash-state samples and flash origins. | Player flash state alone gives no grenade owner. Missing duration and ambiguous sources remain visible to the coverage audit. |
| Bomb | Begin, cancel, plant, defuse, explosion, pickup/drop and object or site identifiers where recorded. Applicable on `de_` maps. | A declared event stream cannot prove an object's exhaustive history. |
| Hostages | Follow, stop, hurt, kill and rescue where listed. Applicable on `cs_` maps. | Some demos omit lifecycle streams or entity identifiers. |
| Economy and inventory | Freeze equipment, balance, item purchase, pickup, drop and equip where available, plus inventory snapshots. | Snapshot inventory is insufficient to identify every unrecorded transfer or purchase. |
| Participation and life state | Roster-bound teams, team changes, connect/disconnect, spawn, bot takeover and pawn transitions. | Discontinuities between snapshots can hide short transitions or leave ownership ambiguous. |

The runtime uses demoparser2. Alternate decoder documentation and Source 2 schemas inform the catalogue. The executed control checks use separate raw event, entity and counter channels from the same decoder. They do not constitute a cross-decoder comparison. [demoparser2 JavaScript API](https://github.com/LaihoE/demoparser/blob/main/documentation/js/README.md) · [demoinfocs examples](https://github.com/markus-wa/demoinfocs-golang/blob/main/examples/README.md) · [Awpy datasets](https://awpy.readthedocs.io/en/latest/datasets.html) · [Source 2 player controller schema](https://cs2opendev.github.io/CS2OpenDev-Docs/schemas/client/CCSPlayerController/)

An effect estimate requires a compatible surviving endpoint and three recorded lifetimes. At least 80% of comparable samples must support the duration. Inferno samples also bind to the same grenade type via the owner's recorded throw. Incendiary and Molotov lifetimes are measured separately and the duration group allows one tick of scheduling variation. An estimate cannot cross the validated live round or replace an observed endpoint. Replay uses the estimated interval when it has no recorded interval for the same effect.

## Iterative recovery

The parser field engine, scanner action rules and normalized timeline share a dependency worklist. Each rule subscribes to the facts it reads. Rules whose inputs changed run in the next wave. Accepted facts retain their original anchors and transitive dependencies. A conflicting slot is blocked and its dependent inferences are withdrawn. Original rows are kept. A rule cannot reuse a conclusion to substantiate its own dependency, and a resolved slot consumes no work until an input changes.

A surviving, independently attributed fatal hit constrains the server's joint kill assignment. In the other direction, a recovered death can attribute a unique same-tick fatal hurt when adjacent victim HP supports it. The linked hurt can then supply the recorded weapon to the recovered death. A weapon name is never inferred from the team side. Estimated attacker assignments remain estimated in this chain. The sensitivity comparison drops linked attribution if the attacker changes.

For utility, an isolated flash detonation and an observed adjacent rise from zero can restore a blind or its missing duration. Adjacent held-weapon state with a native item definition can restore an equip. An exact defuse transition may restore the start of a uniquely bound completed defuse. These rules preserve the recorded rows and suppress nearby duplicates. They do not prove every intervening inventory transfer, flash or bomb interaction.

Coverage now includes first-wave and dependent fact counts and accepted methods. The shared worklist operates on existing evidence without reopening the demo. Independent source reads, scanner and artifact limits remain in their existing layers. The field graph and canonical timeline have separate input boundaries and use the same scheduling implementation.

## Verification

Build the worker and its dependencies. Use the approved dev account's SteamID64 for the read-only corpus check.

~~~powershell
pnpm.cmd exec turbo run build --filter=@who-ruined/worker
node scripts/check-parser-completeness.mjs "--profile=$steamId" --strict
docker exec wrc-local-dev-worker-1 node apps/core/worker/dist/recovery-dev.js "--match=$matchId" --coverage
node scripts/check-grenade-reconstruction.mjs $controlDemo1 $controlDemo2
node scripts/check-unified-recovery.mjs $controlDemo1 --linked-hurt
~~~

`--strict` requires at least 100 distinct file hashes, a terminal server count for each match and a resolved verdict for every applicable family in every round. A gap means specified evidence is missing or contradictory. Unverified means the available observations cannot establish exhaustive coverage. Neither status counts as complete.

The grenade control masks one endpoint of each eligible recorded effect in three consecutive rounds per demo. The restoration code receives neither those rows nor their values. The control reports matching attribution, exact timing, omissions and unintended new reconstructions separately. Its result applies to that mask and event family. [Unified recovery and safe reprocessing](parser-recovery-unified.md)

The linked combat control removes native deaths and neighboring shot/impact evidence. It keeps one fatal hurt per victim while masking the attacker in that row. The original actor and the weapon on the removed death row are held out for comparison. Check the two later waves, a single canonical hit and the matching K/D/A and ADR. The 100-demo acceptance criterion remains separate from this control.

## Round feedback and natural gaps

A slot's conflict reflects its current independent claims. If a later observation withdraws support, the worklist reopens the slot and recomputes its dependents. Native conflicting rows remain available as observations. A provisional reconstruction cannot remove a life or scan row. The final projection replaces a row only when it has an accepted equivalent; hitting the graph budget preserves the originals, independently bound hits and projectile endpoints.

An independent scanned impact can bind a surviving unattributed hit using the paired weapon and HP transitions. A newly bound fatal hit updates only its round's server assignment. The new assignment drives dependent damage and weapon evidence. Assignments are never fed back as their own independent witnesses.

**SMOKE_RESET_NO_EXPIRY** was observed on Cache and Train. The normal expiry stream omits effects cut off by a round reset. In these examples the entity was stationary at the detonation location on the two ticks before the official end, disappeared at reset and had the same owner and entity slot. The replay parser now forwards these compact observations to normalization before M2 and H3. A compatible observed start, the native reset and the adjacent valid round are required. The endpoint remains a reconstruction and does not manufacture a native expiry event.

**GENERIC_HURT_NO_ATTACKER** remains open in the investigated intervals. The raw rows report positive damage and generic hitgroup, without weapon or attacker. The victim had no matching observation in the adjacent bullet-damage stream. Blame, weapon and damage category remain unknown in those rows.

Use the existing inventory mode to identify available sources and recorded recovery versions, then compare the same SHA-256 against its stored match. `--ids` accepts a comma-separated selection from the profile's published matches.

~~~powershell
docker exec wrc-local-dev-worker-1 node apps/core/worker/dist/recovery-dev.js --inventory "--ids=$matchIds"
node scripts/check-natural-recovery.mjs $matchId $retainedDemo
~~~

The natural smoke comparison uses one retained input and one native replay read per match. It compares the same normalized match with and without the additional projectile observations. Existing event identities must survive and each accepted reset may close only one smoke. The diagnostic does not write match data.
