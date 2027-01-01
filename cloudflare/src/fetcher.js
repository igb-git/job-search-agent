// Downloads pages politely: a pause before each request, retries on temporary
// failures, a browser-like user agent and a size limit.
import { sleep } from "./util.js";

const MAX_ATTEMPTS = 3;
const MAX_RETRY_WAIT_SECONDS = 60;
const MAX_CHARS = 5 * 1024 * 1024;
const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
  "Accept-Language": "en-US,en;q=0.9",
};

export class FetchError extends Error {
  /** unreachable: the site never answered, so asking again in this run is pointless.
   *  rateLimited: the site said "too many requests" (HTTP 429). */
  constructor(message, { unreachable = false, rateLimited = false } = {}) {
    super(message);
    this.unreachable = unreachable;
    this.rateLimited = rateLimited;
  }
}
/** The API answered, but not in the shape the adapter expects. */
export class AdapterError extends Error {}

export const politePause = (delaySeconds) => sleep(delaySeconds * 1000 * (1 + Math.random() / 2));

/** request: {url, method, headers, body}. Returns {text, finalUrl}. */
export async function download(request, { timeoutSeconds = 30, attempts = MAX_ATTEMPTS } = {}) {
  let problem = "unknown error";
  let answered = false;
  let rateLimited = false;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let wait = Math.min(2 ** attempt, MAX_RETRY_WAIT_SECONDS);
    try {
      const response = await fetch(request.url, {
        method: request.method || "GET",
        headers: { ...HEADERS, ...request.headers },
        body: request.body,
        signal: AbortSignal.timeout(timeoutSeconds * 1000),
      });
      answered = true;
      const { status } = response;
      rateLimited = status === 429;
      if (status === 429 || status >= 500) {
        problem = `HTTP ${status}`;
        if (status === 429) wait = 20 * attempt; // too many requests: give the site a real pause
        const after = response.headers.get("Retry-After") || "";
        if (/^\d+$/.test(after)) wait = Math.min(Number(after), MAX_RETRY_WAIT_SECONDS);
        await response.body?.cancel();
      } else if (status >= 400) {
        await response.body?.cancel();
        throw new FetchError(`HTTP ${status}`); // will not fix itself on retry
      } else {
        const type = (response.headers.get("content-type") || "").toLowerCase();
        if (type && !["html", "xml", "text/plain", "json"].some((kind) => type.includes(kind))) {
          await response.body?.cancel();
          throw new FetchError(`not a web page (content-type: ${type})`);
        }
        const body = await response.text();
        if (body.length > MAX_CHARS) throw new FetchError(`page is too large (${body.length} characters)`);
        return { text: body, finalUrl: response.url || request.url };
      }
    } catch (error) {
      if (error instanceof FetchError) throw error;
      problem = error.name === "TimeoutError" ? "timed out" : String(error.message || error);
    }
    if (attempt < attempts) await sleep(wait * 1000);
  }
  throw new FetchError(`gave up after ${attempts} attempts (${problem})`, { unreachable: !answered, rateLimited });
}
