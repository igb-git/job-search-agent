// Reduces a job posting page to the text the LLM should read. Port of pagetext.py:
// schema.org JobPosting data first, the visible page text as a fallback.
import { cleanLines, elements, htmlToText, parseDocument, textOf } from "./html.js";

export const MAX_CHARS = 12_000;
export const MIN_USEFUL_CHARS = 200;
const MIN_STRUCTURED_DESCRIPTION = 200;
const NOISE_TAGS = new Set(["script", "style", "noscript", "svg", "iframe", "nav", "footer",
  "aside", "form", "button", "select"]);
const NOISE_ATTRS = /cookie|consent|gdpr|onetrust/i;
const NEVER_REMOVE = new Set(["html", "body", "main", "article"]);

const isNoise = (tag) =>
  NOISE_TAGS.has(tag.name) ||
  (!NEVER_REMOVE.has(tag.name) && NOISE_ATTRS.test(`${tag.attribs.id || ""} ${tag.attribs.class || ""}`));

const asText = (value) =>
  typeof value === "string" ? value.trim()
    : value && typeof value === "object" && !Array.isArray(value) ? asText(value.name) : "";

function findPosting(node) {
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findPosting(item);
      if (found) return found;
    }
  } else if (node && typeof node === "object") {
    return [node["@type"]].flat().includes("JobPosting") ? node : findPosting(node["@graph"]);
  }
  return null;
}

function formatLocation(job) {
  const places = [];
  for (const location of [job.jobLocation || []].flat()) {
    const address = location?.address;
    const place = typeof address === "string" ? address.trim()
      : [address?.addressLocality, address?.addressRegion, address?.addressCountry]
        .map(asText).filter(Boolean).join(", ");
    if (place) places.push(place);
  }
  return places.join("; ");
}

function structuredHeader(job) {
  const lines = [];
  const add = (label, value) => value && lines.push(`${label}: ${value}`);
  add("Title", asText(job.title));
  add("Company", asText(job.hiringOrganization));
  add("Location", formatLocation(job));
  if (String(job.jobLocationType || "").toUpperCase() === "TELECOMMUTE") lines.push("Remote: yes");
  add("Employment type", [job.employmentType || []].flat().join(", "));
  return lines;
}

function mainText(doc) {
  let best = "";
  let body = null;
  for (const tag of elements(doc, isNoise)) {
    if (tag.name === "body") body ||= tag;
    if (tag.name !== "main" && tag.name !== "article" && tag.attribs.role !== "main") continue;
    const candidate = cleanLines(textOf(tag, "\n", isNoise));
    if (candidate.length > best.length) best = candidate;
  }
  return best.length >= 300 ? best : cleanLines(textOf(body || doc, "\n", isNoise));
}

export function truncate(value, max = MAX_CHARS) {
  if (value.length <= max) return value;
  let cut = value.slice(0, max);
  const newline = cut.lastIndexOf("\n");
  if (newline > max * 0.8) cut = cut.slice(0, newline); // prefer a line boundary
  return cut + "\n[text truncated]";
}

/** Returns {title, text}. */
export function extractPageText(html) {
  const doc = parseDocument(html);
  let job = null;
  let ogTitle = "";
  let pageTitle = "";
  for (const tag of elements(doc)) {
    if (!job && tag.name === "script" && tag.attribs.type === "application/ld+json") {
      try {
        job = findPosting(JSON.parse(tag.children.map((child) => child.data || "").join("")));
      } catch {} // not valid JSON: ignore the block
    } else if (!ogTitle && tag.name === "meta" && tag.attribs.property === "og:title") {
      ogTitle = (tag.attribs.content || "").trim();
    } else if (!pageTitle && tag.name === "title") {
      pageTitle = textOf(tag, "").trim();
    }
  }
  const title = asText(job?.title) || ogTitle || pageTitle || null;
  const header = job ? structuredHeader(job) : [];
  const description = typeof job?.description === "string" ? htmlToText(job.description) : "";
  const body = description.length >= MIN_STRUCTURED_DESCRIPTION ? description : mainText(doc);
  return { title, text: truncate(header.length ? `${header.join("\n")}\n\n${body}` : body) };
}

/** The text sent to the LLM for an API job, in the same layout as a web page's. */
export function jobText({ title, location, description }, company) {
  const header = [`Title: ${title}`, `Company: ${company}`];
  if (location) header.push(`Location: ${location}`);
  const body = (description || "").trim();
  return (header.join("\n") + (body ? `\n\n${body}` : "")).slice(0, MAX_CHARS);
}
