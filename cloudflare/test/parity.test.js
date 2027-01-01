// Replays pages recorded by make_fixtures.py: the results must equal the Python version's.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { adapterFor } from "../src/adapters/index.js";
import { canonicalUrl } from "../src/db.js";
import { createFilter, locationFromText } from "../src/filters.js";
import { extractLinks } from "../src/html.js";
import { buildPrompt } from "../src/matcher.js";
import { extractPageText, jobText } from "../src/pagetext.js";
import { buildMessages } from "../src/telegram.js";

const dir = new URL("./fixtures/", import.meta.url);
const load = (file) => JSON.parse(readFileSync(new URL(file, dir), "utf8"));
const files = existsSync(dir) ? readdirSync(dir).filter((file) => file.startsWith("source-")) : [];
const skip = files.length ? false : "no fixtures: run test/make_fixtures.py first";

const asPython = (job, company) => ({
  id: job.id, title: job.title, location: job.location ?? null,
  text: jobText({ ...job, description: job.describe?.() }, company),
});

test("stored and awkward inputs", { skip }, async (t) => {
  const data = load("offline.json");
  await t.test("job URLs", () => data.canonical.forEach(([url, expected]) => assert.equal(canonicalUrl(url), expected)));
  const filter = createFilter(data.countries, ["security clearance", "C++"]);
  await t.test("locations", () => data.locations.forEach(([place, expected]) => assert.deepEqual(filter.checkLocation(place), expected, place)));
  await t.test("postings", () => data.postings.forEach(([text, location, expected]) => {
    assert.equal(locationFromText(text), location);
    assert.deepEqual(filter.checkPosting(text), expected);
  }));
  await t.test("messages", () => assert.deepEqual(buildMessages(data.messages.jobs).map((m) => m.text), data.messages.expected));
  await t.test("prompt", () => assert.equal(buildPrompt("I am $& {x}", ["Japan", "France"], data.prompt.text), data.prompt.expected));
});

for (const file of files) {
  const data = load(file);
  test(data.name, { skip: data.error && `could not be recorded: ${data.error}` }, (t) => {
    if (!data.adapter) {
      const [page] = data.pages;
      assert.deepEqual(extractLinks(page.text, page.finalUrl), data.links);
      for (const posting of data.postings)
        assert.deepEqual(extractPageText(posting.html), { title: posting.title, text: posting.text });
      return;
    }
    const adapter = adapterFor(data);
    if (adapter.allKeywords) return t.skip("one request covers every keyword: needs a test of its own");
    const jobs = new Map();
    for (const page of data.pages)
      for (const job of adapter.parse(page.text).jobs) if (!jobs.has(job.id)) jobs.set(job.id, job);
    assert.deepEqual([...jobs.values()].map((job) => asPython(job, data.name)), data.jobs);
    for (const detail of data.details)
      assert.equal(jobText({ ...detail, description: adapter.parseDetail(detail.response).description }, data.name), detail.text);
  });
}
