// What an adapter looks like:
//
//   maxPages                     safety limit per keyword
//   shortPageStops               true if a page with fewer than pageSize jobs is the last
//   allKeywords                  true if one request covers every keyword
//   request(keyword, page)       -> {url, method, headers, body}; page starts at 0
//   parse(text, finalUrl)        -> {jobs, count, total}: the usable jobs, how many entries
//                                   the page had, and the total the API reports (or null)
//   detail(id)                   optional: the request for one job's description
//   parseDetail(text)            -> {description, searchText}
//
// A job is {id, title, location, describe}. describe() returns the description when the
// search results include it, and is only called for new jobs because converting HTML
// uses CPU time. Adapters without descriptions define detail() instead; it runs just
// before the job is scored.
import { AdapterError } from "../fetcher.js";

export const JSON_HEADERS = { Accept: "application/json" };

export function parseJson(body, name) {
  try {
    return JSON.parse(body);
  } catch {
    throw new AdapterError(`${name} returned something that is not JSON. The site may have changed.`);
  }
}

export function expect(condition, name) {
  if (!condition) throw new AdapterError(`${name} returned an unexpected response shape.`);
}

export const isInt = Number.isInteger;
export const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
