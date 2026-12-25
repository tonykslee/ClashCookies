import { recommendationItems } from './weight-data.mjs';

// Only exact selected key/level matches are present. Unmapped levels use initials.
const verifiedAssets = [
  ['firecrackerTower', 1, 'firecrackerTower-1.webp', 168083, 'bfd52f59081e4d39c13a9951822f8c4977272957eb3ed8969f8558b7a5150af7'],
  ['firecrackerTower', 2, 'firecrackerTower-2.webp', 168084, '785bd8d1857ff18f4442555d5e65fe410865f81cce00ba32b14c03c933240564'],
  ['scattershot', 1, 'scattershot-1.webp', 65154, '2a981a557c7adc0b59254756cb2a2e22b7a4ebc4dd7f1b27e7b7a6d19dcd1aea'],
  ['scattershot', 2, 'scattershot-2.webp', 65155, 'ba40ce5b65b0666c5fca7f6f4d9331cc0fe3d5b44520eb4fec458db972d7a8e0'],
  ['scattershot', 3, 'scattershot-3.webp', 65156, '23a50fcc62fc5dfc348928a063fc43dd98a167c536ed0bc9eacd8f9955779a8e'],
  ['scattershot', 4, 'scattershot-4.webp', 65157, 'cb74a2477359941f6ff07a5e80c46b4c7804fe6334938eb79a07577a89e0c0cd'],
  ['scattershot', 5, 'scattershot-5.webp', 68289, '3797aaf754ee03dcfab5d3722d373e3287967695a5ef4f80dfb03d63ccb326f4'],
  ['scattershot', 6, 'scattershot-6.webp', 88432, 'd6422e590db287f30262819c87dd42ad5f938d5d13e724711b19a336af2d11d7'],
  ['scattershot', 7, 'scattershot-7.webp', 150903, '3ae5404a892a71d5881832b2a492f9bed198d219dd26c37ffd4cb24b96e9e552'],
  ['spikyTower', 1, 'spikyTower-1.webp', 168086, '94f53cf19269d7750c185798f796bec284b826bbb0f46d486966a72bd2948e62'],
  ['spikyTower', 2, 'spikyTower-2.webp', 168087, '62e4109739343be73b2a98090df661e3323357e9208a5478139692a938cabd83'],
  ['xBow', 13, 'xBow-13.webp', 150904, '5e4e57916002a3a62e51f5cd3fe4f3c27875108334c1b3567a5c1ba6e975b967'],
  ['xBow', 14, 'xBow-14.webp', 168208, '6072dd6ce4280041a27aab43e8a49a4a9e1a6ba533f44f89c701dbcdd24efc0f'],
];

const mapped = new Map(verifiedAssets.map(([key, level, filename, officialAssetId, sha256]) => [
  `${key}:${level}`,
  Object.freeze({ filename, path: `/assets/fankit/${filename}`, officialAssetId, sha256 }),
]));

export const officialLevelArt = Object.freeze(Object.fromEntries(
  Object.values(recommendationItems).map((item) => [item.key, Object.freeze(Object.fromEntries(
    Object.keys(item.staticWeight).map((level) => [level, mapped.get(`${item.key}:${level}`) ?? null]),
  ))]),
));

export function artworkFor(key, level) {
  return officialLevelArt[key]?.[level] ?? null;
}

export const artworkCoverage = Object.freeze({
  mappedLevels: verifiedAssets.length,
  missingLevels: Object.values(officialLevelArt).reduce((total, levels) => total + Object.values(levels).filter((asset) => asset === null).length, 0),
  fallback: 'local initials tile',
  source: 'https://fankit.supercell.com/d/vkEdmkUCngKw/game-assets?asset-type97=Defences',
  policy: 'https://supercell.com/en/fan-content-policy/',
});
