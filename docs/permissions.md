# Command Access and Permissions

## Defaults
- By default, commands are usable by everyone.
- Administrator users can always use commands regardless of role whitelist.
- `/fwa compliance` defaults to FWA leader-role + Administrator when no explicit whitelist is set.
- `/fwa police` defaults to FWA leader-role + Administrator when no explicit whitelist is set.
- `fwa:mail:send` defaults to FWA leader-role + Administrator when no explicit whitelist is set; this independent target gates the `/fwa match` Send Mail flow and its mail-status debug details. Granting `fwa:match` alone does not grant mail-send or debug access.
- `/fwa weight-link`, `/fwa weight-health`, and `/fwa weight-alert` default to FWA leader-role + Administrator when no explicit whitelist is set.
- `/sync retrospective` defaults to FWA leader-role + Administrator when no explicit whitelist is set.
- `/repwork` defaults to FWA leader-role + Administrator when no explicit whitelist is set.
- `/defer` defaults to FWA leader-role + Administrator when no explicit whitelist is set.
- `/unlinked` defaults to FWA leader-role + Administrator when no explicit whitelist is set.
- `/autorole refresh` defaults to FWA leader-role + Administrator when no explicit whitelist is set.
- `/link create` self-links are public; selecting another Discord user uses the same FWA leader-role + Administrator override policy when no explicit whitelist is set.
- `/weight-lab-link` is a member command with a private reply. It remains unavailable unless the separate RD-only Weight Lab reward gate and trusted adapter secrets are configured; `/permission` grants cannot turn the gate on.
- `/cwl members` and `/cwl rotations show` are public by default; `/cwl rotations create`, `/cwl rotations import`, and `/cwl rotations export` default to Administrator.
- `/layout` is the read-only layout browser, public by default; a `layout` role limit applies to it. `/layout-admin` (target `layout-admin`) makes the changes and defaults to Administrator. Canonical post buttons remain public under their existing scope rules.
- `/roster ping` has the independent `roster:ping` target. With no ping-specific policy, it inherits the existing `roster:manage` policy; additive grants preserve inherited manager access, while an existing legacy ping whitelist remains an explicit override. Administrators retain access, and the roster report button plus final confirmation use the same rechecked policy.

## Native Administrator Checks
- `/dusk setup` requires a freshly verified Administrator in the invoking guild. Its controls recheck Administrator permission and the identity of the administrator who opened the panel; `/permission` grants cannot authorize setup.

## Default Administrator-Only Targets
- `/clan configure`, `/clan cwl-tags`, `/clan remove`
- `/dusk-admin audit`, `/dusk-admin adjust`, `/dusk-admin reverse`, `/dusk-admin resolve` (the Dusk command also performs its own native Administrator and current-member checks; `/permission` role grants cannot authorize wallet mutations)
- `/reminders`, `/reminders create`, `/reminders list`, `/reminders edit`
- `/permission add`, `/permission remove`
- `/sheet link`, `/sheet unlink`, `/sheet show`, `/sheet refresh`
- `/kick-list build`, `/kick-list add`, `/kick-list remove`, `/kick-list show`, `/kick-list clear`
- `/sync time post`
- `/bot-logs`
- `!th10`-`!th19` layout links (`prefix:layout`) and `!<clan>` clan links (`prefix:clan`): administrator-only until a role is granted
- `/notify war`
- `/autorole`, `/autorole config`, `/autorole rules`, `/autorole exclusions`, `/autorole refresh user`, `/autorole refresh role`
- `/cwl rotations create`
- `/cwl rotations import`
- `/cwl rotations export`
- `/roster ping` (inherits `roster:manage` unless an explicit `roster:ping` policy is configured)

