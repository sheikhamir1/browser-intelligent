/**
 * Friendly error lines (F-USR-07): turn raw failures into "what happened +
 * how to fix it" for the common, actionable cases. `errorMessage()` appends
 * the fix to the original message so existing toasts/banners gain guidance
 * without changing every call site; server-provided reasons (never-save,
 * validation detail) always come first and stay verbatim.
 */

const RULES = [
  {
    match: /cannot reach the api/i,
    fix: "Check your connection and that the backend is running (uvicorn on :8003), then try again.",
  },
  {
    match: /failed to fetch|networkerror|load failed|offline/i,
    fix: "Check your connection and that the backend is running (uvicorn on :8003), then try again.",
  },
  {
    match: /timed?\s?-?\s?out|timeout|etimedout/i,
    fix: "The request took too long. If embeddings are slow, check Ollama is running; otherwise wait and retry.",
  },
  {
    match: /503|unavailable|high demand|server is busy|temporarily busy/i,
    fix: "The AI server is temporarily busy — wait a few seconds and try again.",
  },
  {
    match: /refusing more requests|rate limit from the site|the site's own|ingest .*failed|could not ingest|blocking the fetch/i,
    fix: "The site you're saving is refusing more requests right now (that site's own limit, not the AI). Wait a minute and retry, or save the page with the browser extension.",
  },
  {
    match: /429|rate.?limit|quota|resource.?exhausted/i,
    fix: "The AI provider is rate-limiting right now. Wait a minute and try again.",
  },
  {
    match: /api key|GOOGLE_API_KEY|GEMINI_API_KEY|unauthorized|401|403|permission/i,
    fix: "Check your API key in .env (GOOGLE_API_KEY), then restart the backend.",
  },
  {
    match: /ollama|embedding.*(unreachable|unavailable|refused)|econnrefused.*11434/i,
    fix: "Start Ollama (it serves local embeddings), or switch the embedding provider in Settings.",
  },
  {
    match: /413|too large|payload.*large|max_html|MAX_HTML/i,
    fix: "That page or file is too big to save whole — try pasting just the article text, or a smaller file.",
  },
  {
    match: /could not fetch|fetch failed|dns|enotfound|no such host/i,
    fix: "The backend could not reach that URL. Check the link, or save the page with the browser extension instead.",
  },
  {
    match: /409|already exists/i,
    fix: "That already exists — find it in the Library, or use a different name.",
  },
];

/** The "how to fix" line for a raw error message, or null when nothing matches. */
export function friendlyFix(message) {
  const text = String(message ?? "");
  for (const rule of RULES) {
    if (rule.match.test(text)) return rule.fix;
  }
  return null;
}

/** `message` + its fix line, when a known pattern matches. */
export function withFix(message) {
  const fix = friendlyFix(message);
  if (!fix || String(message).includes(fix)) return String(message ?? "");
  return `${message} Tip: ${fix}`;
}
