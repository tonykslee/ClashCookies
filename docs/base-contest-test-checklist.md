# Base-building contest: screenshot retention and test-server checklist

Tracking issue: [#2567](https://github.com/tonykslee/ClashCookies/issues/2567). The feature is off unless `BASE_CONTEST_TEST_GUILD_ID` lists the server. Running this checklist needs separate owner authorization; it has not been run. Automated coverage uses disposable PostgreSQL and fake Discord only.

## Screenshot retention

**Assessment.** The only copy of an entry screenshot is the attachment on the bot's forum starter message. PostgreSQL holds its filename, size and SHA-256, not the file, so the database backup cannot restore an image. Deleting the post, the thread or the forum loses it. The bot stores no files in the database or on the host today. Keeping up to 10 MiB per entry there, with no limit on the number of entrants, would grow the database and every backup without a bound. No storage was added.

**Organizer backup plan.**

1. After submissions close and no entry is unresolved, run `/base-contest export`, then `page:2` and so on until the last page.
2. Download every file, including each `manifest-<page>.json`, and keep them together somewhere the organizers control. The reply is private and temporary.
3. Read the warnings. `unavailable` means the post or attachment is already gone; `changed` means the file no longer matches the accepted upload.
4. Delete or archive forum posts only after checking the files. Archiving keeps the image; deleting does not.

Restoring a lost image is manual: the organizer posts the saved file. The bot does not re-upload it. The manifest names members by Discord id, so treat the files as private.

## Test-server checklist

Use a test server, a test bot, synthetic layouts and at least three accounts: an administrator, an entrant and a voter. Record pass or fail and the commit SHA. Do not use production data or channels.

Prepare a forum, a results text channel, an eligible role, and a contest with a deadline a few minutes ahead.

### Gate and permissions

- [ ] With the server unlisted, every subcommand and an old button or menu refuse, including for the administrator.
- [ ] A non-administrator is refused `setup`, `voting`, `results`, `resolve`, `tiebreak`, `publish`, `reconcile`, `export` and `audit`.
- [ ] A role granted `base-contest:audit` can audit and cannot publish.
- [ ] A member without the eligible role cannot `submit` or `edit`; one without the voter role cannot `vote`.
- [ ] Without Attach Files in the forum, `setup` or `submit` names the missing permission.
- [ ] Without Send Messages or Read Message History in the results channel, `publish` names it and posts nothing.

### Submissions, edits and archived threads

- [ ] One submission creates one post; repeating it creates no second post; the cap holds.
- [ ] Edit title and screenshot; the post shows both.
- [ ] Archive a post, then edit it: the thread reopens and updates.
- [ ] Archive a post, then `export`: its file is attached and the thread stays archived.

### Deadline and voting

- [ ] At the deadline, `submit` and `edit` are refused.
- [ ] `vote` shows no own entries and no totals; the limit holds across pages; a vote can be moved.
- [ ] While voting is open, `results` shows participation only and `publish` and `tiebreak` are refused.
- [ ] At the close time the ballot refuses changes, including from a ballot opened earlier.

### Judging

- [ ] Before the deadline `audit` is refused; after it, a finding records the rule, explanation and judge.
- [ ] A clean entry needs `complete errors:0`; a wrong count is refused.
- [ ] A judge is refused `add`, `remove` and `complete` on their own entry; another judge can.
- [ ] With one entry unaudited, or one post out of date, `publish` names it and shows no button.
- [ ] Give entries 0, 1, 2, 3 and 4 errors: the preview shows raw votes, errors and adjusted score; four errors is disqualified.
- [ ] Equal adjusted scores rank the fewer-error entry first.
- [ ] Changing an audit clears the manual tie order.

### Ties and results

- [ ] Arrange two tied leaders: `publish` lists the tie instead of a preview.
- [ ] `tiebreak` with one entry, or with entries from different ties, is refused; the complete tie is accepted.
- [ ] The preview matches the chosen order, shows only the chosen places and nobody is pinged.
- [ ] Click **Publish results** twice quickly and once from a second administrator: exactly one message appears.
- [ ] After publishing, the channel, places, tie order and audits are refused; deleting the message does not cause a repost.
- [ ] No Duskits, roles or other awards are granted.

### Unconfirmed posts

These need a forced failure (stop the test bot while it posts). Run only if the operator can do that safely.

- [ ] Restarted after a post landed: previewing and pressing **Look for the post** records it without a second message.
- [ ] Restarted before it landed: nothing is sent; after two minutes `reconcile action:discard` reports the search and changes nothing; with `confirm:True` it allows a new publish.
- [ ] `reconcile action:adopt` rejects another message and accepts the bot's results link.

### Backup

- [ ] `export` attaches every screenshot with matching manifest entries and no vote data.
- [ ] Delete one test post, then `export` again: that entry is reported `unavailable`.

## Screenshot plan

1. Publish preview with synthetic entries, including the private standings (administrator). Crop member names.
2. The published results message.
3. A tie listing from `publish`.
4. One entry's audit view.
