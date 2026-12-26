/** Describe the level change and copies of one active build. The countdown is rendered separately. */
export function activeBuildLevels(build) {
  const copies = build.count > 1 ? `${build.count} copies` : '';
  if (build.currentLevel === null) return copies;
  const change = build.currentLevel === 0 ? 'New build' : `Level ${build.currentLevel} to ${build.pendingLevel}`;
  return copies ? `${change}, ${copies}` : change;
}
