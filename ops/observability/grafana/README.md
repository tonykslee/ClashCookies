# Optional Grafana evaluation

Grafana is intentionally disabled by default through the `grafana` Compose
profile. It is an independently managed UI over VictoriaLogs, not an ingestion
dependency. Stopping or removing it must not stop VictoriaLogs, delete its data,
or affect Dusk, PostgreSQL, backups, or the built-in VictoriaLogs UI.

The service uses:

- official Grafana `13.4.0`, pinned in the Dockerfile to the verified
  Linux/amd64 image digest;
- the official VictoriaMetrics VictoriaLogs datasource plugin `0.35.0`,
  downloaded from the tagged GitHub release and verified by SHA-256 during the
  image build;
- a persistent `grafana_data` volume for Grafana configuration and dashboards;
- a provisioned internal VictoriaLogs datasource at `http://victoria-logs:9428`;
- the version-controlled Dusk Operations dashboard from
  `grafana/dashboards/dusk-operations.json`;
- loopback-only access on `127.0.0.1:3000`;
- a 512 MiB memory and swap ceiling.

The plugin release asset was independently identified as:

`victoriametrics-logs-datasource-v0.35.0.tar.gz`

`https://github.com/VictoriaMetrics/victorialogs-datasource/releases/tag/v0.35.0`

`sha256:9b172d73c1df0e5c6b2859244f072315f22a0144f9c41fc2cd3bea4e18b6b44d`

Before enabling the profile, the owner must create a root-owned password file
and set `GRAFANA_ADMIN_PASSWORD_FILE` to its path without displaying its
contents. The repository contains no Grafana credential.

The supported opt-in commands are:

```bash
docker compose -f ops/observability/docker-compose.yml --profile grafana build grafana
docker compose -f ops/observability/docker-compose.yml --profile grafana up -d grafana
docker compose -f ops/observability/docker-compose.yml --profile grafana stop grafana
```

Disposable runtime acceptance is path-gated into the existing GitHub-hosted
Linux `Real Docker lifecycle` job. The script creates a fresh synthetic Grafana
password, unique project/ports, disposable volumes, and a dedicated helper
identity; it seeds only source-redacted fixture records, queries the actual
Grafana datasource API using the provisioned panel targets, and checks mixed
stdout/stderr ingestion, source replacement/reconnect, helper allow/deny,
no-data, and Grafana restart persistence. It must not be run on OVH or another
live host, and it does not enable the host ingestion unit.

The build is intentional: `GF_PLUGINS_PREINSTALL` is not used because a
catalog lookup does not prove the release asset bytes. The Dockerfile pins the
official Grafana base image, downloads the exact official plugin tarball, and
fails closed if its SHA-256 does not match. Do not replace this with an
unversioned UI install or a floating plugin tag.

Continuous operational-log ingestion is a separate, optional host service. It
reads both timestamped stdout and stderr from `docker logs --follow`, performs
normalization only, reconnects after Docker CLI/container replacement, emits
bounded gap/loss evidence, posts bounded JSONL batches to loopback VictoriaLogs,
and drops a failed batch rather than retaining a second raw-log queue.
Application logging redacts credentials and explicit private payloads at source;
the forwarder does not maintain an event allowlist or filter operational fields.

The reviewed host execution boundary is:

1. Create the dedicated `clashcookies-observability` system identity with no
   membership in the `docker` group, for example:

   ```bash
   sudo useradd --system --home-dir /var/empty --shell /usr/sbin/nologin clashcookies-observability
   ```

2. Install the root-owned mode-0755
   `ops/observability/clashcookies-docker-logs` helper at
   `/usr/local/libexec/clashcookies-docker-logs`.

3. Install the root-owned mode-0440
   `ops/observability/clashcookies-observability.sudoers` file after reviewing
   it with `visudo`. The helper accepts only a validated `--since` value and
   fixes the container to `clashcookies-app` and the command to `docker logs`.

4. Verify with `sudo -u clashcookies-observability sudo -n
   /usr/local/libexec/clashcookies-docker-logs --since=1s` that the narrow rule
   works, then install the unit after confirming the checkout path in
   `victorialogs-ingest.service`.

The unit has a 96 MiB memory ceiling and no Docker socket/group access. It uses
sudo only because the fixed root helper must read the Docker daemon; do not
replace this with unrestricted Docker-group membership. It does not change
Dusk's logging driver or require a Dusk restart. Forward only logs emitted by
the source-redacted application release; historical pre-redaction logs require
a separate reviewed handling path.

Do not use `down -v`; retain `grafana_data`, `victoria_logs_data`, and the
historical dormant observability data.

Allowlisted GitHub-account HTTPS access at `logs.duskhq.xyz` is an opt-in overlay; see
[the Grafana ingress runbook](../../../docs/runbooks/grafana-https-ingress.md). The loopback port above stays.
