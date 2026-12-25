# Private evidence review slice

This module stores screenshot-backed Weight Lab evidence outside every web root. The same-origin service accepts a cropped/redacted image at `/api/research/v1/contributions/{receiptId}/evidence`, then exposes only a pending-review status. There is no public object URL, bot database access, identity linkage, or reward integration. The store requires an active-receipt verifier and delete token; the service and private CLI wire those callbacks to the anonymous research store. Staff acceptance requires a visible weight value and compares it to that receipt's normalized measurement. Contribution records and screenshot evidence remain separate cohorts.

## Image handling

- Accept only static PNG, JPEG, or WebP files no larger than 5 MiB.
- Validate decoded dimensions (at most 8192 pixels per edge and 40 million total pixels), load the complete image, build a new pixels-only image, and re-encode it. Never save through the decoded source image object; this excludes source `Image.info`, EXIF/GPS, ICC/XMP, PNG text, WebP metadata chunks, and trailing source bytes.
- A repeated sanitized image is rejected through a keyed digest. The raw image is never persisted.
- The evidence-crop.html helper lets a person crop and add opaque black masks, previews the re-encoded copy, and downloads it for inspection. It never uploads or persists the source. The contribution UI accepts only a separately selected prepared PNG/JPEG/WebP and labels it pending review, never verified proof.

## Private storage and review

Configure the evidence SQLite database and object directory outside all web roots, under an owner-only directory. Receipt creation, image publication, staff review, expiry, withdrawal and receipt deletion share the configured process/cross-process lifecycle lock. Receipt deletion marks evidence pending before removal, deletes and fsyncs bytes before tombstoning the research receipt, and leaves cleanup retryable after interruption. SQLite uses rollback-journal mode and secure deletion. Objects use random private keys and mode 0600; the directory uses mode 0700. The database stores only an opaque receipt ID, opaque evidence ID, dimensions, MIME, a keyed duplicate digest, status and lifecycle timestamps. It stores no account tag, name, raw export, public URL or arbitrary staff notes.

New evidence is `PENDING_REVIEW` and is not proof or reward eligible. Its opaque receipt reference helps staff find the related self-reported sample; upload does not make the screenshot an automatically paired or verified measurement. Pending items expire after seven days. An authorized operator reviews locally through the CLI. Acceptance records a fixed reason code and retains bytes for at most 90 days after acceptance. Reject, withdraw, and expiry first commit a `DELETE_PENDING` state; the operator only sees success after unlink, object-directory fsync, and final status commit. An interrupted unlink leaves a retryable row; `purge-expired` resumes pending deletion and removes unreferenced files. Submit and orphan cleanup share SQLite's `BEGIN IMMEDIATE` write lock, so a published but uncommitted object cannot be mistaken for an orphan. Evidence reads and staff acceptance reject expired or missing/mismatched objects even when scheduled cleanup has not run. Active evidence is bounded to 10,000 records and 256 MiB.

**Do not back up the evidence database or object directory.** Exclude both from host snapshots and general data backup jobs. Evidence is deliberately not restored after deletion; if backup coverage is ever required, a separately reviewed tombstone/witness restore design is a prerequisite. Anonymous research backup rules do not apply to screenshot evidence.

Example local commands (synthetic fixtures only):

```sh
python3 -m pip install -r requirements-evidence.txt
WEIGHT_EVIDENCE_DEDUPE_SECRET='replace-with-a-random-secret-of-at-least-32-bytes' \
  python3 evidence.py list-pending
WEIGHT_EVIDENCE_DEDUPE_SECRET='replace-with-the-same-secret' \
  python3 evidence.py accept EVIDENCE_ID visible_weight_and_context --visible-weight 177000
```

The CLI is not an HTTP authentication mechanism. Run it only as the authorized owner/operator on the isolated host after private deployment and access controls are reviewed. Its default database and object paths are under `/var/lib/weight-research-private/`, outside the static site root. `purge-expired` retries pending removals and cleans unreferenced files left by interrupted submissions. No evidence fixture in this repository is a real player screenshot.

## Disposable verification

```sh
python3 -m unittest test_evidence.py
NODE_PATH=/opt/codex/runtimes/codex-primary-runtime/dependencies/node/node_modules node --test evidence-crop.test.mjs
```

Tests synthesize PNG/JPEG/WebP images with EXIF/GPS, ICC, text, and trailing bytes in temporary directories. They verify metadata removal, input/storage bounds, private permissions, deduplication, pending status, acceptance/rejection/withdrawal, cleanup retry after interruption, expired/missing object refusal, submit-versus-orphan-purge serialization, and seven/90-day deletion behavior. The real-browser cropper test verifies black masks, crop bounds, mobile width, and that the only requests are same-origin local assets.
