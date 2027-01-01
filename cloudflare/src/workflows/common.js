import config from "../../config.js";
import { adapterFor } from "../adapters/index.js";
import { createFilter } from "../filters.js";

export { config };
export const filter = createFilter(config.blockedCountries, config.blockedKeywords);

// The free plan allows 50 outgoing requests per workflow, retries included. Workflows
// that need more hand over to a new instance before reaching this.
export const REQUEST_BUDGET = 40;

/** For steps that handle site and model errors themselves: these retries only cover
 *  failures of the platform. */
export const STEP = { retries: { limit: 2, delay: "10 seconds", backoff: "exponential" }, timeout: "10 minutes" };

const adapters = new Map();
export function getAdapter(source) {
  if (!adapters.has(source.name)) adapters.set(source.name, adapterFor(source));
  return adapters.get(source.name);
}
