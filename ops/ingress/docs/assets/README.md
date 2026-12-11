# Vendored Swagger UI assets

Unmodified files from the npm package `swagger-ui-dist@5.36.0` (Apache-2.0, see `LICENSE`):

- `swagger-ui-bundle.js`
- `swagger-ui.css`

Package integrity (from the npm registry):
`sha512-Lt6/Kb0gXmLdiabLhvso4VdJP9V7qJWB0zh0gzeXUV3+CMOTzMmvpJRSXN7EAjfwixwmoi9ezDbLHiexC7lA9A==`

`../SHA256SUMS` pins the SHA-256 of every file served under `/docs`, `init.js` and `index.html` included;
`tests/duskApi.ingress.test.ts` fails if any byte differs. To upgrade, download the new package, replace
both files, update the version here and regenerate `SHA256SUMS` in the same reviewed change. The files
are served by Caddy itself: nothing is fetched from a CDN at run time and no browser request leaves the
API origin.
