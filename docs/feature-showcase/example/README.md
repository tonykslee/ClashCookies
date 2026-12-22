# `/example` synthetic link-list views

**Status:** Fixture implementation proposed in PR; not merged, deployed or live-capture verified.

**Audience:** Discord administrators.

**Evidence provenance:** Deterministic synthetic fixtures rendered by the shared `/link list` helpers.

Run these privately in a guild where you have Discord Administrator permission:

- `/example ref:linklist-01` — typical Compo indicators (`=`, `+1`, `-1`).
- `/example ref:linklist-02` — mixed surplus and deficit (`++`, `−−`).
- `/example ref:linklist-03` — missing or partial ACTUAL data (`—`, `?`).

Each response is labeled **DEMO / SYNTHETIC**. The fixture uses fictional names and placeholder tags; it reads no player, database or external API state, and provides no buttons or public-post action. Unknown references return the valid IDs privately.

The command and renderer payloads are covered by `tests/example.command.test.ts`. These tests validate the fixture and listener response, not an authentic Discord screenshot. Capture images only after the command is available in an authorized Discord guild, then review the actual images for readability and privacy before adding them here.
