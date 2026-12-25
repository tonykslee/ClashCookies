import { recommendationItems } from './weight-data.mjs';

// Explicit level map: no official Fan Kit files or verified redistribution mapping
// were available in the project tree at implementation time. Null means use the
// neutral initials tile; never infer artwork from a neighboring level.
export const officialLevelArt = Object.freeze(Object.fromEntries(
  Object.values(recommendationItems).map((item) => [item.key, Object.freeze(Object.fromEntries(
    Object.keys(item.staticWeight).map((level) => [level, null]),
  ))]),
));

export const artworkCoverage = Object.freeze({
  mappedLevels: 0,
  missingLevels: Object.values(officialLevelArt).reduce((total, levels) => total + Object.keys(levels).length, 0),
  fallback: 'local initials tile',
  reviewRequired: 'official Fan Kit source-file, exact level mapping, and redistribution review',
});
