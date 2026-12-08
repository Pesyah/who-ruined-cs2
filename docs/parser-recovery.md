
# Demo parser recovery

See [event field reconstruction](parser-recovery-fields.md) for field-level recovery, Valve corpus results and the attacker experiment.
See [combat, weapon and life-state reconstruction](parser-recovery-state.md) for the extended field contract and joint masking experiment.
See [independent state scanning](parser-recovery-scan.md) for missing-event detection, diagnostic API and measured cost.
See [server statistics and joint reconstruction](parser-recovery-server.md) for server counters, production use and the Valve verification.
See [unified recovery and dev operations](parser-recovery-unified.md) for the current report, uncertainty and targeted reprocessing.
See [round-by-round completeness](parser-recovery-completeness.md) for the 01I event inventory, evidence and acceptance commands.

The native parser still reads the normal match snapshot in the owned parser child. Recovery `round-recovery@1` runs within the same process, timeout, output limits and job lease. It adds no parser dependency and leaves the H3, EVP, Radar and Player Style formulas intact.

## Evidence and bounds

1. A consistent primary event stream uses the original phase events, roster IDs and score snapshots. Repeated copies of the same official end tick count as one boundary. The primary path adds no native reads.
2. On missing or ambiguous boundaries, look for a usable `round_poststart`, a unique `round_end` corroborated by the score, or a `CCSGameRules` transition. The scanner samples every 128 ticks and then requests individual ticks only in changed windows. It stops above tick 512,000 or 27,000 fine ticks. A recovered transition requires actual adjacent observations. Each published recovered live end also requires a one-point increase, two complete opposing rosters and agreement with the recorded winner side at freeze end. A delayed match panel supports the last boundary only if the finished game state persists through that panel. The recorded completed-round counter and roster scores establish ordinal independently of the position of a freeze event in the list.
3. If the recording opens during freeze time, a verified live interval can still be used. The `startTick` of that interval equals `freezeEndTick` and `recovery.start.status` is `UNAVAILABLE` with `PRE_LIVE_START_UNOBSERVED`. Replay omits the unobserved pre-live range.
4. If the combined event decode throws, retry up to four groups so a failed class cannot discard independently readable facts. Split the combat group into death and hurt reads only if it fails as a group. The artifact records unread names in `provenance.unreadEventNames`. A failed death read leaves the scoreboard and death-dependent M2 rates unavailable. Optional events and equipment cannot veto valid boundaries by themselves. When known-required event reads fail, affected rating inputs remain withheld. A process crash, timeout or corrupt child output still follows the worker's existing error path.

Original boundaries omit recovery metadata. Exact recovery carries its rule, status, version and anchor ticks. If both end sources are missing, compatible roster scores at freeze end and the next recorded round start can place the end within a bounded interval. The report uses the upper bound and retains the interval in `round.recovery.liveEnd`. This is additive to the match schema and historical artifacts remain readable.

## Historical matches and local verification

Start the usual dev stack from this worktree using [the local Docker runbook](local-dev.md), then upload a copy of the demo and check the report, H3 coverage and replay round list. For offline verification, build the validation workspace and pass the demo directory to its existing command. Supply an explicit report destination outside the repository.

~~~powershell
pnpm.cmd exec turbo run build --filter=@who-ruined/validation
pnpm.cmd validate:demos "F:\CS2 Demos\pro-players" "--output=F:\Служебные файлы WRCS2\PARSER-RECOVERY-validation.json"
~~~

A duplicate upload reuses the saved match. To reprocess an existing dev match, first obtain a copy of its original demo. Use the existing delete-match action for that one match, wait for deletion, then upload the copy. This creates a fresh PARSE job and a new match ID. `RESCORE` and `rating:rebuild` reuse normalized evidence and cannot recover missing native reads. Matches with no original demo have no parser recovery path. Publication and the existing matches are otherwise untouched by deploying this code.

## Limits

