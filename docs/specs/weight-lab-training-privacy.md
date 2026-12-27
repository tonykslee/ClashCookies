# Using saved Weight Lab history to improve the estimate

Owner decision (2026-12-27): use members' saved history to improve the estimate, with privacy wording and no separate opt-in unless one is required. This records the check of that condition and the draft wording. It is not legal advice. Nothing here is published.

## Is an opt-in required?

No requirement for one was found, checked 2026-12-27.

| Source | Clear requirement | Cautious reading |
| --- | --- | --- |
| [Discord Developer Terms](https://support-dev.discord.com/hc/en-us/articles/8562894815383-Discord-Developer-Terms-of-Service) (effective 2024-07-08), section 5 | A linked privacy policy saying what is collected, how it is used and how to ask for deletion; use API data only as it says; delete on request; encrypt at rest | Section 6 asks for a new App Review if a reviewed app materially changes how it uses API data |
| [Discord Developer Policy](https://support-dev.discord.com/hc/en-us/articles/8563934450327-Discord-Developer-Policy) | No training on message content without Discord's permission (Weight Lab reads none); no API data beyond the stated functionality | The refit uses no Discord data: pairs carry no Discord ID, and the village export is pasted by the member |
| [Supercell Fan Content Policy](https://supercell.com/en/fan-content-policy/) (updated 2023-09-27) | Fan content is non-commercial | It says nothing about how a fan tool handles player data |
| GDPR ([Art. 21](https://gdpr-info.eu/art-21-gdpr/), [EDPB Opinion 28/2024](https://edpb.europa.eu/system/files/2024-12/edpb_opinion_202428_ai-models_en.pdf)) | A lawful basis, which need not be consent; tell people the purpose before collecting; under legitimate interests, honor objections and point out that right clearly and separately | Treat stripped pairs as still personal data while the history they come from exists; write down the balancing test (below) |

To have checked by someone qualified:

- Members under 18. Discord allows 13 and over, and young people's interests weigh more in the balancing test. Rules for children in some places may ask for more.
- Laws outside the EU and UK. California's CCPA applies to businesses over certain thresholds; we have not confirmed that Dusk is below them.
- How long history is kept. It is currently kept until deletion is requested.

## Legitimate interests, in short

- Interest: a more accurate war-weight check for members who use it.
- Necessity: the line can only be fitted on real villages with their measured weights.
- Balance: game data only, no name, tag or Discord ID in the pairs, no decision about a person beyond a "verified" label they alone see in their own views, nothing sold or shared, and members can object or delete.

## Draft privacy wording (needs owner approval)

> **Weight Lab history.** If you sign in to Weight Lab and save a weight, we keep your Discord user ID, the player tag, the export time, your war weight and goal, your Town Hall and the levels, counts and timers of what is in your village. We use this to show your history and to check whether your weight looks right.
>
> We also use saved entries to improve that check. Your Discord ID and player tag are removed before the calculation, and only overall numbers come out of it. We rely on our legitimate interest in giving members a more accurate check. We do not sell or share the entries.
>
> **You can object.** Ask us to stop using your entries to improve the check and we will, and you keep your history.
>
> **Deleting.** Ask us to delete your history and we remove it. It is not used in any later calculation. Overall numbers already calculated are not redone, and do not contain your entries. Backups expire on their normal schedule.
>
> To object or delete, contact us at [contact to be chosen by the owner].

Before publishing: fill in the contact and the backup period, and have the wording match the rest of the privacy policy.
