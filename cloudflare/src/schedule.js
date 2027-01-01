// Cloudflare schedules use UTC. The cron fires at both UTC hours that can be the start
// time (summer and winter), and this picks the right one.

/** The run starts an hour before the alert. Returns {day, alertAt} or null. */
export function planRun(time, { hour, timeZone }) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
    }).formatToParts(time).map((part) => [part.type, part.value]),
  );
  if (Number(parts.hour) !== hour - 1) return null;
  const alertAt = new Date(time);
  alertAt.setUTCHours(alertAt.getUTCHours() + 1, 0, 0, 0);
  return { day: `${parts.year}-${parts.month}-${parts.day}`, alertAt: alertAt.toISOString() };
}
