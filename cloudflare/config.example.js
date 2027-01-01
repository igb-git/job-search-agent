// Copy to config.js and edit. Secrets (tokens, API keys) do not go here: see README.md.
export default {
  // Each source is searched once per keyword.
  keywords: ["keyword one", "keyword two"],

  // Free text, in your own words. Jobs are judged ONLY against what is written here.
  profile: `
I am a [profession] with [N] years of experience in [main skills].
I am looking for [seniority level] [type of role] roles.
I can work in [countries or regions].
I am not interested in [roles, countries or conditions you rule out].
`,

  blockedCountries: [],
  blockedKeywords: [],
  model: "claude-haiku-5-5",

  // When the Telegram message arrives. The run starts one hour earlier; if you change
  // the hour, change the cron times in wrangler.jsonc too.
  alert: { hour: 8, timeZone: "UTC" },

  // Jobs whose title contains one of these (lower case) are scored before the others,
  // in this order. For example: ["senior", "lead"].
  priorityTitles: [],

  limits: {
    delaySeconds: 3, // pause between downloads from the same site
    maxJobsScoredPerRun: 50, // the rest wait for the next run
    scoreThreshold: 7, // 0-10, only jobs at or above this are sent
    maxMatchesPerMessage: 10, // most matches sent per run
    requestTimeoutSeconds: 30,
  },

  sources: [
    // Web page: {query} is replaced by each keyword; pattern is a regex for job addresses.
    { name: "IKEA", url: "https://jobs.ikea.com/en/search-jobs/{query}", pattern: "/job/[^/]+/[^/]+/\\d+/\\d+$" },
    // JSON API: adapter is a name from src/adapters/index.js; {id} is the job's ID.
    { name: "Adobe", adapter: "adobe", jobUrl: "https://adobe.wd5.myworkdayjobs.com/external_experienced/{id}" },
  ],
};