- A missing event cannot be substituted with a count of zero in a nullable metric. Death, opening, trade and KAST depend on recorded victim identities and complete-enough boundaries. A change in HP or alive state alone gives no killer, assist or damage credit. The legacy M2 multikill object retains its historical shape. The stream marker and the nullable kill count describe its availability.
- Smoke and grenade signals indicate a recorded use. A blind or HP change without a reliable actor cannot establish effectiveness for a specific player. The independent Go implementation tests reconstruction but is not used to award events in production.
- Check team rosters rather than side labels for match identity. Unverified alternate rosters, reset or multipart segments without consistent scores, missing adjacent observations and dropped native streams can still prevent recovery. A one-round demo with a genuine final transition remains a one-round demo.
- Replay completeness in the results below concerns stored coordinate frames per round. It does not imply support for every radar map or tactical event channel.

## Real-demo verification

The before/after comparison used the previous normalizer on the original raw event/tick selection and the new normalizer on the recovery snapshot. The files are Source 2 demos. The Valve matchmaking sample included 17 archived demos plus two full controls from the `pgsql` folder. All 17 sample matches retained byte-identical normalized results, including the two incomplete Inferno matches. One incomplete file, SHA-256 `e1d83bb6343fe555e5c7ca262f0402eb7291ccbe5f0ba23d173a30d7ee825a03`, lacked two provable stable rosters. The second, SHA-256 `33e5e173af9f6d979b429efa82b803cf7f4db4404c1c72638b148368a510b646`, recorded 18 round boundaries but lacked complete tick rosters in every round. Both remained outside verified H3 coverage.

| Fixture | Rounds found / verified, before → after | Live deaths | Players with non-null ADR / KAST | Replay rounds with complete coordinates / total | Players with H3 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Valve Dust2 | 16/16 → 16/16 | 113 → 113 | 10/10 → 10/10 | 16/16 → 16/16 | 10 → 10 |
| Valve Office | 21/21 → 21/21 | 156 → 156 | 10/10 → 10/10 | 19/21 → 19/21 | 10 → 10 |
| FUT–Liquid Cache | 1/0 → 18/18 | 8 → 117 | 10/10 → 10/10 | 1/1 → 18/18 | 0 → 10 |
| FUT–Liquid Dust2 | 1/0 → 22/22 | 7 → 140 | 10/10 → 10/10 | 1/1 → 22/22 | 0 → 10 |
| Aurora–Spirit Mirage | 1/0 → 22/22 | 7 → 145 | 10/10 → 10/10 | 1/1 → 22/22 | 0 → 10 |

Non-null M2 values from a one-round report only describe that one normalized interval. The three tournament spot checks used the actual parser and replay children, validated H3 and ratings, published and reread bound EVP and replay artifacts, and projected Radar and Player Style. These checks used temporary paths and no database or HTTP. The controls had identical normalized JSON, scoreboard, K/D/A and replay frame counts. Temporarily masking round five's start or freeze end restored exact source ticks on both controls. Masking the official end restored the actual score transition 448 ticks earlier, with all winners, scores, K/D/A, ADR and KAST retained. The next interval then began one tick earlier because the original overlap guard no longer had the late official marker. Removing the freeze snapshot withheld one round in each control. Removing the entire hurt or blind stream left that metric unavailable. Silently removing only some hurt events showed the limit of M2's field-presence check, which cannot establish packet completeness by itself. Estimates used in all runs were zero.

