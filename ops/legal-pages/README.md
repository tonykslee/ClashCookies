# Draft legal pages: local preview and activation

These static files are candidates for future `https://duskhq.xyz/`, `/terms`, and `/privacy` routes. The Terms and Privacy pages are explicitly drafts. None is included by active Caddy or application configuration; normal application deployment must not make them active.

## Local preview

From the repository root, run:

```sh
python3 ops/legal-pages/preview.py
```

Then request `http://127.0.0.1:8765/`, `/terms`, and `/privacy`. Other paths return 404. Stop with Ctrl-C. This preview server is for local review only; it is not a production server.

## Future activation gate

Do not add these routes to an active Caddy file or deployment artifact until the owner has reviewed and approved both policies, filled the owner-review checklist below, and separately authorized a routing change. No deployment or live configuration change is part of this PR.

If approved later, an operator can place the files in a dedicated read-only document root and add an opt-in Caddy fragment to the reviewed `duskhq.xyz` site block:

```caddy
@dusk_legal path / /terms /privacy
handle @dusk_legal {
	root * /srv/dusk-legal-pages
	rewrite / /index.html
	rewrite /terms /terms.html
	rewrite /privacy /privacy.html
	header X-Robots-Tag "noindex, nofollow"
	file_server
}
```

Keep the fragment outside the active include path until separately authorized. It matches only the three named paths, serves only these static files, and does not add a fallback or route other public paths to the API. Review and test the full site block and path precedence before any future activation.

## Owner review checklist — not policy text

- Confirm the operator's legal name and contact details.
- Review service scope, eligibility/age handling, acceptable use, suspension, warranties/liability, governing law, and effective date.
- Confirm actual production data categories and purposes against current operation.
- Inventory hosting, logs, backup and other processors; document access, sharing, retention, deletion request handling, and backup expiry.
- Review Discord Developer Terms and App Verification requirements and confirm publication obligations for the app's actual status.
- Replace draft notices only after approval; verify pages stay inactive until then.
