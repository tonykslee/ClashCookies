# Dusk command library

This is an isolated static directory intended for a future `/commands` route. It has no runtime API calls and does not edit or activate the homepage, Caddy configuration, API Docs, or any production route.

## Source and regeneration

The committed `catalog.json` is generated from `src/Commands.ts`, the existing API registry flattener and `src/services/CommandDocumentation.ts`. It contains the registered slash command paths, option names/descriptions/types/required state/choices, the shared documented examples, and existing `/help` details. The page is English because that is the locale of the existing source text. Do not hand-edit the catalog.

```sh
node -r ts-node/register scripts/generate-command-library.ts
node -r ts-node/register scripts/generate-command-library.ts --check
```

The generator starts from the current registered command set and explicitly excludes the internal `dusk-admin`, `dump`, and `copy-channel` roots. It includes the three current administrator-only `/example` fixture references only. `/ticket` is marked as requiring operator configuration because native tickets are disabled unless an operator enables them. Other command access and feature behaviour can still depend on per-server roles, permissions, and setup; the page does not claim production activation.

## Route handoff

The files are deliberately separate from `ops/legal-pages/index.html` and `ops/ingress/Caddyfile`. A merger/operator can map the exact public path `/commands` and its static assets `/commands/app.js`, `/commands/styles.css`, `/commands/catalog.json`, `/commands/reviewed-screenshots.json`, and `/commands/favicon.svg` to this directory. Route `/commands` to `index.html` and `/commands/*` to the matching file under `/srv/dusk-commands`; do not add a catch-all or change the existing `/docs` API Docs route. The route is not active in this change. Copy/sync this directory to that root only as part of a separately reviewed routing handoff.

## Screenshots

No screenshot is claimed or bundled. The UI has a placeholder showcase panel for the currently implemented three synthetic references; it does not embed fabricated Discord imagery. To add an image later, put the reviewed file under `images/` and add an entry to `reviewed-screenshots.json` with `ref` (one of the three current link-list IDs), local `image` path, descriptive `alt`, short `caption`, and `capturedAtCommit` (the 7–40 character commit SHA). The page only renders listed local images. Review actual image pixels and metadata for privacy before adding it.

## API Docs

This page is a member-facing command guide. The API Docs remain a separate technical reference for API endpoints and schemas.
