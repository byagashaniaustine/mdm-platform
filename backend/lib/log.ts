// Structured JSON logs with secret redaction. Optionally fans each line out to
// Streamlogia if STREAMLOGIA_TOKEN + STREAMLOGIA_PROJECT_ID are set.

type Level = "debug" | "info" | "warn" | "error";
const SECRET_KEY = /token|secret|password|authorization|code_hash|otp|cookie|imei|serial/i;

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEY.test(k) ? "[redacted]" : redact(v, depth + 1);
  }
  return out;
}

// Streamlogia config captured at module load. Reading env every log would be
// wasteful and makes a hot-path memoization worth it.
const SL_TOKEN = Deno.env.get("STREAMLOGIA_TOKEN") ?? "";
const SL_PROJECT_ID = Deno.env.get("STREAMLOGIA_PROJECT_ID") ?? "";
const SL_SOURCE = Deno.env.get("STREAMLOGIA_SOURCE") ?? "mdm-platform";
const SL_URL = Deno.env.get("STREAMLOGIA_URL") ?? "https://api.streamlogia.com/v1/ingest";
const SL_ENABLED = Boolean(SL_TOKEN && SL_PROJECT_ID);

// Streamlogia level enum uses uppercase. Our levels map 1:1; we don't send
// `debug` by default (noisy) unless STREAMLOGIA_SEND_DEBUG=true.
const SL_SEND_DEBUG = Deno.env.get("STREAMLOGIA_SEND_DEBUG") === "true";

/**
 * Fire-and-forget POST to Streamlogia. Never throws, never blocks — any
 * network/auth error is swallowed to console.warn directly (NOT via log() —
 * that would loop). Extra structured fields are attached under `metadata` so
 * Streamlogia's search / dashboards can filter on them.
 */
function shipToStreamlogia(level: Level, msg: string, fields: Record<string, unknown>): void {
  if (!SL_ENABLED) return;
  if (level === "debug" && !SL_SEND_DEBUG) return;
  const body = JSON.stringify({
    projectId: SL_PROJECT_ID,
    level: level.toUpperCase(),
    message: msg,
    source: SL_SOURCE,
    metadata: fields,
  });
  // Non-awaited. AbortController caps a hung request at 5 s so the Deno
  // isolate isn't held open by a stalled upload.
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 5_000);
  fetch(SL_URL, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${SL_TOKEN}`,
      "Content-Type": "application/json",
    },
    body,
    signal: ac.signal,
  })
    .then((res) => {
      if (!res.ok) {
        // Drain the body so the connection can be reused.
        res.text().then((t) =>
          console.warn(`[streamlogia] HTTP ${res.status}: ${t.slice(0, 200)}`)
        ).catch(() => {});
      }
    })
    .catch((e) => {
      // Network error, abort, DNS, TLS, etc. Shouldn't poison the app.
      console.warn(`[streamlogia] ship failed: ${String(e).slice(0, 200)}`);
    })
    .finally(() => clearTimeout(timer));
}

export function log(level: Level, msg: string, fields: Record<string, unknown> = {}) {
  const redacted = redact(fields) as Record<string, unknown>;
  const line = JSON.stringify({ t: new Date().toISOString(), level, msg, ...redacted });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
  shipToStreamlogia(level, msg, redacted);
}
