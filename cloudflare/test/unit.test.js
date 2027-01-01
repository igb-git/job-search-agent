// Self-contained checks: no network, no fixtures.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { canonicalUrl, pendingJobs } from "../src/db.js";
import { download } from "../src/fetcher.js";
import { createFilter } from "../src/filters.js";
import { extractLinks, htmlToText } from "../src/html.js";
import { LLMError, parseJsonObject, parseResult } from "../src/matcher.js";
import { extractPageText } from "../src/pagetext.js";
import { planRun } from "../src/schedule.js";

test("the daily run starts once, an hour before the alert, in winter and summer", () => {
  const alert = { hour: 8, timeZone: "America/New_York" };
  assert.equal(planRun(new Date("2027-01-10T11:00:00Z"), alert), null);
  assert.deepEqual(planRun(new Date("2027-01-10T12:00:20Z"), alert), { day: "2027-01-10", alertAt: "2027-01-10T13:00:00.000Z" });
  assert.deepEqual(planRun(new Date("2027-07-10T11:00:00Z"), alert), { day: "2027-07-10", alertAt: "2027-07-10T12:00:00.000Z" });
  assert.equal(planRun(new Date("2027-07-10T12:00:00Z"), alert), null);
  // Every day of a year, including clock changes, has exactly one run.
  for (let day = 0; day < 365; day++) {
    const runs = [11, 12].map((h) => planRun(new Date(Date.UTC(2027, 0, 1 + day, h)), alert)).filter(Boolean);
    assert.equal(runs.length, 1);
  }
});

test("only HTTP 429 counts as too many requests", async (t) => {
  for (const [status, rateLimited] of [[429, true], [503, false], [404, false]]) {
    t.mock.method(globalThis, "fetch", async () => new Response("", { status }));
    await assert.rejects(download({ url: "https://e.com/" }, { attempts: 1 }), { rateLimited });
  }
});

test("priority titles are picked first and resting sources are skipped", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`CREATE TABLE jobs (id INTEGER, source_name TEXT, status TEXT, attempts INTEGER, description TEXT, title TEXT);
    INSERT INTO jobs VALUES (1,'A','new',0,NULL,NULL),(2,'A','error',1,'text','Office Manager'),
      (3,'B','new',0,NULL,'Store ACCOUNTING Manager'),(4,'B','error',3,NULL,'Accounting'),(5,'A','new',0,NULL,'Payroll Manager'),
      (6,'B','new',0,NULL,'Payroll and Accounting Manager')`);
  const db = { prepare: (sql) => ({ bind: (...args) => ({ all: async () => ({ results: sqlite.prepare(sql).all(...args) }) }) }) };
  const ids = async (...args) => (await pendingJobs(db, ...args)).map((job) => job.id);
  const priority = ["account", "payroll"];
  assert.deepEqual(await ids(0, 10), [1, 2, 3, 5, 6]);
  assert.deepEqual(await ids(0, 10, { priority }), [3, 6, 5, 1, 2]);
  // A posting already stored needs no request, so its source may be resting.
  assert.deepEqual(await ids(0, 10, { priority, resting: ["A"] }), [3, 6, 2]);
  // Batch after batch, every job is picked exactly once.
  const picked = [];
  for (let after = 0, batch; (batch = await pendingJobs(db, after, 1, { priority })).length; after = batch[0].position)
    picked.push(batch[0].id);
  assert.deepEqual(picked, [3, 6, 5, 1, 2]);
});

test("job URLs are normalised", () => {
  assert.equal(canonicalUrl("HTTPS://E.com/Jobs/1/?utm_source=x&b=2&a=1#top"), "https://e.com/Jobs/1?a=1&b=2");
});

test("a job is blocked only if every place is blocked", () => {
  const filter = createFilter(["usa", "Israel"], ["C++"]);
  assert.equal(filter.checkLocation("Austin, TX; Haifa").blocked, true);
  assert.equal(filter.checkLocation("Dublin; Austin, TX").blocked, false);
  assert.equal(filter.checkLocation("Chennai, TN").blocked, false);
  assert.equal(filter.checkLocation(null).blocked, false);
  assert.equal(filter.checkPosting("Title: x\n\nKnows C++ well").reason, "blocked keyword: C++");
});

test("links are absolute, without fragments, and keep the first label", () => {
  const html = '<base href="/x/"><a href="1#a"></a><a href="1">One <b>job</b></a><a href="mailto:a@b">m</a><a href="//h.com/2">Two</a>';
  assert.deepEqual(extractLinks(html, "https://e.com/y"), [
    { url: "https://e.com/x/1", text: "One job" }, { url: "https://h.com/2", text: "Two" }]);
});

test("HTML becomes clean text", () => {
  assert.equal(htmlToText("<p>A &amp; B</p><script>x</script>\n<ul><li>C</li><li>C</li></ul>"), "A & B\nC");
  assert.equal(htmlToText("&lt;p&gt;Hi&lt;/p&gt;"), "Hi");
});

test("a posting page falls back to its visible text", () => {
  const body = "Plan things. ".repeat(30);
  const page = extractPageText(`<title>T</title><body><nav>Menu</nav><div class="cookie-bar">Accept</div><main>${body}</main></body>`);
  assert.deepEqual(page, { title: "T", text: body.trim() });
});

test("the model's answer is checked", () => {
  assert.deepEqual(parseJsonObject('Sure:\n```json\n{"score": 7}\n```'), { score: 7 });
  assert.equal(parseJsonObject("no"), null);
  assert.equal(parseResult({ score: "7.5", reason: "ok", country: "unknown" }).score, 7.5);
  assert.equal(parseResult({ score: 0, reason: "ok", country: "unknown" }).country, null);
  for (const score of [null, "", 11, -1, "high", undefined])
    assert.throws(() => parseResult({ score, reason: "ok" }), LLMError);
  assert.throws(() => parseResult({ score: 5, reason: " " }), LLMError);
});
