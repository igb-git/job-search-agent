// Any careers site on Workday: workday("<host>", "<tenant>", "<site>"), all taken from the
// job search address https://<host>/<site>. The job ID is the path of its page.
import { htmlToText } from "../html.js";
import { text } from "../util.js";
import { expect, isInt, isObject, JSON_HEADERS, parseJson } from "./base.js";

export default function workday(host, tenant, site) {
  const api = `https://${host}/wday/cxs/${tenant}/${site}`;
  const name = `Workday (${host}/${site})`;
  return {
    maxPages: 10,
    pageSize: 20, // Workday's maximum
    shortPageStops: true,
    request: (keyword, page) => ({
      url: `${api}/jobs`,
      method: "POST",
      headers: { ...JSON_HEADERS, "Content-Type": "application/json", Referer: `https://${host}/${site}` },
      body: JSON.stringify({ appliedFacets: {}, limit: 20, offset: page * 20, searchText: keyword }),
    }),
    parse(body) {
      const data = parseJson(body, name);
      expect(isObject(data) && Array.isArray(data.jobPostings ?? []), name);
      const postings = data.jobPostings || [];
      const jobs = postings
        .map((raw) => {
          const location = text(raw?.locationsText);
          return {
            id: text(raw?.externalPath).replace(/^\/+/, ""),
            title: text(raw?.title),
            // "2 Locations" does not say which, so the country filter must not use it.
            location: !location || /^\d+\s+locations?$/i.test(location) ? null : location,
          };
        })
        .filter((job) => job.id && job.title);
      return { jobs, count: postings.length, total: isInt(data.total) ? data.total : null };
    },
    detail: (id) => ({ url: `${api}/${id}`, headers: JSON_HEADERS }),
    parseDetail(body) {
      const info = parseJson(body, name)?.jobPostingInfo;
      expect(isObject(info), name);
      const extra = Array.isArray(info.additionalLocations) ? info.additionalLocations : [];
      const lines = [
        ["Locations", [info.location, ...extra].map(text).filter(Boolean).join("; ")],
        ["Country", text(info.country?.descriptor)],
        ["Time type", text(info.timeType)],
      ].filter(([, value]) => value).map(([label, value]) => `${label}: ${value}`);
      const description = typeof info.jobDescription === "string" ? htmlToText(info.jobDescription) : "";
      return { description: (lines.join("\n") + (description ? `\n\n${description}` : "")).trim() || null };
    },
  };
}