[demoinfocs v5.3.0](https://github.com/markus-wa/demoinfocs-golang/tree/v5.3.0) independently reproduced 62/62 competitive round ordinals, winner sides, freeze ends, score transitions and live-end ticks on the three tournament spot checks. Mirage had one death at tick 77,661, after round ten's recorded end at 77,617. A freeze-only filter incorrectly includes it while the round winner was already recorded. [Awpy's round reconstruction](https://docs.rs/awpy/latest/awpy/demo/struct.Parser.html) informed the state approach. The Windows Awpy wheel download failed with a TLS handshake error, so there is no Awpy runtime comparison.

All 15 provided GOTV files contained `round_freeze_end` and lacked `round_prestart`, `round_start`, `round_end`, `round_officially_ended` and `player_blind` rows in the primary snapshot. Every file parsed successfully. The prior normalizer validated 0 rounds, while recovery validated all 310. The final score agreed with the original match panel on all 15 files. Live deaths assigned to verified match intervals increased from 121 to 2,064. All 150 player-match entries had an H3 rating, while flash attribution remained unavailable where it lacked direct evidence. Thirteen files opened before the end of the first freeze but did not record its beginning. No synthetic data was used in these totals.

| Tournament demo | Bytes | CS2 patch | Map | Rounds found / verified | Live deaths | SHA-256 |
| --- | ---: | ---: | --- | ---: | ---: | --- |
| `aurora-vs-spirit-m1-mirage.dem` | 370295302 | 14188 | `de_mirage` | 1/0 → 22/22 | 7 → 145 | `17accc02fe6ec2727063ba225593cab0efbf096033bb84e1f81c77173317eff7` |
| `aurora-vs-spirit-m2-anubis.dem` | 304908059 | 14188 | `de_anubis` | 1/0 → 19/19 | 9 → 135 | `92655b67d38bb2eb32f4afc55eef16e901b10f5e8ff0b64a050ea5f5c5ac65b7` |
| `falcons-vs-spirit-m1-mirage.dem` | 373403225 | 14188 | `de_mirage` | 1/0 → 21/21 | 8 → 145 | `bc6251413daa2447c1ff8ffea3029f92cfe5c53a6e71f286419abdc421eae410` |
| `falcons-vs-spirit-m2-anubis.dem` | 383095720 | 14188 | `de_anubis` | 1/0 → 23/23 | 7 → 156 | `da35559385e7d6e5ce42d90987647b52e79f5632544a543fcf70eb1ddb68364b` |
| `fut-vs-liquid-m1-cache.dem` | 239959053 | 14191 | `de_cache` | 1/0 → 18/18 | 8 → 117 | `4785afe3d2dba1ef97a62a9c6b30edc3770b4a10de1bd4f165ee0f13e4ea0d51` |
| `fut-vs-liquid-m2-dust2.dem` | 348285806 | 14191 | `de_dust2` | 1/0 → 22/22 | 7 → 140 | `480c07dc8616b1a70c04e9e826436adeddb92185036764916329142e22c245cb` |
| `mouz-vs-spirit-m1-dust2.dem` | 356752996 | 14188 | `de_dust2` | 1/0 → 20/20 | 9 → 138 | `49fabf21b1c26f1010df7bde71ce1ee5efd0e8f06b977c6cbef664c99916d494` |
| `mouz-vs-spirit-m2-mirage.dem` | 292715901 | 14188 | `de_mirage` | 1/0 → 18/18 | 9 → 121 | `585d972b6bcf05f54588e9cc831d82d80ba420df8e7fbcfb540958a748c94722` |
| `mouz-vs-spirit-m3-nuke.dem` | 391574824 | 14188 | `de_nuke` | 1/0 → 24/24 | 7 → 153 | `5cc1733fab4c73f800c97da177e304bbb3861cb5eca594e2f71e4889c52f56f5` |
| `spirit-vs-falcons-m1-nuke.dem` | 343276894 | 14174 | `de_nuke` | 1/0 → 21/21 | 8 → 142 | `8308cae777d53e1f626a1a96c31e2fe4c195078daaa199990bb56436a37f25a7` |
| `spirit-vs-falcons-m2-ancient.dem` | 398791123 | 14174 | `de_ancient` | 1/0 → 24/24 | 9 → 157 | `9c2d5c33124f0e685aebc5f2acf9ceca49247a36fb5100da3f8e166945a18bf2` |
| `vitality-vs-furia-m1-cache.dem` | 283521279 | 14181 | `de_cache` | 1/0 → 18/18 | 9 → 114 | `ed8f5d4621c0515c8651c6ee237922e655e7ecaf70ba682b1a48b07a72f57be8` |
| `vitality-vs-furia-m1-mirage.dem` | 359705788 | 14181 | `de_mirage` | 1/0 → 21/21 | 7 → 143 | `7cb6e7de5a4fa24476be4add95642b363a548822f859d79cf0aa38901c813573` |
| `vitality-vs-furia-m2-anubis.dem` | 323759438 | 14181 | `de_anubis` | 1/0 → 21/21 | 8 → 131 | `1b16bc3383c37de00200b0468ecfb7a11768f09176e8e0f1a80d69e6fa2bf058` |
| `vitality-vs-furia-m2-dust2.dem` | 304828588 | 14181 | `de_dust2` | 1/0 → 18/18 | 9 → 127 | `55257dd6a6c0ae4d314fd645a240145b9902da10a34b1fc97027b88d26250c1d` |
