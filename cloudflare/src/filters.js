// Rule-based filters that run before the LLM. Port of src/job_search_agent/filters.py;
// see the comments there for why some US state codes are left out.
import { wordRegex } from "./util.js";

const PASS = { blocked: false, reason: null };

const KNOWN_COUNTRIES = [
  {
    label: "United States",
    names: ["united states", "united states of america", "usa", "us", "u.s.", "u.s.a.", "america"],
    phrases: ["united states", "usa", "u.s.a.", "u.s.", "silicon valley", "santa clara", "sunnyvale",
      "san francisco", "new york", "seattle", "austin"],
    tokens: ["US"],
    stateCodes: true,
  },
  {
    label: "Israel",
    names: ["israel"],
    phrases: ["israel", "tel aviv", "haifa", "jerusalem", "herzliya", "raanana", "ra'anana",
      "petah tikva", "yokneam", "netanya", "kfar saba", "rehovot", "beer sheva", "hod hasharon", "caesarea"],
  },
  {
    label: "United Arab Emirates",
    names: ["united arab emirates", "uae", "u.a.e.", "emirates"],
    phrases: ["united arab emirates", "uae", "u.a.e.", "dubai", "abu dhabi", "sharjah", "ajman",
      "ras al khaimah"],
  },
];
const SAFE_STATE_CODES = new Set(
  "AK AZ DC HI IA KS KY MA MD NC ND NH NJ NM NV NY OH OK SC SD TX UT WA WI WV WY".split(" "),
);
const STATE_ENDING = /,\s*([A-Z]{2})(?=\s*(?:\d{5}|,|;|\)|$))/g;

function buildMatcher(name) {
  const country = KNOWN_COUNTRIES.find((c) => c.names.includes(name.toLowerCase())) || {
    label: name,
    phrases: [name],
  };
  const phrases = wordRegex(country.phrases);
  const tokens = country.tokens && wordRegex(country.tokens, false);
  return (place) => {
    const hit = phrases.exec(place) || tokens?.exec(place);
    let matched = hit?.[0];
    if (!matched && country.stateCodes)
      matched = [...place.matchAll(STATE_ENDING)].map((m) => m[1]).find((code) => SAFE_STATE_CODES.has(code));
    return matched ? `blocked country: ${country.label} (matched '${matched}')` : null;
  };
}

/** The 'Location:' header line at the top of a posting's text. */
export const locationFromText = (posting) => /^Location:\s*(.+)$/m.exec(posting)?.[1].trim() || null;

export function createFilter(blockedCountries, blockedKeywords) {
  const matchers = blockedCountries.map((n) => n.trim()).filter(Boolean).map(buildMatcher);
  const keywords = blockedKeywords.map((k) => k.trim()).filter(Boolean).map((k) => [k, wordRegex([k])]);

  /** A location with several places (separated by ; or |) is blocked only if all are. */
  function checkLocation(location) {
    const places = (location || "").split(/[;|\n]+/).map((p) => p.trim()).filter(Boolean);
    if (!places.length || !matchers.length) return PASS;
    let first = null;
    for (const place of places) {
      let reason = null;
      for (const match of matchers) if ((reason = match(place))) break;
      if (!reason) return PASS;
      first ||= reason;
    }
    return { blocked: true, reason: first };
  }

  function checkPosting(posting) {
    const place = checkLocation(locationFromText(posting));
    if (place.blocked) return place;
    const hit = keywords.find(([, regex]) => regex.test(posting));
    return hit ? { blocked: true, reason: `blocked keyword: ${hit[0]}` } : PASS;
  }
  return { checkLocation, checkPosting };
}
