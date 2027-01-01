// Entry point. There is no public address: runs start from the schedule in
// wrangler.jsonc or with "npx wrangler workflows trigger job-run".
import config from "../config.js";
import { planRun } from "./schedule.js";

export { RunWorkflow } from "./workflows/run.js";
export { ScoreWorkflow } from "./workflows/score.js";
export { SourceWorkflow } from "./workflows/source.js";

export default {
  async scheduled(controller, env) {
    const plan = planRun(new Date(controller.scheduledTime), config.alert);
    // The day in the ID makes a second run on the same day impossible.
    if (plan) await env.RUN.createBatch([{ id: `daily-${plan.day}`, params: { alertAt: plan.alertAt } }]);
  },
};
