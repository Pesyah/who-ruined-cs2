# Player comparison integration

The public feature entry point is `apps/web/src/features/player-comparison/index.ts`. It exports `MatchPlayerComparison`, `ProfilePlayerComparison` and the match query-string helpers. The comparison table and styles are shared by both modes and live inside the feature.

## Match report

`MatchPage` mounts the component at the start of the public report's Statistics section, above the all-player metric and grenade charts. It passes the already loaded `MatchData`, the view model from `useAnalytics(match)`, and the versioned DTO from `useParticipationRating(match)`. The component validates the rating against the roster using the report's presentation adapter. Invalid or absent ratings display as unavailable while factual statistics remain visible.

`compareA` and `compareB` contain match-local participant IDs, including those of players without SteamIDs. The decoder tolerates invalid, repeated and stale parameters. Selection replaces the current URL while preserving other query parameters, the current fragment and scroll position. Without a fragment, a direct link containing both parameters opens at Statistics. On the initial unfiltered visit, the default pair is local until the first interaction.

Inputs are the existing match report endpoints:

- `GET /api/v1/matches/:id`, match roster and metadata.
- `GET /api/v1/matches/:id/analytics`, factual `m2-1` analytics through the existing view adapter.
- `GET /api/v1/matches/:id/experimental-participation-rating`, stored rating `m4.3-participation-rating@1` (historical H2) or `@2` (H3). The scorer version is shown beside its value. The comparison never fetches this endpoint on its own.

The table shows available K/D/A, K/D, round counts, ADR, enemy damage, KAST, trades, openings, grenade damage, enemy flashes and clutch wins by observed situation. K/D uses the displayed kills and deaths and is unavailable at zero deaths. A dash means the value is missing. Bars are scaled independently for each row. Highlighting covers comparable rate rows; deaths and raw counts carry no advantage marker.

The optional Chrome regression uses an already running dev frontend and a saved full match with analytics and a stored rating. The unavailable-rating case intercepts that response in the browser and labels it synthetic.

```powershell
$env:WRC_MATCH_ID = '<saved-match-id>'
node --test tests/browser/match-comparison.test.mjs
```

Set `WRC_WEB_ORIGIN` for a frontend on another port or `CHROME_PATH` for a different Chrome or Chromium executable.

## Personal and public profiles

In the personal profile, mount `<ProfilePlayerComparison link={linkQuery.data}/>` within the existing Auth provider and pass the current account's **loaded** `AuthPlayerLink`. Render the existing link-query error or retry state when that private query fails. The module waits for authentication and the link, and shows the existing sign-in or link prompt as appropriate.

In the public profile, provide a comparison entry point for signed-in viewers. The integrating page can pass the same current-account link and `initialSteamId={viewedSteamId}` to the module in a panel or pass the public SteamID as an initial parameter to the personal comparison. Use the known public SteamID or the module's explicit SteamID64 field. There is no public name directory or account search. Show the missing-link prompt when the current account has no link. Two equal SteamIDs are rejected.

The manual link selects the public gameplay history to put in column A. Its `UNVERIFIED` status remains visible in the interface. It does not prove ownership or merge Auth and gameplay identities.

The feature makes one history request per selected identity, using `GET /api/v1/players/:steamId/profile/matches?limit=20` and validating `player-profile-history@1` and its SteamID bindings. Both 10- and 20-match selections use those two bounded pages. The service orders unique demos by play time, with upload-time fallback. The UI shows the actual sample size and date range and can keep one side visible if the other fails. Existing profile freshness notices can be carried into the embedding page; the history endpoint supplies no profile synchronization headers.

### Historical aggregation

- Win rate is wins divided by matches with known results, including draws in the denominator. A pool with no known results is unavailable.
- K/D, ADR and KAST use summed verified numerators and their recorded denominators from the selected matches. KAST is expressed as a percentage. Zero total denominator yields unavailable. Partial rate cells show the verified numerator and denominator, with match coverage.
- Counts sum measured values and flag incomplete coverage. Confirmed zero is preserved. Coverage indicates how many applicable matches supplied measurements.
- Average rating uses the existing stored values within one exact policy ID and digest. Different policies have separate rows and cannot share a bar. Profiles currently publish H3 only.
- Map rows show known-result win rates and sample coverage for each map. Missing map identity is kept out of map-specific rows.

## Follow-up scope

HS% and shot accuracy have no usable field in the compared DTOs. Additional history windows beyond 20 would require explicit product limits and a paged or aggregated read. Existing locale keys cover the current controls in all supported languages. Integration can add dedicated action copy for the A ⇄ B control and duplicate-player validation through WRC Locale Kit.
