# Vendored Swagger UI

`swagger-ui-bundle.js`, `swagger-ui.css`, `LICENSE`, `NOTICE` and `swagger-ui-bundle.js.LICENSE.txt` are byte-identical copies of files in the npm package `swagger-ui-dist@5.36.0` (Apache-2.0), unmodified.

- Package integrity (npm registry): `sha512-Lt6/Kb0gXmLdiabLhvso4VdJP9V7qJWB0zh0gzeXUV3+CMOTzMmvpJRSXN7EAjfwixwmoi9ezDbLHiexC7lA9A==`
- Verify the package yourself: `npm pack swagger-ui-dist@5.36.0`, then compare `openssl dgst -sha512 -binary swagger-ui-dist-5.36.0.tgz | base64 -w0` with the value above, extract it and compare each file with `SHA256SUMS`.
- Verify this directory: `sha256sum -c SHA256SUMS` (also enforced by `tests/duskApi.ingress.test.ts`).
- Upgrade: replace the five files from a newly verified package, update the version and integrity here, run `sha256sum swagger-ui-bundle.js swagger-ui.css LICENSE NOTICE swagger-ui-bundle.js.LICENSE.txt index.html swagger-initializer.js > SHA256SUMS`, and re-run the ingress tests and `ops/ingress/validate-compose.sh`.

`index.html` and `swagger-initializer.js` are this project's own: they load only same-origin files, disable the public validator service, keep credentials in page memory only, and refuse to send a request anywhere but this server.
