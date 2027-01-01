// A normal web page of search results: {url: "...{query}...", pattern: "<regex>"} in config.js.
// Job pages are downloaded just before scoring.
import { extractLinks } from "../html.js";
import { quote, quotePlus } from "../util.js";

export function fillTemplate(template, keyword) {
  const [first, ...rest] = template.split("{query}");
  return rest.reduce((url, piece) => url + (url.includes("?") ? quotePlus(keyword) : quote(keyword)) + piece, first);
}

export default function htmlSite(source) {
  const pattern = new RegExp(source.pattern);
  return {
    maxPages: 1,
    request: (keyword) => ({ url: fillTemplate(source.url, keyword) }),
    parse(body, finalUrl) {
      const links = extractLinks(body, finalUrl);
      // The link text is the provisional title and often contains the location.
      const jobs = links.filter((link) => pattern.test(link.url))
        .map((link) => ({ url: link.url, title: link.text, linkText: link.text }));
      return { jobs, count: links.length, total: null };
    },
  };
}
