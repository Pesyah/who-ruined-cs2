# Auth service

Auth at `apps/services/auth` owns Who Ruined accounts, token lifecycles, local credentials and Steam identities. It runs as an optional NestJS process with its own Prisma Client, migrations and dedicated PostgreSQL 17 cluster. Gateway exposes the Auth routes listed below. Core and Profiles keep their public routes and their private publication protocol independently of Auth.

## Within Auth

| Data | Responsibility |
| --- | --- |
| `AuthUser` | Permanent UUID, display name, status and timestamps |
| `AuthPassword` | Unique canonical login and Argon2id password hash |
| `AuthExternalIdentity` | Provider-verified identities, unique on `(provider, providerUserId)` |
| `AuthPlayerLink` | Manual or Steam-verified SteamID64 and in-game nickname, keyed by account UUID |
| `AuthSteamFlow` | Expiring OpenID challenges, browser binding digests, and one-time verified results |
| `AuthSession`, `AuthRefreshToken` | Session family with absolute/idle expiry, revocation and token-digest history for reuse detection |
| `AuthLoginLimit` | PostgreSQL counters for independent source-address and canonical-login limits |

Usernames accept 3–32 ASCII letters, digits, underscores and hyphens, starting with a letter or digit. ASCII case is folded before uniqueness checks. Display names support Unicode. Passwords are not normalized and are limited to 1,024 UTF-8 bytes. The operator CLI requires at least 12 characters and allows long passphrases. Argon2id uses a random salt per password. The default cost is 19 MiB, two iterations and parallelism one. Environment settings can raise the bounded cost. Login performs a dummy Argon2id verification for unknown accounts and uses the same credential error for invalid passwords and disabled accounts. [OWASP Password Storage](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)

The dedicated PostgreSQL container prevents Core's existing PostgreSQL admin role from reading Auth. Auth connects as `wrc_auth`, a non-superuser limited to its database, and applies only its own migrations. The provisioner uses a separate admin secret. The runtime sees the Auth database network and the private Gateway link. Core, Profiles and Web have no connection to the database network. Profiles owns the published match statistics and aggregates.

## Tokens and request protection

- Access tokens are ES256 JWTs valid for 12 minutes by default. They contain `iss`, `aud`, `sub` (account UUID), `sid` (session UUID), `iat` and `exp`. The issuer is `<AUTH_ORIGIN>/api/v1/auth`, the audience is `who-ruined-api`, `typ` is `at+jwt` and `kid` identifies the configured P-256 public key.
- Refresh tokens use 32 cryptographically random bytes. Auth stores only their SHA-256 digests and tracks rotation with a session-row lock. A second use of a spent token revokes the family. Logout revokes the family and clears the cookie. Session tokens have a 30-day absolute lifetime and a 7-day idle lifetime by default. Password rotation and account disable revoke existing families. Repeated logout returns 204.
- The browser receives a host-only `HttpOnly; Secure; SameSite=Strict; Path=/` production cookie named `__Host-wrc_refresh`. The explicit `local-dev` mode accepts exact `http://127.0.0.1:<port>` and uses `wrc_refresh_dev`.
- The LAN launcher configures two exact origins behind Gateway: the private IPv4 HTTP address and the local `127.0.0.1` HTTP address. Both use the same accounts and rate limits. The LAN origin has its own JWT issuer and host-only `HttpOnly; SameSite=Strict` cookie, `wrc_refresh_lan_dev`. Its stable, revocable refresh secret lets browsers without Web Locks reload and refresh concurrently. The digest is scoped to LAN mode and the session is capped at eight hours with a maximum two-hour idle timeout. Production and loopback retain refresh rotation. LAN HTTP does not encrypt passwords or cookies. Use test credentials and a trusted home network.
- Cookie writes (login, refresh and logout) require an exact `Origin` and matching Gateway-supplied host and scheme. If Fetch Metadata is supplied, `Sec-Fetch-Site` must be `same-origin`. Missing or foreign Origin is rejected. SameSite adds a separate browser control. Gateway overwrites forwarded IP, host and scheme before proxying.
- Default login limits are 20 attempts per minute per source and six per canonical login, shared across replicas through PostgreSQL. Each process allows up to two concurrent Argon2id checks. JSON login requests are limited to 4 KiB. Auth responses use `Cache-Control: no-store`. Logs contain request IDs and event or status information.

## Routes

| Method and route | Success | Credentials used |
| --- | --- | --- |
| `POST /api/v1/auth/login` | 200, tokens DTO and refresh cookie | JSON username and password |
| `POST /api/v1/auth/register` | 201, tokens DTO and refresh cookie | Same-origin JSON username and password, with an optional `steamId` |
| `POST /api/v1/auth/refresh` | 200, new tokens DTO and rotated cookie | Refresh cookie |
| `POST /api/v1/auth/logout` | 204, cleared cookie | Refresh cookie when present |
| `GET /api/v1/auth/me` | 200, account DTO | Bearer access JWT and active Auth session |
| `GET /api/v1/auth/player-link` | 200, `auth-player-link@1` for manual or absent links, `auth-player-link@2` for verified links | Bearer access JWT and active Auth session |
| `PUT /api/v1/auth/player-link` | 200, saved link | Bearer access JWT, active Auth session and same-origin JSON with `steamId` and `nickname` |
| `DELETE /api/v1/auth/player-link` | 200, `UNLINKED` | Bearer access JWT, active Auth session and same origin |
| `POST /api/v1/auth/steam/start` | 200, Steam redirect URL and 10-minute OpenID cookie | Same-origin JSON with `mode`, access JWT for `LINK` or `REPLACE`, and the Who Ruined password for `REPLACE` |
| `GET /api/v1/auth/steam/callback` | 303, fixed application return page | OpenID response and matching OpenID cookie |
| `POST /api/v1/auth/steam/finish` | 200, tokens DTO and refresh cookie | Same-origin JSON with `state` and `claim`, OpenID cookie, and an active refresh cookie to link or claim |

