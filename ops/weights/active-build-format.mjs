/** Format one active build row consistently for initial render and timer updates. */
export function activeBuildDetail(build, timerText) {
  const multiply = '\u00d7';
  const separator = '\u00b7';
  if (build.currentLevel === null) return `${multiply}${build.count} ${separator} ${timerText}`;
  const arrow = '\u2192';
  return `Lv ${build.currentLevel} ${arrow} ${build.pendingLevel} ${separator} ${multiply}${build.count} ${separator} ${timerText}`;
}
