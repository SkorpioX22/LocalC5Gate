// Live lap stopwatch shared by the OBS overlay and the control panel.
//
// The companion sends the lap time as it was when the snapshot was taken. The
// page adds the time since that snapshot arrived, so the number ticks smoothly
// between messages instead of stepping every update. A finished lap or a
// finished race is frozen: only a lap that is actually being flown ticks.

export function liveLapSeconds(pilot, race, receivedAt, nowMs) {
  if (!pilot) return null;
  const base = pilot.totalS !== null && pilot.totalS !== undefined ? pilot.totalS : pilot.elapsedS;
  if (base === null || base === undefined) return null;
  const running = !!race && race.status === "running" && !pilot.finished;
  return running ? base + (nowMs - receivedAt) / 1000 : base;
}

// Writes text only when it changes, so a per-frame loop does not churn the DOM.
export function setText(node, text) {
  if (node && node.textContent !== text) node.textContent = text;
}
