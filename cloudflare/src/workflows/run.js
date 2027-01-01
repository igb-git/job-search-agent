// One full run: search every source, score the new jobs, send the best matches.
//
// Optional parameters, e.g. npx wrangler workflows trigger job-run '{"sources":["Adobe"],"maxJobs":3}'
//   sources   names from config.js (default: all)
//   maxJobs   most jobs to process (default: limits.maxJobsScoredPerRun; 0 skips scoring)
//   alertAt   ISO time to wait for before sending
import { WorkflowEntrypoint } from "cloudflare:workers";
import { finishRun, markNotified, startRun, unnotifiedMatches } from "../db.js";
import { alertText, buildMessages, sendMessage } from "../telegram.js";
import { slug } from "../util.js";
import { config, STEP } from "./common.js";

const SEND_ONCE = { retries: { limit: 0, delay: 0 }, timeout: "5 minutes" }; // never send twice

export class RunWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    const runId = event.instanceId;
    const { sources: only, maxJobs = config.limits.maxJobsScoredPerRun, alertAt } = event.payload || {};
    const sources = config.sources.filter((source) => !only || only.includes(source.name));
    const problems = [];

    await step.do("start", STEP, async () => {
      await startRun(this.env.DB, runId);
      if (sources.length)
        await this.env.SOURCE.createBatch(sources.map((source) => ({
          id: `${runId}-${slug(source.name)}-0`, params: { runId, name: source.name },
        })));
    });

    const totals = { searched: 0, failed: 0, incomplete: 0, found: 0, added: 0, prefiltered: 0 };
    await Promise.all(sources.map(async (source) => {
      const key = slug(source.name);
      try {
        const { payload } = await step.waitForEvent(`wait for ${key}`, { type: `source-${key}`, timeout: "35 minutes" });
        for (const field of Object.keys(totals)) totals[field] += payload[field];
        if (payload.problem) problems.push(payload.problem);
      } catch {
        problems.push(`${source.name}: the search did not finish.`);
      }
    }));

    let scores = { scored: 0, rejected: 0, error: 0, irrelevant: 0, resting: [], problem: null };
    if (maxJobs > 0) {
      await step.do("start scoring", STEP, () =>
        this.env.SCORE.createBatch([{ id: `${runId}-score-0`, params: { runId, remaining: maxJobs } }]).then(() => null));
      try {
        scores = (await step.waitForEvent("wait for scores", { type: "scored", timeout: "90 minutes" })).payload;
        if (scores.problem) problems.push(scores.problem);
      } catch {
        problems.push("Scoring did not finish.");
      }
    }

    if (alertAt && new Date(alertAt) > event.timestamp) await step.sleepUntil("wait for the alert time", new Date(alertAt));

    const { scoreThreshold, maxMatchesPerMessage } = config.limits;
    const messages = await step.do("choose matches", STEP, async () =>
      buildMessages(await unnotifiedMatches(this.env.DB, scoreThreshold, maxMatchesPerMessage)));
    const matches = messages.reduce((sum, message) => sum + message.ids.length, 0);
    const send = this.env.SEND_ENABLED === "true";
    let sent = 0;
    if (send) {
      try {
        for (const [index, message] of messages.entries()) {
          await step.do(`send message ${index + 1}`, SEND_ONCE, async () => {
            await sendMessage(this.env, message.text);
            await markNotified(this.env.DB, message.ids);
          });
          sent += message.ids.length;
        }
        if (problems.length) await step.do("send problems", SEND_ONCE, () => sendMessage(this.env, alertText(problems)));
      } catch (error) {
        problems.push(`Telegram: ${error.message}`);
      }
    }

    const summary =
      `searches ${totals.searched} (${totals.failed} failed, ${totals.incomplete} incomplete) | found ${totals.found}, new ${totals.added} ` +
      `(${totals.prefiltered} pre-filtered) | scored ${scores.scored}, rejected ${scores.rejected}, ` +
      `not relevant ${scores.irrelevant}, errors ${scores.error} | ` +
      (scores.resting.length ? `rest postponed, too many requests: ${scores.resting.join(", ")} | ` : "") +
      (send ? `matches sent: ${sent}` : `matches waiting: ${matches} (sending is off)`);
    await step.do("finish", STEP, () => finishRun(this.env.DB, runId, summary, problems).then(() => null));
    console.log(summary);
    return { summary, problems };
  }
}
