# Weight Lab asset source audit

This audit is limited to the local official Fan Kit files already tracked here. It does not fetch or infer images. Re-run it with:

```sh
node ops/weights/assets/fankit/audit.mjs
node --test ops/weights/assets/fankit/audit.test.mjs
```

The 13 files have exact item and level names, Fan Kit asset IDs, and SHA-256 hashes in [`manifest.json`](manifest.json). The audit checks the bytes, hashes, WebP dimensions, and the app's exact item/level mapping without contacting an external host. The combined images occupy 230,424 bytes (225.0 KiB).

## Current exact-art coverage

Each cell is `exact mapped level rows / catalog level rows available at that Town Hall`. The catalog is the current `recommendationItems` set from `ops/weights/weight-data.mjs`; it contains defenses, traps, and walls, but has no troop category. Counts include every tracked level unlocked by the Town Hall, not the number of distinct item names.

| Town Hall | Defense | Trap | Wall | Troop |
| --- | ---: | ---: | ---: | ---: |
| TH1 | 0 / 2 | 0 / 6 | 0 / 0 | 0 / 4 |
| TH2 | 0 / 6 | 0 / 6 | 0 / 2 | 0 / 10 |
| TH3 | 0 / 9 | 0 / 7 | 0 / 3 | 0 / 20 |
| TH4 | 0 / 14 | 0 / 7 | 0 / 4 | 0 / 30 |
| TH5 | 0 / 21 | 0 / 9 | 0 / 5 | 0 / 41 |
| TH6 | 0 / 28 | 0 / 10 | 0 / 6 | 0 / 76 |
| TH7 | 0 / 37 | 0 / 13 | 0 / 7 | 0 / 120 |
| TH8 | 0 / 51 | 0 / 17 | 0 / 8 | 0 / 171 |
| TH9 | 0 / 62 | 0 / 22 | 0 / 10 | 0 / 225 |
| TH10 | 0 / 77 | 0 / 27 | 0 / 11 | 0 / 287 |
| TH11 | 0 / 94 | 0 / 33 | 0 / 12 | 0 / 387 |
| TH12 | 0 / 107 | 0 / 36 | 0 / 13 | 0 / 482 |
| TH13 | 2 / 124 | 0 / 43 | 0 / 14 | 0 / 559 |
| TH14 | 3 / 138 | 0 / 47 | 0 / 15 | 0 / 628 |
| TH15 | 4 / 155 | 0 / 52 | 0 / 16 | 0 / 708 |
| TH16 | 5 / 170 | 0 / 57 | 0 / 17 | 0 / 791 |
| TH17 | 6 / 187 | 0 / 65 | 0 / 18 | 0 / 864 |
| TH18 | 8 / 204 | 0 / 72 | 0 / 19 | 0 / 947 |
| TH19 | 13 / 215 | 0 / 75 | 0 / 20 | 0 / 1019 |

The exact files cover only Firecracker Tower 1–2, Scattershot 1–7, Spiky Tower 1–2, and X-Bow 13–14. No shared art is assumed across levels or item types. Any repeated appearance of the same item/level in the UI may reuse that one exact file. Troop denominators come from the local 100-item, 1,019-level Home Village troop portion of the pinned compact research catalog; that catalog describes unlock levels, not art.

## Source and terms

The recorded source is Supercell's official [Clash of Clans Fan Kit game-assets page](https://fankit.supercell.com/d/vkEdmkUCngKw/game-assets?asset-type97=Defences). The current [Supercell Fan Content Policy](https://supercell.com/en/fan-content-policy/) explicitly includes related Fan Kits, permits compliant non-commercial guide apps that display, identify, and discuss Supercell products, and says Supercell Assets must not be modified. The policy does not publish an open license for repackaging raw image files. These files are only justified as unchanged visual elements of the Weight Lab fan guide; this report does not claim a general-purpose redistribution license.

The official page was inspected from the authorized desktop through its public Buildings catalog and visible search UI. A search for `Cannon` showed the exact Home Village level entries below, with official asset IDs and listed PNG dimensions. Selecting **Download original** navigated to the Fan Kit download endpoint, where Chrome blocked the request with `ERR_BLOCKED_BY_CLIENT`. No new bytes were saved, so none of these listings are mapped or included in the checksums. The same direct download path was stopped there. This is evidence of catalog availability only; it does not verify downloaded content or establish identity for unlisted art. The audit does not use game-client extraction, third-party image archives, or external hotlinks. Existing mapped files remain byte-for-byte unchanged. The UI can use square `object-fit: contain` slots while retaining each source's natural aspect ratio.

| Exact Fan Kit name | Level | Asset ID | Listed native PNG size |
| --- | ---: | ---: | ---: |
| `Building_HV_Cannon_level_2` | 2 | 64997 | 500×500 |
| `Building_HV_Cannon_level_5` | 5 | 65000 | 500×500 |
| `Building_HV_Cannon_level_6_2` | 6 | 65002 | 4096×4096 |
| `Building_HV_Cannon_level_7` | 7 | 65004 | 500×500 |
| `Building_HV_Cannon_level_8` | 8 | 65005 | 500×500 |
| `Building_HV_Cannon_level_9` | 9 | 65006 | 500×500 |
| `Building_HV_Cannon_level_11` | 11 | 65008 | 500×500 |
| `Building_HV_Cannon_level_13` | 13 | 65010 | 500×500 |
| `Building_HV_Cannon_level_14` | 14 | 65011 | 500×500 |
| `Building_HV_Cannon_level_16` | 16 | 65013 | 206×180 |
| `Building_HV_Cannon_level_17` | 17 | 65014 | 100×82 |
| `Building_HV_Cannon_level_20` | 20 | 65017 | 100×82 |
| `Building_HV_Cannon_level_21` | 21 | 65018 | 200×200 |

Source page for these listings: https://fankit.supercell.com/d/vkEdmkUCngKw/game-assets?asset-type97=Buildings&q=Cannon. The listed dimensions vary; these rows are not checksum-backed local assets.

## Verified gaps

- Among the 215 defense level rows available at TH19, 202 have no exact mapped art.
- All 75 modeled trap rows and all 20 modeled wall rows at TH19 have no exact mapped art.
- The recommendation item list does not model troops, but the pinned research catalog gives 100 troop IDs and 1,019 troop level rows through TH19. None has mapped art in the current exact-level map.
- Exact official listings are available beyond the 13 local files, but no new source bytes could be retrieved through the permitted browser download action in this run. The Fan Content Policy does not publish a general open license for raw image repackaging. Missing art remains missing instead of being synthesized, upscaled, hotlinked, or borrowed from an unlicensed set.
