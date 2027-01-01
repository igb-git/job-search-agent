// Scores a posting against the candidate's profile with Claude Haiku.
import template from "./prompt.js";
import { sleep } from "./util.js";

const SYSTEM =
  "You are a careful job-matching assistant. You reply only with a single JSON object and nothing else.";
const REMINDER =
  "\n\nYour previous reply was not a valid JSON object. " +
  "Reply again with ONLY the JSON object: no explanation, no code fences.";
const EMPTY = new Set(["", "null", "none", "unknown", "n/a", "not specified"]);

// The answer is short, but the model's thinking counts too and can take 1,000 tokens.
const MAX_TOKENS = 4096;

export class LLMError extends Error {}

export function buildPrompt(profile, blockedCountries, posting) {
  // Replacement functions, so "$&" in a posting is not treated as a pattern.
  return template
    .replace("{profile}", () => profile.trim())
    .replace("{blocked_countries}", () => blockedCountries.join(", ") || "none")
    .replace("{job_text}", () => posting.trim());
}

export function parseJsonObject(reply) {
  const cleaned = reply.replace(/<think>.*?<\/think>/gis, "").trim()
    .replace(/^```[a-zA-Z]*\s*|\s*```$/g, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  for (const candidate of [cleaned, start >= 0 && end > start ? cleaned.slice(start, end + 1) : ""]) {
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === "object" && !Array.isArray(value)) return value;
    } catch {} // try the next candidate
  }
  return null;
}

const optional = (value) => {
  if (value === null || value === undefined) return null;
  const cleaned = String(value).trim();
  return EMPTY.has(cleaned.toLowerCase()) ? null : cleaned;
};

/** Check the model's answer. Throws LLMError if the score or the reason is unusable. */
export function parseResult(data) {
  const raw = data.score;
  const score = typeof raw === "number" || (typeof raw === "string" && raw.trim()) ? Number(raw) : NaN;
  if (!(score >= 0 && score <= 10)) throw new LLMError(`The model returned an invalid score: ${JSON.stringify(raw)}`);
  const reason = optional(data.reason);
  if (!reason) throw new LLMError("The model returned no reason.");
  return {
    title: optional(data.title), company: optional(data.company), location: optional(data.location),
    country: optional(data.country), tier: optional(data.tier)?.slice(0, 30) || null,
    score, reason: reason.slice(0, 300),
  };
}

async function ask(env, model, prompt) {
  const headers = {
    "x-api-key": env.ANTHROPIC_API_KEY,
    "anthropic-version": "2023-06-01",
    "content-type": "application/json",
  };
  if (env.ANTHROPIC_WORKSPACE_ID) headers["anthropic-workspace-id"] = env.ANTHROPIC_WORKSPACE_ID;
  const body = JSON.stringify({ model, max_tokens: MAX_TOKENS, system: SYSTEM, messages: [{ role: "user", content: prompt }] });

  let problem;
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (attempt > 1) await sleep(5000);
    let response;
    try {
      response = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST", headers, body, signal: AbortSignal.timeout(120_000),
      });
    } catch (error) {
      problem = `Cannot reach the Claude API (${error.name}).`;
      continue;
    }
    const data = await response.json().catch(() => ({}));
    if (response.ok) {
      const reply = (data.content || []).filter((block) => block.type === "text").map((block) => block.text).join("");
      if (!reply.trim()) throw new LLMError(`Claude returned an empty reply (${data.stop_reason}).`);
      return reply;
    }
    problem = `Claude API error ${response.status}: ${String(data.error?.message || "no details").slice(0, 300)}`;
    if (response.status !== 429 && response.status < 500) break; // a retry would not help
  }
  throw new LLMError(problem);
}

export async function scoreJob(env, config, posting) {
  const prompt = buildPrompt(config.profile, config.blockedCountries, posting);
  const data =
    parseJsonObject(await ask(env, config.model, prompt)) ||
    parseJsonObject(await ask(env, config.model, prompt + REMINDER));
  if (!data) throw new LLMError("Claude did not return valid JSON after a retry.");
  return parseResult(data);
}
