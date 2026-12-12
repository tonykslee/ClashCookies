# Grafana HTTPS ingress runbook (`logs.duskhq.xyz`)

Tracking issues: [#2360](https://github.com/tonykslee/ClashCookies/issues/2360) (ingress),
[#2378](https://github.com/tonykslee/ClashCookies/issues/2378) (access allowlist). Related: #2290, #2292.

**Status:** the ingress was activated under #2360 (see its comments). The access allowlist is **not** on the VPS until
the owner approves it and the installer is re-run. Nothing here changes DNS or production without approval.

## Design

```
Internet ─443─▶ dusk-ingress-caddy ─┬─ api.duskhq.xyz  ─▶ clashcookies-app:8081   (unchanged)
                                    └─ logs.duskhq.xyz ─▶ clashcookies-grafana:3000
                                         network dusk-logs-edge (internal; Caddy and Grafana only)
Owner ──ssh -L 3000──▶ 127.0.0.1:3000 on the VPS (unchanged, break-glass)
```

- Overlay only. `ops/ingress/` and `ops/observability/docker-compose.yml` are not edited. No new service, port or cost.
- Sign-in is GitHub OAuth. Only numeric GitHub user IDs on the [allowlist](#access) get a role (`Viewer` or
  `Editor`); strict role mapping rejects every other account before a Grafana user exists. No anonymous access, no
  local sign-up.
- **MFA is enforced by GitHub, not by Grafana.** Grafana cannot see whether 2FA was used, so keeping 2FA on the
  GitHub account is the control.
- At the public edge: password and token (`Authorization` header) login, `auth_token` URL parameters, sign-up,
  snapshots, public dashboards, metrics, Grafana Live and the raw datasource proxy are refused. VictoriaLogs is on
  no shared network with Caddy.
- Every other login mechanism (anonymous, auth proxy, JWT, LDAP, passwordless, other OAuth providers) is switched
  off explicitly, and the installer refuses to run if Grafana holds any account besides `admin` and GitHub users.
- The access log records no request, header or address, as for the API.

### What a session is worth

The edge blocks password and token **login**. It does not know how an existing session was obtained: a
`grafana_session` cookie issued by any login, including the `admin` password over the SSH tunnel, is accepted at the
public hostname. A session is a bearer credential; Caddy attests no MFA for it, and GitHub 2FA protects only the
GitHub sign-in. Sessions end after 24 hours idle or 7 days. Do not copy cookies or HAR files anywhere, and use
Force logout (below) if one may have leaked.

## Access

`/etc/clashcookies/grafana-access.list` (root only) is the source of truth. The owner, the ID given to the installer,
is always `Editor` and cannot be revoked or lowered by these commands. Run on the VPS (`ssh clash-ovh-admin`):

```bash
sudo bash /opt/dusk-logs-ingress/access.sh list
sudo bash /opt/dusk-logs-ingress/access.sh grant <github-user-id> Viewer <github-login>
sudo bash /opt/dusk-logs-ingress/access.sh revoke <github-user-id>
sudo bash /opt/dusk-logs-ingress/access.sh sync
```

**Before granting:**

- Get the numeric ID with `gh api users/<login> --jq .id` and confirm the login with the person. The ID, not the
  login, decides access; the login is only a label and can be renamed.
- Have the person confirm that two-factor authentication is enabled on their GitHub account. Neither Grafana nor
  this script can check it.

**What a change does:** saves the list, recreates only the Grafana container, then ends **every** GitHub session, so
everyone permitted (the owner included) clicks sign in again. Expect a few seconds of Grafana interruption. The local
`admin` sessions over the SSH tunnel are left alone. A revoked person's Grafana account record stays but cannot sign
in; dashboards and data are not deleted.

**If a change fails** it disconnects the public network, prints why and exits `2`. Fix the cause (usually Grafana
health or a mismatched `admin` password) and run `sync`, which also restores public access. Run `sync` too after an
interrupted command. `list` shows whether the running Grafana matches the list.

**What the roles can see:** `Viewer` can open dashboards but not edit them. It is **not** a data restriction:
Grafana lets any signed-in user query the data source, so both roles can read all forwarded logs. Grant either only
to people trusted with them.

## Owner steps

Do 1 to 3 any time. **Do step 4 (DNS) only when you approve activation.**

1. **GitHub 2FA.** <https://github.com/settings/security> must show two-factor authentication enabled
   (authenticator app or passkey).
2. **OAuth app.** <https://github.com/settings/developers> → OAuth Apps → New OAuth App:
   - Application name: `Dusk logs`
   - Homepage URL: `https://logs.duskhq.xyz`
   - Authorization callback URL: `https://logs.duskhq.xyz/login/github`
   - Leave device flow off. Create it, then generate a client secret.
3. **Store the two values on the VPS** (`ssh clash-ovh-admin`). Each command prompts; nothing is echoed or saved in history:

   ```bash
   sudo bash -c 'umask 337; read -rsp "Client ID: " v; printf %s "$v" > /etc/clashcookies/grafana-github-client-id; echo'
   sudo bash -c 'umask 337; read -rsp "Client secret: " v; printf %s "$v" > /etc/clashcookies/grafana-github-client-secret; echo'
   sudo stat -c '%a %U:%G %n' /etc/clashcookies/grafana-github-client-*   # expect 440 root:root
   ```
4. **Porkbun DNS.** Domain Management → `duskhq.xyz` → DNS → add record: Type `A`, Host `logs`,
   Answer `192.99.70.6`, TTL `600`. Add no `AAAA`. Leave `api` and the parking records as they are; the explicit
   record overrides the wildcard. Check from another machine: `nslookup logs.duskhq.xyz 1.1.1.1` shows only
   `192.99.70.6`. The hostname becomes public in certificate transparency logs once the certificate is issued.

The owner's numeric GitHub ID (public): `gh api users/<login> --jq .id`.

## Install (administrator, after approval and DNS)

1. On a trusted workstation, from the reviewed and merged revision, create the archive and **keep the digest it
   prints**. It is the independent reference for step 2.

   ```powershell
   git -c core.autocrlf=false archive -o grafana-ingress.tar <sha> ops/observability/ingress
   ```

   ```powershell
   (Get-FileHash grafana-ingress.tar -Algorithm SHA256).Hash.ToLower()
   ```

   ```powershell
   scp grafana-ingress.tar clash-ovh:
   ```

2. On the VPS (`ssh clash-ovh-admin`), copy the archive into a root-owned directory and check the root-owned copy
   against the digest **typed or pasted from the workstation**, not one computed on the VPS:

   ```bash
   sudo install -d -m 0755 /opt/dusk-logs-staging
   sudo cp /home/tilo/grafana-ingress.tar /opt/dusk-logs-staging/
   echo '<workstation digest>  /opt/dusk-logs-staging/grafana-ingress.tar' | sha256sum -c -
   ```

   Stop unless it prints `OK`. Then unpack and run:

   ```bash
   sudo tar -xf /opt/dusk-logs-staging/grafana-ingress.tar -C /opt/dusk-logs-staging --no-same-owner --no-same-permissions
   cd /opt/dusk-logs-staging/ops/observability/ingress
   sudo bash install.sh --preflight --owner-id=<id>
   sudo bash install.sh --apply --owner-id=<id>
   ```

`--owner-id` is the owner's ID. The first run creates the allowlist with that ID as `Editor`; later runs keep every
entry and refuse a different owner ID. `--apply` also ends existing GitHub sessions.

**Upgrading the #2360 install:** the same steps with the new revision. Existing Editor access is preserved; sign in
again afterwards, then add others with `access.sh grant`.

`--preflight` changes nothing. It refuses staging that is not root-owned, and checks: the secrets, DNS, Grafana and
API health, that any existing `dusk-logs-edge` network is an internal bridge with no member besides Grafana and
Caddy (it is never adopted or removed otherwise), that Grafana and VictoriaLogs publish on loopback only, that the
break-glass `admin` password works and no unexpected Grafana account exists, both merged Compose projects and the
combined Caddyfile.

`--apply` copies the overlay to `/opt/dusk-logs-ingress`, creates the internal network and recreates **only Grafana,
then only Caddy**. It then checks the API (401 without a key, `/docs` 200) and the logs site (401 anonymous, 403
metrics) with real certificate verification, that the network holds exactly the two containers, that Caddy cannot
connect to the VictoriaLogs address, and that host port bindings are unchanged. Any failure restores the base
configuration automatically. Expect a few seconds of API and Grafana interruption. VictoriaLogs, Dusk, PostgreSQL
and all volumes are untouched.

## Acceptance after install (from a machine that is not the VPS)

| Check | Expected |
|---|---|
| `curl -sI http://logs.duskhq.xyz/` | `308` to https |
| `curl -s -o /dev/null -w '%{http_code}\n' https://logs.duskhq.xyz/api/user` | `401`, no certificate error |
| `curl -s -o /dev/null -w '%{http_code}\n' -X POST https://logs.duskhq.xyz/login` | `403` |
| Same for `https://logs.duskhq.xyz/metrics` and `/api/health` | `403` |
| `Test-NetConnection 192.99.70.6 -Port 3000` (and `9428`) | fails |
| Browser: **Sign in with GitHub** as the owner | dashboard loads, panels have data |
| Browser: a different GitHub account, if one is available | refused |
| `ssh -L 3000:127.0.0.1:3000 clash-ovh`, then `http://localhost:3000` as `admin`, in a browser | signs in and the dashboard loads |
| Browser, owner: Explore with the VictoriaLogs source, then **Stream filters** | log lines and field names appear |
| `node dusk-api-external-check.js --ip 192.99.70.6` ([API runbook](dusk-api-https-ingress.md)) | every line `PASS` |
| On the VPS: `docker stats --no-stream`, `free -m` | Caddy under 96 MiB, Grafana under 512 MiB, 2 GiB or more available |

Record the results in #2360.

## Keeping it applied

The overlay exists only in containers created with its extra `-f` files. A plain `docker compose up` of either base
project (an API ingress update, an observability or Grafana upgrade) **drops it**. That fails closed: the site
disappears or returns 502 while the API keeps working, and GitHub login is gone from Grafana. After any such change,
and after changing this overlay, re-run from a freshly verified staging copy:

```bash
sudo bash install.sh --apply --owner-id=<id>
```

Container restarts and host reboots keep the overlay; only recreation drops it.

## Break-glass and rollback

- **Close public access now** (tunnel keeps working): `docker network disconnect dusk-logs-edge clashcookies-grafana`.
  Re-run `--apply` to restore.
- **Lost GitHub access:** use the SSH tunnel and the local `admin` password
  (`/etc/clashcookies/grafana-admin-password`, readable by an administrator). This login never depends on GitHub,
  DNS, Caddy or certificates.
- **Suspected account or session compromise:** `access.sh revoke <id>` for a maintainer. For the owner account, close
  public access, revoke the OAuth app's client secret on GitHub, and end sessions over the tunnel (Administration →
  Users → the user → Force logout).
- **Full rollback:** `sudo bash /opt/dusk-logs-ingress/install.sh --rollback`. It recreates Caddy and Grafana from
  their base files and removes the network. Grafana data, the secrets, certificates and DNS stay; remove the `logs`
  DNS record and the OAuth app by hand if abandoning the feature.

## Validation in this repository

- `tests/grafanaIngress.test.ts`: overlay contract, the installer's refusals, ordering, automatic restore and
  rollback, and the access commands' refusals, ordering and fail-closed paths, against stubbed `docker`, `curl` and
  `getent`.
- `ops/observability/ingress/accept-disposable.sh` (CI, or any Docker host): the real overlays with pinned Caddy,
  Grafana and VictoriaLogs and a stand-in GitHub. It seeds records, then checks every provisioned dashboard panel
  query and an Explore search through the public edge, the authentication refusals, network membership and address
  reachability, log redaction, an outage and rollback to the base files. It runs the real `access.sh` to
  grant, lower and revoke a second account, checking that earlier sessions are refused, and to close and restore
  public access. Unique names, no published ports.
- `BROWSER_HOLD=900` runs the same stack for a manual browser check over loopback (see the script header).

Not covered until activation: public DNS, the public certificate, real GitHub sign-in, a browser password login over
the SSH tunnel (only the equivalent request is tested), and `install.sh` against the production containers.
