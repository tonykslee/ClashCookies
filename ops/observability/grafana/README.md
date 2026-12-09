# Optional Grafana evaluation

Grafana is intentionally disabled by default through the `grafana` Compose
profile. It is an independently managed UI over VictoriaLogs, not an ingestion
dependency. Stopping or removing it must not stop VictoriaLogs, delete its data,
or affect Dusk, PostgreSQL, backups, or the built-in VictoriaLogs UI.

The service uses:

- official Grafana `13.4.0`, pinned in Compose to the verified Linux/amd64
  image digest;
- the official VictoriaMetrics VictoriaLogs datasource plugin `0.35.0`;
- a persistent `grafana_data` volume for Grafana configuration and dashboards;
- a provisioned internal VictoriaLogs datasource at `http://victoria-logs:9428`;
- loopback-only access on `127.0.0.1:3000`;
- a 512 MiB memory and swap ceiling.

The plugin release asset was independently identified as:

`victoriametrics-logs-datasource-v0.35.0.tar.gz`

`sha256:9b172d73c1df0e5c6b2859244f072315f22a0144f9c41fc2cd3bea4e18b6b44d`

Before enabling the profile, the owner must create a root-owned password file
and set `GRAFANA_ADMIN_PASSWORD_FILE` to its path without displaying its
contents. The repository contains no Grafana credential.

The supported opt-in commands are:

```bash
docker compose -f ops/observability/docker-compose.yml --profile grafana up -d grafana
docker compose -f ops/observability/docker-compose.yml --profile grafana stop grafana
```

Do not use `down -v`; retain `grafana_data`, `victoria_logs_data`, and the
historical dormant observability data.
