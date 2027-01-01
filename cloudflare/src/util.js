// Small text helpers that behave like their Python counterparts.

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Collapse whitespace in a string; anything else becomes "". */
export const text = (value) =>
  typeof value === "string" ? value.split(/\s+/).filter(Boolean).join(" ") : "";

export const trimmed = (value) => (typeof value === "string" ? value.trim() : "");

export const now = () => new Date().toISOString().slice(0, 19) + "+00:00";

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** Matches any of the phrases as whole words. */
export function wordRegex(phrases, ignoreCase = true) {
  const body = [...phrases].sort((a, b) => b.length - a.length).map(escapeRegex).join("|");
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${body})(?![\\p{L}\\p{N}_])`, ignoreCase ? "iu" : "u");
}

/** Python's urllib.parse.quote. */
export const quote = (s, safe = "") =>
  encodeURIComponent(s)
    .replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%[0-9A-F]{2}/g, (hex) => {
      const char = String.fromCharCode(parseInt(hex.slice(1), 16));
      return safe.includes(char) ? char : hex;
    });

export const quotePlus = (s) => quote(s).replace(/%20/g, "+");

export const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
