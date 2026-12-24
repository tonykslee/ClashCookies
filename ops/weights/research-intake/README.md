# Weight Lab research intake prototype

This package is a loopback-only, disabled-by-default intake service for the approved Weight Lab contribution flow. It accepts a versioned normalized defense summary and recent measured weight, stores only the allowlisted sample in a private SQLite file, and returns a durable receipt after commit. It does not parse or retain native exports, connect to the bot database, accept identity or screenshots, issue rewards, or alter the static calculator. The existing Caddy route does not forward API requests and has no mount or route to this service.

## Contract

- `POST /api/research/v1/contributions` is the only create route.
- `POST /api/research/v1/contributions/{opaqueReceiptId}/delete` is the only delete route; a successful response confirms active-store deletion and the 30-day maximum backup expiry.
- Both require an exact configured `Origin`, `application/json`, bounded request bodies, and no transfer encoding. There is no CORS, GET/HEAD, health, or fallback route.
- Create requires `schemaVersion: 1`, explicit `consent: true` and the allowlisted `weight-research-v1` consent-copy version, TH17–19, allowlisted defense building IDs, bounded integer levels/counts and parser/catalog provenance. Extra fields or duplicate JSON keys are rejected, so tags, names, clan data, credentials, raw JSON, screenshot URLs, and other private fields cannot enter the record.
- Measurement mode is either a visible weight or war gold storage value. Storage mode is normalized server-side as `storageValue × 5`. Capture time must be within 24 hours and no more than five minutes in the future; method must be friendly challenge or battle-day war.
- Samples without an image are `self-reported`. This service has no evidence review or reward path.
- `Idempotency-Key` must be a fresh random URL-safe value. Repeating an identical request returns the same receipt; changing the payload under that key is a conflict. A canonical duplicate under a different key is rejected even if defense rows arrive in a different order. Parser provenance is the explicit `weight-lab-native-import-v1` identifier; arbitrary strings are rejected. The active store is capped at 10,000 rows and each normalized record at 32 KB; a full store rejects new data without partial writes. The client key and deletion token are never stored. Receipt and deletion tokens are derived with a required 32-byte server secret; SQLite stores keyed/digest hashes only.
- The database stores an opaque receipt, normalized record, keyed sample-dedupe digest, keyed idempotency hash, deletion-token hash, and retention timestamps. It stores no IP address. The process has a 1,000-request total per-day in-memory ceiling. A non-loopback listener request also has an in-memory per-address ceiling (120 requests per address per 15 minutes); loopback addresses skip that bucket because a trusted reverse proxy would otherwise collapse every visitor into one key. A future private proxy must provide its own non-spoofable edge throttling and keep the app unreachable except through the reviewed same-origin route. This prototype contains no proxy configuration and is not deployable as a public service. The WSGI access logger is suppressed.

SQLite uses rollback-journal mode with `secure_delete=ON` on every service connection; the service does not create WAL/SHM files. The separate tombstone ledger starts with a version marker that is required by later operations. An existing database with a missing ledger fails closed. Receipt and delete-token hashes are stored as a bound pair, so a valid token for one deletion cannot confirm another receipt. The ledger has a 64 MiB hard ceiling; deletion and retention purge fail closed without deleting active rows when the ceiling would be exceeded. Operator maintenance for a capped ledger requires a separately reviewed archival/restore procedure before any public use.

