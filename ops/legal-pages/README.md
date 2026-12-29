# Draft legal pages: local preview and activation

These static files are candidates for future `https://duskhq.xyz/`, `/changelog`, `/terms`, and `/privacy` routes. The Terms and Privacy pages are explicitly drafts. None is included by active Caddy or application configuration; normal application deployment must not make them active.

The homepage and `/changelog` page read only the public API endpoint `https://api.duskhq.xyz/api/v1/changelog`. That endpoint selects published `PublicReleaseNote` rows and returns no draft, delivery, or owner verification fields. The API allows browser CORS only from `https://duskhq.xyz`; the endpoint and site routes still require a separately reviewed production routing/configuration change. The checked-in `site-config.js` carries the production server-install link, which requests the permissions Dusk's features use and not Administrator; it shows once the site files are published. The official Announcement channel link is empty, so that CTA stays hidden until an operator supplies a verified HTTPS URL.

The preview serves `/`, `/changelog`, `/terms`, and `/privacy`. `/commands` is a separate static library supplied by PR #2625; the homepage link remains hidden while `commandsRouteEnabled` is false. The exact future Caddy matcher is in `commands-route.caddy.fragment`, outside the active configuration. This PR does not copy or serve the command-library assets.

## Local preview

From the repository root, run:

```sh
python3 ops/legal-pages/preview.py
```

Then request `http://127.0.0.1:8765/`, `/changelog`, `/terms`, and `/privacy`. Other paths return 404. Stop with Ctrl-C. This preview server is for local review only; it is not a production server. The pages show a temporary-unavailable message if the public API fetch fails.

## Homepage design and artwork

The homepage uses the "Firelight" look shared with Weight Lab. `dusk.css`, `favicon.svg` and `fonts/` are byte-identical copies of the files in `ops/weights`, because the two sites ship separately; a test fails if they drift. Both fonts are under the SIL Open Font License, with the license texts beside them. `dusk.svg` is the logo cropped for the round Discord avatar, and `favicon.svg` is the simplified drawing for small sizes. The Discord messages on the page are examples with made-up clans and players.

Defense artwork is not in the repository. `home.js` reads `/assets/weight-lab/manifest.json` on the homepage's own origin, and the page works without it, just without defenses. Build that small package from the Weight Lab one, outside the repository:

```sh
python3 ops/weights/local-assets/stills.py --package <weight-lab-package> --out <new-external-directory> --only revengeTower:2,infernoTower:12,eagleArtillery:7,monolith:5,scattershot:7,firecrackerTower:1,firecrackerTower:2,xBow:14,spikyTower:1
DUSK_HOME_ART_DIR=<new-external-directory> python3 ops/legal-pages/preview.py
```

Serving it needs a second matcher for `/assets/weight-lab/manifest.json` and hash-named `.avif`, `.png` or `.webp` files, like the one in `ops/weights/weight-site.caddy.fragment`. If the site block sets a Content-Security-Policy, it must allow same-origin fonts, images and requests, plus `https://api.duskhq.xyz`.

Check the page files with `python3 -m unittest ops/legal-pages/test_preview.py`.

## Website sign-in and player linking

The homepage and changelog header show a signed-in visitor's Discord name and picture with a menu holding Your accounts and Sign out. The header shows the first letter of the name: the bot does not keep the picture yet. Showing it later needs the bot to return the avatar hash, `img-src 'self' https://cdn.discordapp.com` in the `duskhq.xyz` Content-Security-Policy, and the live privacy policy naming the profile picture first.

`/account` lets a visitor sign in with Discord and link player tags. The page calls `/auth/*` and `/account/api/*` on its own origin; the bot answers those on a separate listener that is off by default and never starts in mirror mode. Links are written through the same service as `/link create` and `/link verify`. A tag someone else holds moves only when its in-game API token is supplied.

To turn it on, an operator needs to:

1. In the Discord Developer Portal, add the redirect URL `https://duskhq.xyz/auth/discord/callback` to the production application and copy its client secret. Confirm the application is a Public Bot so others can use the invite.
2. Set in the private runtime configuration: `DUSK_WEB_ENABLED=true`, `DUSK_WEB_ORIGIN=https://duskhq.xyz`, `DUSK_WEB_HOST=0.0.0.0` (port 8082, reachable only on the private Docker network), `DUSK_WEB_SESSION_SECRET` (32 or more random characters; changing it signs everyone out), `DISCORD_OAUTH_CLIENT_ID` and `DISCORD_OAUTH_CLIENT_SECRET`.
3. Publish the account files and add `account-route.caddy.fragment` to the reviewed `duskhq.xyz` site block.
4. Set `accountRouteEnabled: true` in `site-config.js` to show the Sign in link.

Each step is a production change that needs the owner's approval. The privacy policy must be approved first.

## Future activation gate

Do not add these routes to an active Caddy file or deployment artifact until the owner has reviewed and approved both policies, filled the owner-review checklist below, and separately authorized a routing change. No deployment or live configuration change is part of this PR.

If approved later, an operator can place the files in a dedicated read-only document root and add an opt-in Caddy fragment to the reviewed `duskhq.xyz` site block:

```caddy
@dusk_legal path / /changelog /terms /privacy /site.js /site-config.js /home.js /dusk.css /home.css /dusk.svg /favicon.svg /account /account.js /account.css /fonts/anybody.woff2 /fonts/instrument.woff2
handle @dusk_legal {
	root * /srv/dusk-legal-pages
	rewrite / /index.html
	rewrite /changelog /changelog.html
	rewrite /terms /terms.html
	rewrite /privacy /privacy.html
	rewrite /account /account.html
	header X-Robots-Tag "noindex, nofollow"
	file_server
}
```

Keep the fragment outside the active include path until separately authorized. It matches only the named page and asset paths, serves only these static files, and does not add a fallback or route other public paths to the API. Review and test the full site block and path precedence before any future activation. For the separate command library, first merge both PR #2624 (this homepage link and route handoff) and #2625 (the isolated `ops/commands` assets), provision the reviewed assets at `/srv/dusk-commands`, then add the exact matcher from `commands-route.caddy.fragment` to the reviewed `duskhq.xyz` block. Only after that route is live should an operator set `commandsRouteEnabled` to `true` in `site-config.js`. Until then the nav item stays hidden, so the homepage cannot advertise a missing route. Keep the matcher outside active Caddy includes until separately authorized; do not change API documentation or ingress authentication as part of this handoff.

## Owner review checklist — not policy text

- Confirm the operator's legal name and contact details.
- Review service scope, eligibility/age handling, acceptable use, suspension, warranties/liability, governing law, and effective date.
- Confirm actual production data categories and purposes against current operation.
- Inventory hosting, logs, backup and other processors; document access, sharing, retention, deletion request handling, and backup expiry.
- Review Discord Developer Terms and App Verification requirements and confirm publication obligations for the app's actual status.
- Replace draft notices only after approval; verify pages stay inactive until then.

## Private command catalog handoff

When #2625 is rebased/updated after this PR's `/release-notes` command lands in `dev`, classify `release-notes` as **hidden** in the command library's root command classification and regenerate its checked-in catalog. Do not include its owner DM controls or recovery subcommands in `/commands`. The API command directory and `/help` overview also omit this owner-only root command; repository docs retain the owner-only policy and operational reference for maintainers.
