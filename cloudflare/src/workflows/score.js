// Filters and scores a small batch of stored jobs, then hands over to the next batch.
import { WorkflowEntrypoint } from "cloudflare:workers";
import { getJob, markError, markRejected, pendingJobs, saveDescription, saveScore } from "../db.js";
import { AdapterError, download, FetchError, politePause } from "../fetcher.js";
import { locationFromText } from "../filters.js";
import { LLMError, scoreJob } from "../matcher.js";
import { extractPageText, jobText, MIN_USEFUL_CHARS } from "../pagetext.js";
import { wordRegex } from "../util.js";
import { config, filter, getAdapter, STEP } from "./common.js";

const BATCH_SIZE = 12; // at most 3 requests each: the posting and two tries at scoring
const MAX_BATCHES = 40;
// If the model fails this many jobs in a row it is probably down: stop, so the remaining
// jobs keep their retry attempts.
const MAX_CONSECUTIVE_LLM_FAILURES = 3;

/** Download a job's text if needed and apply the filters.
 *  Returns {outcome: "ready" | "rejected" | "error" | "irrelevant" | "postponed", title}.
 *  A job is postponed when its site says "too many requests": it stays as it was, without
 *  losing a retry, and its source goes in "resting" so the site is left alone for this run. */
export async function prepareJob(env, id, pause, resting = []) {
  const job = await getJob(env.DB, id);
  let title = null;
  let text = job.description;
  let keyword = job.keyword;

  if (!text) {
    if (resting.includes(job.source_name)) return { outcome: "postponed", source: job.source_name };
    const source = config.sources.find((s) => s.name === job.source_name);
    const adapter = source && getAdapter(source);
    try {
      if (job.api_id && !adapter?.detail) throw new AdapterError("its source is no longer in config.js");
      if (pause) await politePause(config.limits.delaySeconds);
      const request = job.api_id ? adapter.detail(job.api_id) : { url: job.url };
      const response = await download(request, { timeoutSeconds: config.limits.requestTimeoutSeconds, attempts: 2 });
      if (job.api_id) {
        const detail = adapter.parseDetail(response.text);
        if (!keyword) keyword = config.keywords.find((k) => wordRegex([k]).test(detail.searchText)) || "";
        text = jobText({ title: job.title, location: job.location, description: detail.description }, source.name);
      } else {
        ({ title, text } = extractPageText(response.text));
        if (text.length < MIN_USEFUL_CHARS)
          throw new AdapterError("page has almost no text, probably JavaScript-rendered");
      }
    } catch (error) {
      if (!(error instanceof FetchError || error instanceof AdapterError)) throw error;
      if (error.rateLimited) return { outcome: "postponed", source: job.source_name };
      await markError(env.DB, id, error.message);
      return { outcome: "error" };
    }
    if (!keyword) {
      await markRejected(env.DB, id, "mentions none of the keywords");
      return { outcome: "irrelevant" };
    }
    await saveDescription(env.DB, id, text, keyword);
  }

  const verdict = filter.checkPosting(text);
  if (!verdict.blocked) return { outcome: "ready", title };
  await markRejected(env.DB, id, verdict.reason, { title, location: locationFromText(text) });
  return { outcome: "rejected" };
}

export async function scoreStored(env, id, pageTitle) {
  const job = await getJob(env.DB, id);
  let result;
  try {
    result = await scoreJob(env, config, job.description);
  } catch (error) {
    if (!(error instanceof LLMError)) throw error;
    await markError(env.DB, id, error.message);
    return { outcome: "error", llmError: error.message };
  }
  // Second look at the country the model extracted.
  const country = filter.checkLocation(result.country);
  if (country.blocked) {
    await markRejected(env.DB, id, `${country.reason} (country reported by the model)`, result);
    return { outcome: "rejected" };
  }
  await saveScore(env.DB, id, { ...result, title: result.title || pageTitle || job.title });
  return { outcome: "scored" };
}

export class ScoreWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    const { runId, part = 0 } = event.payload;
    let { remaining, after = 0, llmFailures = 0 } = event.payload;
    const stats = event.payload.stats || { scored: 0, rejected: 0, error: 0, irrelevant: 0, resting: [], problem: null };
    const limit = Math.min(BATCH_SIZE, remaining);
    const jobs = limit > 0 ? await step.do("pick jobs", STEP, () =>
      pendingJobs(this.env.DB, after, limit, { resting: stats.resting, priority: config.priorityTitles })) : [];

    for (const [index, { id, position }] of jobs.entries()) {
      after = position;
      let result;
      try {
        result = await step.do(`job ${id}: read`, STEP, () => prepareJob(this.env, id, index > 0, stats.resting));
        if (result.outcome === "ready")
          result = await step.do(`job ${id}: score`, STEP, () => scoreStored(this.env, id, result.title));
      } catch (error) {
        const message = String(error.message || error);
        await step.do(`job ${id}: failed`, STEP, () => markError(this.env.DB, id, message).then(() => null));
        result = { outcome: "error" };
      }
      if (result.outcome === "postponed") {
        if (!stats.resting.includes(result.source)) stats.resting.push(result.source);
        continue;
      }
      stats[result.outcome]++;
      if (result.outcome !== "irrelevant") remaining--;
      if (result.llmError) llmFailures++;
      else if (result.outcome === "scored") llmFailures = 0;
      if (llmFailures >= MAX_CONSECUTIVE_LLM_FAILURES) {
        stats.problem = `Scoring stopped after ${llmFailures} failures in a row: ${result.llmError}`;
        break;
      }
    }

    if (!stats.problem && jobs.length === limit && remaining > 0 && part + 1 < MAX_BATCHES) {
      await step.do("continue in a new workflow", STEP, () =>
        this.env.SCORE.createBatch([{
          id: `${runId}-score-${part + 1}`,
          params: { runId, part: part + 1, remaining, after, llmFailures, stats },
        }]).then(() => null));
      return stats;
    }
    await step.do("report", STEP, async () => {
      const run = await this.env.RUN.get(runId);
      await run.sendEvent({ type: "scored", payload: stats });
    });
    return stats;
  }
}
