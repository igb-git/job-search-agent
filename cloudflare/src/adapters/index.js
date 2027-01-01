// Registry: the adapter names used in config.js. Add your own in extra.js.
import extra from "./extra.js";
import htmlSite from "./html_site.js";
import workday from "./workday.js";

export const ADAPTERS = {
  adobe: workday("adobe.wd5.myworkdayjobs.com", "adobe", "external_experienced"),
  ...extra,
};

export const adapterFor = (source) => (source.adapter ? ADAPTERS[source.adapter] : htmlSite(source));
