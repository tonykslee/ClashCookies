# Dusk command library

This is an isolated static directory intended for a future `/commands` route. It has no runtime API calls and does not edit or activate the homepage, Caddy configuration, API Docs, or any production route.

## Source and regeneration

The committed `catalog.json` is generated from `src/Commands.ts`, the existing API registry flattener and `src/services/CommandDocumentation.ts`. It contains the registered slash command paths, option names/descriptions/types/required state/choices, the shared documented examples, and existing `/help` details. The page is English because that is the locale of the existing source text. Do not hand-edit the catalog.

```sh
node -r ts-node/register scripts/generate-command-library.ts
node -r ts-node/register scripts/generate-command-library.ts --check
```

The generator classifies every current root into a reviewed public allowlist or a hidden list. It fails if a registered root is unclassified or a listed root disappears, so command changes require an explicit visibility decision. Hidden roots include operational, owner-only, moderation, permissions, and data-link surfaces such as `bot-logs`, `telemetry`, `force`, `dusk-admin`, and `sheet`. Documentation paragraphs that invoke hidden roots are omitted from public command details/examples, and Discord IDs and player tags in copied docs are replaced with placeholders.

Capability notes distinguish `/base-contest` as pilot-only for explicitly configured test servers; `/duskit`'s private wallet portal from separately gated earning, purchase, and transfer features; and FWA, staff, and server-configuration-dependent commands from member defaults. Per-guild roles, permissions, and setup still affect access; the page does not claim production activation.

## Route handoff

The files are deliberately separate from `ops/legal-pages/index.html` and `ops/ingress/Caddyfile`. A merger/operator can map exactly `/commands` to `index.html` and these assets to this directory: `/commands/app.js`, `/commands/styles.css`, `/commands/catalog.json`, `/commands/reviewed-screenshots.json`, `/commands/favicon.svg`, plus `/commands/images/*` only for reviewed capture files. Do not expose a generic directory listing or `/commands/*` fallback, and do not change the existing `/docs` API Docs route. This route is not active in this change. Copy/sync only `ops/commands/` to the dedicated static root as part of a separately reviewed routing handoff; this guide stays in `docs/` and is not served publicly.

## Screenshots

No screenshot is claimed or bundled, and no `/example` workflow is shown to ordinary visitors. The screenshot section stays hidden until `reviewed-screenshots.json` contains a curated image. To add one later, put the reviewed file under `images/` and add an entry with `ref` (one of the three approved synthetic link-list IDs), local `image` path, descriptive `alt`, short `caption`, `capturedAtCommit` (the 7–40 character commit SHA), `reviewed: true`, and `privacyReviewed: true`. The page renders only listed local images that pass these checks. Review actual image pixels and metadata before adding them.

## API Docs

This page is a member-facing command guide. The API Docs remain a separate technical reference for API endpoints and schemas.
