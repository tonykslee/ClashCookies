# Tracked layout link redirect

`GET /l/<recordId>?id=<clash layout id>` records that a layout link was opened and redirects to the official
`link.clashofclans.com` address. It restarts the layout's **estimated** 28-day countdown; it does not prove the
game opened or renewed the link.

Off by default. Until it is configured, every posted link is the official Clash link and behavior is unchanged.

## What the bot does

- Looks the record up by `<recordId>` and redirects to its current link, so old posts follow a replaced link.
- Counts a person's `GET` at most once per 10 minutes. `HEAD`, known preview bots, crawlers and prefetch are
  forwarded but not counted. No person or address is stored or logged.
- If the record cannot be read, or the bot is down, the visitor goes to the layout named in `?id=`.

## Activation (needs owner approval for each step)

1. Apply migration `20261228040000_add_layout_last_opened_at` through the normal release.
2. Add `ops/legal-pages/layout-link-route.caddy.fragment` to the reviewed `duskhq.xyz` site block. If that
   block already has a `handle_errors 502 503 504` section, merge the redirect into it. Keep the block's
   access log free of caller addresses and query strings.
3. Check `https://duskhq.xyz/l/x?id=TH18%3AWB%3Atest` forwards to Clash while the bot listener is still off.
4. Set `DUSK_LAYOUT_LINK_ORIGIN=https://duskhq.xyz` and `DUSK_WEB_HOST=0.0.0.0` in the private runtime
   configuration and restart. Port 8084 (`DUSK_LAYOUT_LINK_PORT`) stays on the private Docker network.
5. Tap a posted link on a phone and confirm the layout's Info shows "Last opened".

To turn it off, remove `DUSK_LAYOUT_LINK_ORIGIN` and restart. Links already posted keep forwarding only while
the Caddy route stays in place, so leave the route.