## Typed `!` command families
`/permission list|add|remove` (with autocomplete) manage five stable family targets for typed `!` commands, shown as `!layout commands` and so on, not one target per alias: `prefix:layout`, `prefix:clan`, `prefix:welcome`, `prefix:help`, `prefix:ticket`. They use the same additions, exclusions, legacy whitelist and Administrator-bypass rules as slash commands, evaluated for the message author at runtime.
- `prefix:layout` and `prefix:clan` default to Administrator only. `prefix:help`, `prefix:welcome` and `prefix:ticket` default to everyone.
- Ticket rules are never bypassed by a grant. `!welcome<CLAN>` also requires an open native ticket and that ticket's staff (or an Administrator); configured ticket shortcuts keep their own roles, ticket types and the delayed-close staff requirement. A `/permission add` grant never widens past those ticket rules: for `prefix:welcome` the member must still be ticket staff or an Administrator, and for `prefix:ticket` the shortcut's own roles, types and delayed-close staff rule still apply.
- `@everyone` is the public-default switch for these families. `/permission remove` of `@everyone` turns the public default off (the family becomes Administrator-only plus explicit grants); `/permission add` of `@everyone` turns it back on without clearing named-role exclusions (and grants `prefix:layout` / `prefix:clan` to everyone). After the default is off, `/permission add role:@FWA Rep` is an explicit grant that really authorizes members holding that role, even though every member also holds `@everyone`. Removing the last granted role leaves Administrator-only access.
- An excluded **named** role always wins: a member holding it is denied even if another role they hold (`@everyone` or a granted role) is allowed. `/permission list`, `add` and `remove` summarize exactly this runtime result (`Allowed: Administrator, @FWA Rep`, or `Allowed: Everyone` with `Excluded:` roles). Repeating any operation is a no-op. Slash commands keep their existing per-role evaluation, and Administrator and bot-owner bypass are unchanged. Existing saved additions, exclusions and legacy whitelists are interpreted the same way, with no migration.
- `!` commands apply the policy (and answer at all) only in the server configured by `GUILD_ID`; elsewhere configured ticket shortcuts keep working without the central policy.
- Denied attempts are silent in chat and appear in `/bot-logs type:prefix-commands` when configured.

## Role Whitelisting
- Policies are per server: each server reads and writes only its own. In a server other than `GUILD_ID` where `/permission` is available (an opted-in test server only; the public rollout never enables it), only targets for the commands registered there (`/help`, `/announce`, `/dusk`, `/base-contest`, `/permission`) can be listed, added or removed; other targets, including `!` families, answer "Unknown command target".
- Use `/permission add` to add roles to a command target without replacing its built-in default or existing added roles. Repeating the same add is a no-op.
- Use `/permission remove` as the inverse: it removes only the selected role, records an explicit role/default exclusion when needed, and never revokes Discord Administrator bypass.
- Use `/permission list` to inspect effective defaults, added roles, exclusions, legacy restrictive policies, and the Administrator bypass.

Examples:
- Add `@RoleX` access to `/sync`:
  - `/permission add command:sync role:@RoleX`
- Add `@RoleX` access to `/say` without restricting its public default:
  - `/permission add command:say role:@RoleX`
- Add `@RoleX` access to `/bot-logs` while preserving its Administrator default:
  - `/permission add command:bot-logs role:@RoleX`
- Fine-grained `/sync ...` targets:
  - `sync:time:post`
  - `sync:post:status`
  - `sync:retrospective`
  - Example: `/permission add command:sync:time:post role:@RoleX`
  - Example: `/permission add command:sync:post:status role:@RoleX`
  - Example: `/permission add command:sync:retrospective role:@RoleX`
- Add `@RoleX` access to `/fwa`:
  - `/permission add command:fwa role:@RoleX`
- Add `@RoleX` access to `/fwa compliance`:
  - `/permission add command:fwa:compliance role:@RoleX`
- Add role `@RoleX` access to `/fwa police`:
  - `/permission add command:fwa:police role:@RoleX`
  - Covers `/fwa police configure|show|show-default|show-all|set|set-default|reset|reset-default|send`.
- Add role `@RoleX` access to `/fwa weight-health`:
  - `/permission add command:fwa:weight-health role:@RoleX`
- Add role `@RoleX` access to `/repwork`:
  - `/permission add command:repwork role:@RoleX`
- Add role `@RoleX` access to `/defer`:
  - `/permission add command:defer role:@RoleX`
- Add role `@RoleX` access to `/unlinked`:
  - `/permission add command:unlinked role:@RoleX`
- Add role `@RoleX` access to `/remaining cwl`:
  - `/permission add command:remaining:cwl role:@RoleX`
- Add role `@RoleX` access to `/cwl rotations create`:
  - `/permission add command:cwl:rotations:create role:@RoleX`
- Add role `@RoleX` access to `/recruitment`:
  - `/permission add command:recruitment role:@RoleX`
- Add role `@RoleX` access to `/notify`:
  - `/permission add command:notify role:@RoleX`
- Add `@RosterPing` access to roster pings:
  - `/permission add command:roster:ping role:@RosterPing`
- Inspect the effective ping policy:
  - `/permission list command:roster:ping`

## Notes
- `/fwa match-type` is Administrator-only by default.
- The `/fwa match` single-clan `Send Mail` button and its `Confirm WIN`/`Confirm LOSE` outcome controls use the same FWA leader-role + Administrator permission policy as the mail-send flow.
- Autorole role application requires Discord **Manage Roles** plus bot role hierarchy above every managed role.
- Autorole nickname application requires Discord **Manage Nicknames** plus bot role hierarchy above the target member's highest role.