The Auth schemas live at [packages/contracts/src/auth.ts](../packages/contracts/src/auth.ts). Private `/api/v1/auth/health` and `/api/v1/auth/ready` are available on the service network. Readiness queries the owned schema. Operator commands and diagnostic routes are private. If Auth is stopped, Gateway returns `503 AUTH_UNAVAILABLE` for its routes. Public reads and jobs continue on their existing upstreams.

Registration uses the same password rules as the operator CLI and creates an active account, its credential, an optional manual player link and the first session in one transaction. The login keeps its entered case for display and is canonicalized for authentication and uniqueness. If that login already exists, the endpoint returns `409 USERNAME_TAKEN`. After a lost response, use the login form with the same credentials. Registration has a separate maximum of five attempts per minute per source IP, capped by the configured login IP limit, and shares the existing per-process Argon2 limit. A linked account uses the login as a fallback nickname until the user changes it in About me.

Manual links use `source: MANUAL` and `verificationStatus: UNVERIFIED`. Several accounts may have entered the same SteamID64 before verification. Verified links use `source: STEAM` and `verificationStatus: VERIFIED` and reject manual edits and deletion with `STEAM_LINK_CONFLICT`. Public player history still reads from Profiles.

## Steam sign-in and linking

The browser opens [Steam OpenID](https://partner.steamgames.com/doc/features/auth#website) directly. Auth verifies the assertion at the trusted Steam HTTPS endpoint. It binds the signed return URL to the configured site origin and one-time state. A separate `HttpOnly; SameSite=Lax` cookie makes the top-level callback possible while refresh cookies retain `SameSite=Strict`. The callback redirects to a fixed application page. Only the subsequent same-origin finish request can issue the JWT and refresh cookie. PostgreSQL serializes writes for the same SteamID and rejects reuse of a consumed flow.

- A verified Steam identity signs in to its existing account. A SteamID with no prior link creates a passwordless account. OpenID supplies the SteamID64, so the account uses a fallback display name and requires no Steam Web API key.
- When a SteamID is present only as a manual link, Auth returns `STEAM_LINK_REQUIRED`. Sign in to the intended Who Ruined account and explicitly confirm the link within the original challenge. The confirmation checks that the account already has that SteamID. It preserves the account UUID and nickname.
- The action in About me binds the Steam challenge to the current session. A SteamID verified on another account cannot be moved. To change the verified Steam identity, confirm the current Who Ruined password and prove ownership of the new Steam account. Replacement revokes the existing Auth sessions and creates a new one. Steam-only accounts retain their sole sign-in method.

The migration `20261201120000_auth_steam_openid` adds verified link states, a SteamID lookup index and the temporary flow table. Existing links remain unverified. Compose gives Auth a dedicated egress network for Steam HTTPS. Auth exposes no host port, and its database remains on its private network.

## Operator workflow

Run from the repository on Windows.

~~~powershell
powershell -ExecutionPolicy Bypass -File .\scripts\dev-up.ps1
powershell -ExecutionPolicy Bypass -File .\scripts\auth-dev-user.ps1 -Operation create -Username dev-user -DisplayName Developer
powershell -ExecutionPolicy Bypass -File .\scripts\auth-dev-user.ps1 -Operation check -Username dev-user
~~~

The startup command includes Profiles and Auth by default. The script keeps generated PostgreSQL secrets and the private signing key under the ignored `_local-dev/auth` directory. Use `-Operation rotate-password` to set your own password through a hidden prompt. The CLI also offers `revoke-sessions` and `disable`. Repeating `create` returns the existing account without changing its password. The dev CLI checks the environment and owned database before writing. The stop script preserves both database volumes and the signing key. Keep the key across routine restarts. See [local operations](local-dev.md).

For a public deployment, terminate HTTPS at the trusted Gateway and configure the exact public HTTPS origin. The supplied local Nginx listener serves HTTP. A TLS deployment needs a TLS listener with the trusted forwarded scheme and host derived from that listener, together with production secret provisioning. Keep Auth off untrusted networks and keep the signing key private.

## Future sign-in and authorization

`authenticateWithPassword` verifies a local credential. Password and Steam sign-ins share the same session and token issuance. A future FACEIT integration can verify the provider response, resolve the unique provider identity and use the same issuance path. RBAC remains a separate task.

Services can verify access JWTs independently using an operator-distributed trusted public key and configured issuer/audience. Pin ES256 and check signature, key ID, token type, expiry, issued-at time and UUID claims. The existing verifier is in [tokens.ts](../apps/services/auth/src/tokens.ts). Distribute public keys through trusted configuration, and plan overlapping verification keys before introducing signing-key rotation. Treat headers or a user ID supplied separately by a client as untrusted. Local signature verification has no revocation feed, so a previously issued JWT can still verify offline until its expiry. `/me` checks live session and account state. Future sensitive operations that require immediate revocation need their own fail-closed server-side check.
