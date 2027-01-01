// Searches one source for every keyword and stores the jobs not seen before.
import { WorkflowEntrypoint } from "cloudflare:workers";
import { addJobs, canonicalUrl, knownUrls } from "../db.js";
import { AdapterError, download, FetchError, politePause } from "../fetcher.js";
import { jobText } from "../pagetext.js";
import { quote, slug, wordRegex } from "../util.js";
import { config, filter, getAdapter, REQUEST_BUDGET, STEP } from "./common.js";

/** Download one page of results and store its new jobs. */
export async function searchPage(env, source, keyword, page, pause) {
  const adapter = getAdapter(source);
  if (pause) await politePause(config.limits.delaySeconds);
  let result;
  try {
    const response = await download(adapter.request(keyword, page), { timeoutSeconds: config.limits.requestTimeoutSeconds });
    result = adapter.parse(response.text, response.finalUrl);
  } catch (error) {
    if (error instanceof FetchError || error instanceof AdapterError)
      return { error: error.message, unreachable: Boolean(error.unreachable) };
    throw error;
  }

  const jobs = new Map();
  for (const job of result.jobs) {
    const url = canonicalUrl(job.url || source.jobUrl.replace("{id}", () => quote(job.id, "/")));
    if (!jobs.has(url)) jobs.set(url, job);
  }
  const known = await knownUrls(env.DB, [...jobs.keys()]);
  const rows = [];
  for (const [url, job] of jobs) {
    if (known.has(url)) continue;
    const verdict = filter.checkLocation(job.linkText ?? job.location);
    rows.push({
      url,
      source: source.name,
      // "" means no keyword seen yet: checked against the description before scoring.
      keyword: adapter.allKeywords ? config.keywords.find((k) => wordRegex([k]).test(job.title)) || "" : keyword,
      title: job.title,
      location: job.location,
      rejectReason: verdict.reason,
      description: job.describe && !verdict.blocked
        ? jobText({ ...job, description: job.describe() }, source.name) : null,
      apiId: adapter.detail ? job.id : null,
    });
  }
  const added = await addJobs(env.DB, rows);
  return {
    urls: [...jobs.keys()], count: result.count, total: result.total,
    added, prefiltered: rows.filter((row) => row.rejectReason).length,
  };
}

function problemWith(source, stats) {
  if (stats.withJobs) return null;
  if (stats.failed === stats.searched) return `${source.name}: could not be searched for any keyword (${stats.lastError}).`;
  if (source.pattern && stats.noLinks === stats.searched - stats.failed)
    return `${source.name}: the pages contain no links at all, probably JavaScript-rendered. Park this source.`;
  return `${source.name}: no jobs found for any keyword. The site may have changed, or there are simply no openings.`;
}

export class SourceWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    const { runId, name, part = 0, first = 0 } = event.payload;
    const source = config.sources.find((s) => s.name === name);
    const stats = event.payload.stats || {
      searched: 0, failed: 0, incomplete: 0, noLinks: 0, withJobs: 0, found: 0, added: 0, prefiltered: 0, lastError: null,
    };
    const adapter = getAdapter(source);
    const keywords = adapter.allKeywords ? ["all"] : config.keywords;
    let requests = 0;

    for (let k = first; k < keywords.length; k++) {
      if (requests && requests + adapter.maxPages > REQUEST_BUDGET) {
        await step.do("continue in a new workflow", () =>
          this.env.SOURCE.createBatch([{
            id: `${runId}-${slug(name)}-${part + 1}`,
            params: { runId, name, part: part + 1, first: k, stats },
          }]).then(() => null));
        return stats;
      }

      stats.searched++;
      const seen = new Set();
      let total = null;
      let failure = null;
      for (let page = 0; page < adapter.maxPages; page++) {
        let result;
        try {
          result = await step.do(`${keywords[k]}, page ${page + 1}`, STEP, () =>
            searchPage(this.env, source, keywords[k], page, requests > 0 || part > 0));
        } catch (error) {
          result = { error: String(error.message || error) };
        }
        requests++;
        if (result.error) {
          failure = result;
          break;
        }
        const before = seen.size;
        result.urls.forEach((url) => seen.add(url));
        stats.added += result.added;
        stats.prefiltered += result.prefiltered;
        if (source.pattern && !result.count) stats.noLinks++;
        if (page === 0) total = result.total; // Workday reports 0 on later pages
        if (seen.size === before || (adapter.shortPageStops && result.count < adapter.pageSize) ||
          (total !== null && seen.size >= total)) break;
      }
      stats.found += seen.size;
      if (seen.size) stats.withJobs++;
      if (failure) {
        stats.lastError = failure.error;
        if (seen.size) stats.incomplete++; // later pages are missing
        else stats.failed++;
        console.warn(`[${name} | ${keywords[k]}] ${failure.error}`);
        if (failure.unreachable) { // do not wait for the same timeouts again
          stats.failed += keywords.length - k - 1;
          stats.searched += keywords.length - k - 1;
          break;
        }
      }
    }

    await step.do("report", STEP, async () => {
      const run = await this.env.RUN.get(runId);
      await run.sendEvent({ type: `source-${slug(name)}`, payload: { ...stats, problem: problemWith(source, stats) } });
    });
    return stats;
  }
}
