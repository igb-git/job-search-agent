// Formats and sends Telegram messages. Port of notify/telegram.py.
import { sleep } from "./util.js";

const MAX_MESSAGE_CHARS = 4000; // Telegram's hard limit is 4096
const HEADER_RESERVE = 80;

export const escapeHtml = (s) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#x27;" })[c]);

export function formatJob(job) {
  const score = job.score === null ? "?" : String(Number(job.score.toPrecision(6)));
  const lines = [`<b>${score}/10</b> · <a href="${escapeHtml(job.url)}">${escapeHtml(job.title || "(untitled)")}</a>`];
  const place = [job.company, job.location].filter(Boolean).map(escapeHtml).join(" · ");
  if (place) lines.push(place);
  if (job.tier) lines.push(escapeHtml(job.tier));
  if (job.reason) lines.push(`<i>${escapeHtml(job.reason)}</i>`);
  return lines.join("\n");
}

/** Group jobs into messages that fit Telegram's limit: [{text, ids}]. */
export function buildMessages(jobs) {
  const room = MAX_MESSAGE_CHARS - HEADER_RESERVE;
  const groups = [];
  let length = 0;
  for (const job of jobs) {
    const block = formatJob(job).slice(0, room);
    const added = block.length + 2;
    if (!groups.length || length + added > room) {
      groups.push({ blocks: [], ids: [] });
      length = 0;
    }
    const group = groups[groups.length - 1];
    group.blocks.push(block);
    group.ids.push(job.id);
    length += added;
  }
  return groups.map(({ blocks, ids }, index) => {
    const position = groups.length > 1 ? ` (${index + 1}/${groups.length})` : "";
    const header = `<b>${jobs.length} new job ${jobs.length === 1 ? "match" : "matches"}</b>${position}`;
    return { text: `${header}\n\n${blocks.join("\n\n")}`, ids };
  });
}

export const alertText = (problems) =>
  `⚠️ <b>job-search-agent</b>\n${escapeHtml(problems.map((p) => `• ${p}`).join("\n")).slice(0, MAX_MESSAGE_CHARS - 100)}`;

/** Send one HTML message. Error messages never contain the bot token. */
export async function sendMessage(env, message) {
  const body = JSON.stringify({
    chat_id: env.TELEGRAM_CHAT_ID, text: message, parse_mode: "HTML", link_preview_options: { is_disabled: true },
  });
  for (let attempt = 1; ; attempt++) {
    let response;
    try {
      response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      if (attempt > 1) throw new Error(`Could not reach Telegram (${error.name}).`);
      await sleep(2000);
      continue;
    }
    if (response.ok) return;
    const data = await response.json().catch(() => ({}));
    if (response.status !== 429 || attempt > 1)
      throw new Error(`Telegram returned HTTP ${response.status}: ${data.description || "no details"}`);
    await sleep(Math.min(data.parameters?.retry_after ?? 5, 60) * 1000);
  }
}
