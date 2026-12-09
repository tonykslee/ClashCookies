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

The build is intentional: `GF_PLUGINS_PREINSTALL` is not used because a
catalog lookup does not prove the release asset bytes. The Dockerfile pins the
official Grafana base image, downloads the exact official plugin tarball, and
fails closed if its SHA-256 does not match. Do not replace this with an
unversioned UI install or a floating plugin tag.

Continuous operational-log ingestion is a separate, optional host service. It
reads `docker logs --follow` from the existing `json-file` source, performs
normalization only, posts bounded JSONL batches to loopback VictoriaLogs, and
drops a failed batch rather than retaining a second raw-log queue. Application
logging redacts credentials and explicit private payloads at source; the
forwarder does not maintain an event allowlist or filter operational fields.
Install the reviewed
`victorialogs-ingest.service` only after substituting the existing least-
privileged Docker log-reader identity. It does not mount the Docker socket,
change Dusk's logging driver, or require a Dusk restart.

Do not use `down -v`; retain `grafana_data`, `victoria_logs_data`, and the
historical dormant observability data.
