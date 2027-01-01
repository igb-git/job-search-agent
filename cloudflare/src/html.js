// HTML to text, matching what BeautifulSoup's get_text() gives the Python version.
import { decodeHTML } from "entities";
import { parseDocument, Parser } from "htmlparser2";

export { parseDocument };
const HIDDEN = new Set(["script", "style", "template"]);

/** Strip each line, drop empty lines and consecutive duplicates. */
export function cleanLines(value) {
  const lines = [];
  for (const raw of value.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/)) {
    const line = raw.split(/\s+/).filter(Boolean).join(" ");
    if (line && lines[lines.length - 1] !== line) lines.push(line);
  }
  return lines.join("\n");
}

/** Every element under node, in page order. skip(element) leaves out a whole subtree. */
export function* elements(node, skip = () => false) {
  for (const child of node.children || []) {
    if (!child.attribs || skip(child)) continue;
    yield child;
    yield* elements(child, skip);
  }
}

export function textOf(node, separator, skip = () => false) {
  const parts = [];
  const walk = (current) => {
    for (const child of current.children || []) {
      if (child.type === "text") parts.push(child.data);
      else if (child.children && !HIDDEN.has(child.name) && !skip(child)) walk(child);
    }
  };
  walk(node);
  return parts.join(separator);
}

export const unescapeHtml = decodeHTML;

export function htmlToText(fragment) {
  if (fragment.includes("&lt;")) fragment = decodeHTML(fragment); // some sites double-escape
  return cleanLines(textOf(parseDocument(fragment), "\n"));
}

const IGNORED = /^(?:#|mailto:|tel:|javascript:|data:)/i;

/** Every distinct link on a page as {url, text}, in page order. Streams through the page
 *  without building a tree, because result pages can be large. */
export function extractLinks(html, baseUrl) {
  const texts = new Map();
  let base = baseUrl;
  let baseFound = false;
  let open = null;
  let hidden = 0;

  const resolve = (href) => {
    href = href.replace(/#.*$/s, "");
    if (/^https?:\/\//i.test(href)) return href; // kept as written, as Python does
    if (href.startsWith("/") && !href.startsWith("//")) return new URL(base).origin + href;
    try {
      return new URL(href, base).href;
    } catch {
      return "";
    }
  };
  const close = () => {
    if (!open) return;
    const label = open.parts.join("").split(/\s+/).filter(Boolean).join(" ");
    if (!texts.has(open.url) || (label && !texts.get(open.url))) texts.set(open.url, label);
    open = null;
  };
  const parser = new Parser({
    onopentag(name, attribs) {
      if (open) open.parts.push(" ");
      if (HIDDEN.has(name)) hidden++;
      if (name === "base" && attribs.href && !baseFound) {
        baseFound = true;
        base = new URL(attribs.href.trim(), baseUrl).href;
      }
      if (name !== "a") return;
      close();
      const href = (attribs.href || "").trim();
      if (!href || IGNORED.test(href)) return;
      const url = resolve(href);
      if (/^https?:/i.test(url)) open = { url, parts: [] };
    },
    ontext(data) {
      if (open && !hidden) open.parts.push(data);
    },
    onclosetag(name) {
      if (HIDDEN.has(name)) hidden--;
      if (name === "a") close();
      else if (open) open.parts.push(" ");
    },
  });
  parser.write(html);
  parser.end();
  close();
  return [...texts].map(([url, label]) => ({ url, text: label }));
}