The native export row shape follows the public [Rush Helper parser](https://raw.githubusercontent.com/mateobaricevic/coc-rush-helper/main/dist/engine.js). Building IDs use the pinned [ClashKingAssets building catalog](https://github.com/ClashKingInc/ClashKingAssets/blob/6da8ce864afe2b4510d3342e1c7374e48d7f5a49/assets/static_data/buildings.json) at `6da8ce864afe2b4510d3342e1c7374e48d7f5a49`. Server-side caps and max levels match the checked Weight Lab catalog at snapshot `71ed75d6d186171c79a9d9061dbd32fdc4635bea`; Archer Tower 21 and Scattershot 7 are accepted only as merge-candidate counts, not full inventories. This version is a deliberately selected defense-only research slice. It does not claim to be the full research schema: traps, walls, heroes, troops, research, spells, equipment, pets, Guardians, and other verified fields need explicit category schemas and provenance in later approved work. Unknown fields are rejected, not retained as arbitrary JSON. The payload records user-submitted values for research. This service validates structure, bounds, known per-TH levels/counts, measurement freshness, and supported ID namespaces; it does not prove the village or measurement is genuine and does not replace planner action validation. Unsupported fields are not synthesized as zero.

## Local disposable test

From this directory:

```sh
python3 -m unittest test_app.py
```

All tests use temporary directories, synthetic values, and a disposable SQLite database. They cover the disabled default, same-origin and method/path restrictions, consent and exact schema, body size/duplicate keys, direct/storage measurements, freshness, canonical duplicate and idempotency conflicts, store capacity and ephemeral limits, deletion-token checks, retention purge, and tombstone replay against an older snapshot. A real loopback HTTP request exercises the WSGI entry point.

## Runtime gate

The process exits by default because `WEIGHT_RESEARCH_ENABLED` defaults to `0`. Enabling the service requires all of these: an explicitly approved isolated runtime, `WEIGHT_RESEARCH_ENABLED=1`, exact HTTPS `WEIGHT_RESEARCH_ALLOWED_ORIGIN`, `WEIGHT_RESEARCH_TOKEN_SECRET` containing at least 32 bytes, separate `WEIGHT_RESEARCH_DB` and `WEIGHT_RESEARCH_TOMBSTONES` paths on private storage, and a loopback bind. Keep the token secret stable through the lifetime of stored records and the backup window; rotation needs a reviewed dual-key migration. The default database is `/var/lib/weight-research/research.sqlite3`; the tombstone ledger defaults to `/var/lib/weight-research-tombstones/tombstones.log` and must be mounted/backed up independently. The default listener is `127.0.0.1:8767`; non-loopback listener configuration is rejected. No compose, Caddy, DNS, server, or production environment settings are included in this PR.

Do not put bot database variables or credentials into this process. When eventually containerized, use a separate unprivileged container, read-only root filesystem, only its private SQLite volume, no bot network/database access, and a narrowly reviewed same-origin proxy. Any proxy must avoid durable request IP/path/body logs for these endpoints. Deployment image pinning and a reviewed container/ingress change are still required.

## Retention and restore

- Accepted sanitized records expire 365 days after durable receipt. `--purge-expired` deletes expired records and records opaque receipt/idempotency tombstones.
- A deployed operator must schedule the disabled-service `--purge-expired` maintenance command at least hourly; request-time purge and startup purge are additional safeguards, not the retention schedule. The maintenance command needs only `WEIGHT_RESEARCH_DB` and `WEIGHT_RESEARCH_TOMBSTONES`; keep `WEIGHT_RESEARCH_ENABLED=0` for that job. Example inside the separately reviewed runtime: `python3 app.py --purge-expired`.
- Deletion writes receipt, idempotency, and deletion-token hashes to a separate append-only tombstone ledger and fsyncs it before removing the SQLite row. The ledger contains hashes only, never sample values or identity.
- Before any future backup workflow, back up SQLite consistently and the tombstone ledger separately. Encrypted data backups must expire no later than 30 days.
- Restore procedure: keep the service disabled, restore the SQLite snapshot, restore the latest tombstone ledger from its independent backup, call `ResearchStore.replay_tombstones()` (or the maintenance command), run expiry purge, and verify no tombstoned record remains before allowing writes. If the current tombstone ledger is unavailable, do not reopen the service from an older backup.
- The user-held delete token is not retained, so an accepted receipt is needed to authenticate deletion. Deletion is immediate from the active SQLite store; the receipt should state the 30-day maximum backup expiry.

This package is an implementation slice only. It is not connected to `weights.duskhq.xyz`, and it must remain unexposed until the later consent/receipt UI and separately reviewed service/ingress work are integrated.
