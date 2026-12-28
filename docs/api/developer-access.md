# Developer applications

One application record replaces a new environment variable per integration. A developer registers in Discord with `/developer`, the platform owner reviews, a server's Administrator allows its data, and Dusk rechecks all of it on every request. Today only the [FWA war archive](fwa-war-archive.md) accepts applications. Existing keys are unchanged.

## Turning it on

Off by default. Set `DUSK_API_APPLICATIONS_ENABLED=true` (with `DUSK_API_ENABLED`) on the active runtime through the normal activation. Only `DUSK_PLATFORM_OWNER_ID` can review.

The public ingress keeps the archive closed unless `DUSK_API_ARCHIVE_INGRESS=on` is set for the Caddy container. When on, it forwards only application credentials, so `DUSK_API_FWA_ARCHIVE_READ_KEY` cannot be used from the internet. Turn it on only after the application has been tested over the private network.

## Register and use

1. `/developer` → **Register an application**: name, contact, purpose, type, scopes and Discord server IDs.
2. The platform owner reviews. They can approve fewer scopes, ask a question or reject with a reason.
3. For server data, that server's owner or an Administrator runs `/developer` there → **Applications using this server** → **Allow**.
4. Send `Authorization: Bearer <credential>`.

| Type | Credential |
| --- | --- |
| Backend service | A service key `dusk_sk_<id>_<secret>`, shown once, valid 180 days. Up to two active; a replaced key stops after 24 hours, or immediately if you choose. Keep it on your server, never in a sheet, browser or repository. |
| Google Apps Script | Google's identity token from `ScriptApp.getIdentityToken()`. No Dusk secret is stored in the script. |

### Apps Script identity

The manifest needs the `openid` scope. Run this once in the script editor and enter both values under **Set Google identity**:

```js
function printDuskIdentity() {
  const payload = ScriptApp.getIdentityToken().split('.')[1];
  const claims = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(payload)).getDataAsString());
  console.log('Client ID: ' + claims.aud);
  console.log('Account ID: ' + claims.sub);
}
```

Then send `headers: { Authorization: 'Bearer ' + ScriptApp.getIdentityToken() }` to Dusk only. The token is addressed to the script, so anything else that receives it could replay it until it expires.

Editing the script is the real permission: anyone who can edit it can use its access, and installed triggers run as the person who installed them. Keep the script that calls Dusk separate from a shared spreadsheet and share its project with nobody. Changing the identity of an approved application suspends it until the owner has looked.

## Limits and records

- 60 requests a minute and 5,000 a day per application, beside the server's existing connection, concurrency and deadline bounds. A `429` carries `Retry-After`.
- Three applications per developer and three new requests a day.
- Usage is stored as hourly totals (30 days), then daily totals (13 months): application, operation, scope, server, status and latency. Keys, tokens, URLs, query values, tags, addresses and response bodies are never recorded.
- Every approval, consent, credential and status change writes an audit event in the same transaction.
- The owner is messaged when an application is refused 20 times or mostly fails within an hour, jumps to over three times its usual day, reaches 80% of its daily limit or wakes after 30 quiet days.
- Contact details of rejected or withdrawn applications are removed after 90 days.

## Cutting access off

The platform owner can suspend or revoke an application, or require a new credential. A server Administrator can stop access to their server. A developer can revoke a credential. Each applies to the next request. To close outside access at once, turn the ingress setting off.
