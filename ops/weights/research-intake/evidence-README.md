# Private evidence review slice

This module is a local storage and review primitive for screenshot-backed Weight Lab evidence. It has no HTTP route, public URL, intake callback, bot database access, identity linkage, or reward integration. Do not expose it until a separately reviewed same-origin upload adapter and private runtime exist.

## Image handling

- Accept only static PNG, JPEG, or WebP files no larger than 5 MiB.
- Validate decoded dimensions (at most 8192 pixels per edge and 40 million total pixels), load the complete image, and re-encode it without EXIF/text/XMP metadata.
- A repeated sanitized image is rejected through a keyed digest. The raw image is never persisted.
- The local-only evidence-crop.html helper lets a person crop and add opaque black masks, previews the re-encoded copy, and downloads it for inspection. It never uploads or persists the source. It is not part of the public static allowlist; the same-origin consent/upload UI remains a separate slice.

## Private storage and review

Configure the evidence SQLite database and object directory outside all web roots, under an owner-only directory. SQLite uses rollback-journal mode and secure deletion. Objects use random private keys and mode 0600; the directory uses mode 0700. The database stores only an opaque receipt ID, opaque evidence ID, dimensions, MIME, a keyed duplicate digest, status and lifecycle timestamps. It stores no account tag, name, raw export, public URL or arbitrary staff notes.

New evidence is `PENDING_REVIEW` and is not proof or reward eligible. Its opaque receipt reference helps staff find the related self-reported sample; upload does not make the screenshot an automatically paired or verified measurement. Pending items expire after seven days. An authorized operator reviews locally through the CLI. Acceptance records a fixed reason code and retains bytes for at most 90 days after acceptance. Rejection or withdrawal commits a status change and removes the bytes immediately. `purge-expired` removes pending/accepted bytes at their deadline and leaves only the minimal lifecycle status.

Example local commands (synthetic fixtures only):

```sh
python3 -m pip install -r requirements-evidence.txt
WEIGHT_EVIDENCE_DEDUPE_SECRET='replace-with-a-random-secret-of-at-least-32-bytes' \
  python3 evidence.py list-pending
WEIGHT_EVIDENCE_DEDUPE_SECRET='replace-with-the-same-secret' \
  python3 evidence.py accept EVIDENCE_ID visible_weight_and_context
```

The CLI is not an HTTP authentication mechanism. Run it only as the authorized owner/operator on the isolated host after private deployment and access controls are reviewed. Its default database and object paths are under `/var/lib/weight-research-private/`, outside the static site root. `purge-expired` also removes unreferenced object files left if a process stopped between a database status commit and file deletion. No evidence fixture in this repository is a real player screenshot.

## Disposable verification

```sh
python3 -m unittest test_evidence.py
NODE_PATH=/opt/codex/runtimes/codex-primary-runtime/dependencies/node/node_modules node --test evidence-crop.test.mjs
```

Tests synthesize PNG/JPEG/WebP images in temporary directories and verify metadata removal, input bounds, private permissions, deduplication, pending status, acceptance/rejection/withdrawal, and seven/90-day deletion behavior. The real-browser cropper test verifies black masks, crop bounds, mobile width, and that the only requests are same-origin local assets.
