# Isolated local Docker runbook

**Status:** current Compose operations. For installation, native hot reload, environment variables and checks, use [development](development.md).

## Start

From the intended worktree:

~~~powershell
powershell -ExecutionPolicy Bypass -File .\scripts\dev-up.ps1
~~~

Optional parameters:

~~~powershell
powershell -ExecutionPolicy Bypass -File .\scripts\dev-up.ps1 `
  -ApiPort 3010 -WebPort 5184 -PostgresPort 54330 -ProjectName wrc-other-worktree
~~~

The script combines `docker-compose.yml` and `docker-compose.local-dev.yml` under project `wrc-local-dev` by default. Before starting it verifies:

- API and worker mount exactly `<worktree>\_local-dev\data` at `/data`;
- that path is not the owner `data` directory;
- Gateway and diagnostic published ports are loopback-only and distinct. The Web container has no published port;
- the effective configuration is saved at `_local-dev\compose.resolved.json` with local passwords and Anti-Cheat provider keys redacted.

The script creates an ignored random PostgreSQL password, starts PostgreSQL 17 with a named persistent volume, waits for its healthcheck, enables participation rating, runs `prisma migrate deploy` in the API container and gives the worker separate resource limits.

The default starts Web, Gateway, the Core API and worker, Profiles, Auth and their databases, and [Anti-Cheat](anti-cheat.md). Use `http://127.0.0.1:<WebPort>` for local Auth and see the [operator workflow](auth-service.md#operator-workflow) for account provisioning.

| Launch flags | Services started |
| --- | --- |
| None | Full stack |
| `-WithoutAuth` | Web, Gateway, Core, Profiles and Anti-Cheat |
| `-WithoutProfiles` | Web, Gateway, Core, Auth and Anti-Cheat |
| `-WithoutAntiCheat` | Web, Gateway, Core, Profiles and Auth |
| `-WithoutAuth -WithoutProfiles -WithoutAntiCheat` | Web, Gateway and Core |
| `-CoreOnly` | Core API, worker and PostgreSQL |

The existing explicit `-Profiles` and `-Auth` flags still select the named optional services. To change a running stack to a reduced configuration, run [the stop command](#stop) first, then start with the desired flags.

## URLs

- Web and public API: `http://127.0.0.1:<WebPort>` (5173 by default). Requests to `/api/v1` go through Gateway.
- Gateway liveness: `http://127.0.0.1:<WebPort>/healthz`
- Core diagnostic health: `http://127.0.0.1:<ApiPort>/api/v1/health`
- Core diagnostic Swagger: `http://127.0.0.1:<ApiPort>/api/docs`
- Profiles diagnostic readiness: `http://127.0.0.1:<ProfilesPort>/api/v1/ready` (when Profiles is running)
- PostgreSQL for explicitly configured native clients: `127.0.0.1:<PostgresPort>`

## Inspect

~~~powershell
docker ps --filter label=com.docker.compose.project=wrc-local-dev
docker logs wrc-local-dev-gateway-1 --tail 30
docker logs wrc-local-dev-api-1 --tail 30
~~~

Use job/public error codes and request IDs rather than private container paths when reporting a problem.

## Stop

~~~powershell
powershell -ExecutionPolicy Bypass -File .\scripts\dev-down.ps1
~~~

This stops containers and preserves `_local-dev\data`, the generated local secret and the named PostgreSQL volume. It does not remove volumes, images or owner data.

When Auth is enabled, its separate PostgreSQL volume and signing key are also preserved.

## Optional home-LAN access

The normal command binds to loopback. To expose the same stack's Gateway port to devices on the current private subnet, run PowerShell as administrator:

~~~powershell
powershell -ExecutionPolicy Bypass -File .\scripts\dev-up-lan.ps1
~~~

The script delegates to `dev-up.ps1` and starts the same full stack, including Anti-Cheat. Its ban-status route works through every address serving Gateway. Auth accepts both the exact LAN URL printed by the script and the loopback URL `http://127.0.0.1:<WebPort>`. Accounts are shared and each browser origin maintains its own session. Use `-WithoutAuth` or `-WithoutProfiles` to skip a service. `-SkipStart` reuses the running stack's configuration, so Auth over LAN requires a previous LAN start with the same address and port. Gateway stays bound to `127.0.0.1`. Windows `portproxy` forwards only the Gateway port, with the firewall rule limited to `LocalSubnet`. Direct service diagnostics and PostgreSQL remain on loopback. Use only test credentials on this HTTP stand.

To remove the LAN rule and stop the stack:

~~~powershell
powershell -ExecutionPolicy Bypass -File .\scripts\dev-down-lan.ps1
~~~

To close LAN access without stopping Docker, add `-KeepStackRunning`. If automatic address detection is ambiguous, pass `-LanAddress 192.168.x.x` to `dev-up-lan.ps1`.

## Isolation rules

- Give simultaneous worktrees distinct `ProjectName`, API/web/PostgreSQL ports, artifact roots and database volumes/schemas.
- Do not edit the resolved mount to point at another worktree or `data`.
- For simultaneous native refactor/stable instances, use the [native isolated setup](development.md#native-development-with-an-isolated-database) with distinct PostgreSQL schemas, data paths and ports.
- Do not run owner policy rebuild, migration, cleanup or demo processing against a data root you did not explicitly select.

## Smoke checklist

After an authorized local start:

1. health returns successfully;
2. the web shell loads at 5173;
3. an already processed isolated match opens without reading a demo;
4. rating/explanation either returns the real DTO or a typed unavailable state;
5. replay availability is independent of the match report;
6. stop the profile and confirm `_local-dev\data` and the PostgreSQL volume remain.

Uploading a real demo is a separate, explicit test authorization. A synthetic preview is not an integration smoke.
