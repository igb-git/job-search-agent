// D1 storage. Same meaning as src/job_search_agent/db.py: each job URL is stored,
// scored and sent once.
import { now, quotePlus } from "./util.js";

export const MAX_ATTEMPTS = 3;
const TRACKING_PARAMS = new Set(["gclid", "fbclid", "gh_src", "trk", "trackingid", "mc_cid", "mc_eid"]);

const unquotePlus = (s) => {
  const spaced = s.replace(/\+/g, " ");
  try {
    return decodeURIComponent(spaced);
  } catch {
    return spaced;
  }
};
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Must give exactly the same string as Python's canonical_url, because the imported
 *  database is matched by it. new URL() is avoided: it re-encodes paths. */
export function canonicalUrl(url) {
  const [, scheme, host, path, query] = /^([^:/?#]+):\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?/.exec(url.trim());
  const params = (query || "")
    .split("&")
    .filter(Boolean)
    .map((pair) => {
      const at = pair.indexOf("=");
      return at < 0 ? [unquotePlus(pair), ""] : [unquotePlus(pair.slice(0, at)), unquotePlus(pair.slice(at + 1))];
    })
    .filter(([key]) => !key.toLowerCase().startsWith("utm_") && !TRACKING_PARAMS.has(key.toLowerCase()))
    .sort((a, b) => compare(a[0], b[0]) || compare(a[1], b[1]))
    .map(([key, value]) => `${quotePlus(key)}=${quotePlus(value)}`)
    .join("&");
  const base = `${scheme.toLowerCase()}://${host.toLowerCase()}${path.replace(/\/+$/, "") || "/"}`;
  return params ? `${base}?${params}` : base;
}

/** Which of these canonical URLs are already stored. */
export async function knownUrls(db, urls) {
  if (!urls.length) return new Set();
  const { results } = await db
    .prepare("SELECT url FROM jobs WHERE url IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(urls))
    .all();
  return new Set(results.map((row) => row.url));
}

/** Store new jobs; ones already known are left alone. Returns how many were added. */
export async function addJobs(db, jobs) {
  if (!jobs.length) return 0;
  const insert = db.prepare(
    "INSERT OR IGNORE INTO jobs (url, source_name, keyword, title, location, status, " +
      "reject_reason, description, api_id, first_seen, processed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
  );
  const at = now();
  const results = await db.batch(
    jobs.map((job) =>
      insert.bind(
        job.url, job.source, job.keyword, job.title || null, job.location || null,
        job.rejectReason ? "rejected" : "new", job.rejectReason || null, job.description || null,
        job.apiId || null, at, job.rejectReason ? at : null,
      ),
    ),
  );
  return results.reduce((sum, result) => sum + (result.meta.changes || 0), 0);
}

/** Jobs waiting to be processed, as [{id, position}]: new ones, plus failed ones with retries
 *  left. Titles containing a priority text (lower case) come first, in the
 *  order of that list; then the oldest.
 *  after: position of the last job tried, so one that just failed is not picked again in the
 *  same run. resting: sources that must not be asked for more postings in this run. */
export async function pendingJobs(db, after, limit, { resting = [], priority = [] } = {}) {
  const { results } = await db
    .prepare(
      "SELECT id, position FROM (SELECT id, id + 1000000000000 * COALESCE(" +
        "(SELECT min(key) FROM json_each(?) WHERE instr(lower(title), value) > 0), 1000) AS position " +
        "FROM jobs WHERE status IN ('new', 'error') AND (status = 'new' OR attempts < ?) " +
        "AND (description IS NOT NULL OR source_name NOT IN (SELECT value FROM json_each(?)))) " +
        "WHERE position > ? ORDER BY position LIMIT ?",
    )
    .bind(JSON.stringify(priority), MAX_ATTEMPTS, JSON.stringify(resting), after, limit)
    .all();
  return results.map(({ id, position }) => ({ id, position }));
}

export const getJob = (db, id) => db.prepare("SELECT * FROM jobs WHERE id = ?").bind(id).first();

export const saveDescription = (db, id, description, keyword) =>
  db.prepare("UPDATE jobs SET description = ?, keyword = ? WHERE id = ?").bind(description, keyword, id).run();

export const saveScore = (db, id, r) =>
  db
    .prepare(
      "UPDATE jobs SET status = 'scored', title = ?, company = ?, location = ?, country = ?, " +
        "tier = ?, score = ?, reason = ?, last_error = NULL, processed_at = ? WHERE id = ?",
    )
    .bind(r.title, r.company, r.location, r.country, r.tier, r.score, r.reason, now(), id)
    .run();

export const markRejected = (db, id, reason, { title = null, location = null, country = null } = {}) =>
  db
    .prepare(
      "UPDATE jobs SET status = 'rejected', reject_reason = ?, title = COALESCE(?, title), " +
        "location = COALESCE(?, location), country = COALESCE(?, country), processed_at = ? WHERE id = ?",
    )
    .bind(reason, title, location, country, now(), id)
    .run();

export const markError = (db, id, message) =>
  db
    .prepare(
      "UPDATE jobs SET status = 'error', attempts = attempts + 1, last_error = ?, processed_at = ? WHERE id = ?",
    )
    .bind(String(message).slice(0, 500), now(), id)
    .run();

/** Best scored jobs at or above the threshold that were not sent yet. */
export async function unnotifiedMatches(db, threshold, limit) {
  const { results } = await db
    .prepare(
      "SELECT id, url, title, company, location, tier, score, reason FROM jobs " +
        "WHERE status = 'scored' AND notified_at IS NULL AND score >= ? ORDER BY score DESC, id LIMIT ?",
    )
    .bind(threshold, limit)
    .all();
  return results;
}

export const markNotified = (db, ids) =>
  db
    .prepare("UPDATE jobs SET notified_at = ? WHERE id IN (SELECT value FROM json_each(?))")
    .bind(now(), JSON.stringify(ids))
    .run();

export const startRun = (db, id) =>
  db.prepare("INSERT OR IGNORE INTO runs (id, started_at) VALUES (?, ?)").bind(id, now()).run();

export const finishRun = (db, id, summary, problems) =>
  db
    .prepare("UPDATE runs SET finished_at = ?, summary = ?, problems = ? WHERE id = ?")
    .bind(now(), summary, problems.join("\n") || null, id)
    .run();
