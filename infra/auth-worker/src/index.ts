// EscapeBook auth-worker: OTP authentication, device (HWID) trust and admin
// endpoints backed by Cloudflare D1 (binding name: DB).
// All queries are parameterized. Tokens, OTP codes and session tokens are
// never logged. Secrets (ADMIN_KEY) come from wrangler/Dashboard only.
//
// A player may hold several independent sessions at once (website, launcher,
// mobile). Each session records `client_type`, `device_id` and the timestamp of
// its last request; signing in on one client never revokes the others.

interface Env {
  DB: D1Database;
  ADMIN_KEY: string;
  TG_BOT_TOKEN: string;
  // Non-secret bot username (without @) used for the t.me deep link.
  TG_BOT_USERNAME?: string;
  // Discord bot token: OTP delivery via DMs (second auth channel).
  DS_BOT_TOKEN?: string;
}

interface TelegramSendResult {
  ok: boolean;
  // True when Telegram refused because the user never pressed /start.
  notStarted: boolean;
}

interface DiscordSendResult {
  ok: boolean;
  // True when the DM could not be delivered because the user blocks DMs.
  blocked: boolean;
}

interface PlayerRow {
  mc_nickname: string;
  // Snowflake IDs (Telegram/Discord) are stored as TEXT: they exceed
  // Number.MAX_SAFE_INTEGER and would lose precision as JS numbers.
  tg_id: string | null;
  ds_id: string | null;
  is_banned: number;
  created_at: number;
}

interface DeviceRow {
  mc_nickname: string;
  hwid: string;
  trusted: number;
  last_seen: number;
}

interface OtpRow {
  code: string;
  expires_at: number;
  confirmed: number;
  attempts: number;
}

interface RateLimitRow {
  count: number;
  window_end: number;
}

interface SessionRow {
  mc_nickname: string;
  hwid: string | null;
  expires_at: number;
  is_valid: number;
  // Present only after migration 004; absent rows fall back to web/legacy.
  session_id?: string | null;
  client_type?: string | null;
  device_id?: string | null;
  last_active_at?: number | null;
}

interface SessionListRow {
  session_id: string | null;
  client_type: string | null;
  device_id: string | null;
  last_active_at: number | null;
  ip_hash: string | null;
  created_at: number;
  expires_at: number;
  is_current: number;
}

interface MeRow {
  ds_id: string | null;
  tg_id: string | null;
  mc_nickname: string;
  expires_at: number;
}

interface NewsRow {
  id: string;
  title: string;
  body: string;
  image_url: string | null;
  author: string | null;
  published_at: number;
  is_pinned: number;
}

// Session lifetime: 30 days since the last request. Session tokens are stored
// in the `sessions` table so they can be validated later (GET /auth/validate).
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
// Per player. Existing sessions are kept newest-first; the rest are revoked.
const MAX_ACTIVE_SESSIONS = 10;

// Clients allowed to create sessions. Unknown values fall back to "web".
const CLIENT_TYPES = new Set(["web", "launcher", "mobile"]);

// Salt for the IP hash: keeps the value from being a plain SHA-256 of an IP
// (IPv4 space is small enough to brute-force without it).
const IP_HASH_SALT = "escapebook-ip-v1";

const NICKNAME_RE = /^[A-Za-z0-9_]{3,16}$/;
// Numeric strings for Snowflake IDs (5-25 digits): validated as strings,
// never converted to Number (precision loss above 2^53).
const NUMERIC_ID_RE = /^\d{5,25}$/;

// Route table: pathname -> allowed HTTP method.
const ROUTES: Record<string, string> = {
  "/auth/request-otp": "POST",
  "/auth/confirm-otp": "POST",
  "/auth/register-device": "POST",
  "/auth/links": "POST",
  "/auth/validate": "GET",
  "/auth/me": "GET",
  "/auth/logout": "POST",
  "/auth/request-otp-discord": "POST",
  "/auth/sessions/list": "GET",
  "/auth/sessions/revoke": "POST",
  "/auth/sessions/revoke-all": "POST",
  "/api/news": "GET",
  "/admin/ban": "POST",
  "/admin/unban": "POST",
  "/admin/link": "POST",
  "/admin/info": "GET",
};

// CORS is an allowlist, not "*": the site hosts live under two names and the
// auth endpoint can revoke sessions, so any other origin must be refused.
const ALLOWED_ORIGINS = new Set([
  "https://escapebook.site",
  "https://www.escapebook.site",
]);
// Local static servers used while developing the website.
const LOCAL_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;

// Returns the CORS headers for this request. Access-Control-Allow-Origin echoes
// the caller's origin only when it is allowed (a header cannot list two).
function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("Origin");
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    // X-HWID is kept for clients that already send it (native launcher).
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-HWID",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (origin && (ALLOWED_ORIGINS.has(origin) || LOCAL_ORIGIN_RE.test(origin))) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

// Applies the request's CORS headers to a handler response.
function withCors(response: Response, cors: Record<string, string>): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(cors)) headers.set(name, value);
  const noBody = response.status === 204 || response.status === 304;
  return new Response(noBody ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function ok(extra: Record<string, unknown> = {}): Response {
  return json({ ok: true, ...extra });
}

function fail(reason: string, status = 200): Response {
  return json({ ok: false, reason }, status);
}

// Extracts the token from "Authorization: Bearer <token>".
// Token values are never logged.
function parseBearerToken(request: Request): string {
  const header = request.headers.get("Authorization") || "";
  if (header.toLowerCase().startsWith("bearer ")) {
    return header.slice(7).trim();
  }
  return "";
}

// Generate a 32-char hex session token using the Workers crypto API.
function generateSessionToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// Public session id returned by /auth/sessions/list (16 hex chars, matches the
// `lower(hex(randomblob(8)))` backfill in migration 004).
function generateSessionId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// Optional request field: 'web' (default), 'launcher' or 'mobile'. Unknown or
// missing values are treated as the historical default "web" so older clients
// keep working unchanged.
function normalizeClientType(value: unknown): string {
  if (typeof value !== "string") return "web";
  const normalized = value.trim().toLowerCase();
  return CLIENT_TYPES.has(normalized) ? normalized : "web";
}

// Optional public device identifier (browser fingerprint or launcher HWID).
// Capped so a malicious client cannot store an unbounded string.
function normalizeDeviceId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 128) : null;
}

// Truncated (16-byte) salted SHA-256 of the client IP. Returns null when the
// header is missing (local/dev traffic). Never logged.
async function hashIp(ip: string | null): Promise<string | null> {
  const value = typeof ip === "string" ? ip.trim() : "";
  if (value.length === 0) return null;
  try {
    const data = new TextEncoder().encode(IP_HASH_SALT + ":" + value);
    const digest = await crypto.subtle.digest("SHA-256", data);
    return Array.from(new Uint8Array(digest).slice(0, 16))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  } catch (err) {
    console.error("auth-worker: ip hash failed:", String(err));
    return null;
  }
}

// The worker may be deployed a few minutes before migration 004 is applied to
// production D1 (the DDL is run manually). Detecting the schema once per
// isolate lets the old single-row behaviour keep working until then instead of
// failing every login with "no such column".
type SessionSchema = "v2" | "legacy";
let cachedSessionSchema: SessionSchema | null = null;
let cachedSessionSchemaAt = 0;
// "legacy" is re-checked every minute so applying migration 004 switches the
// worker over without waiting for the isolate to be recycled.
const LEGACY_SCHEMA_RECHECK_SECONDS = 60;

async function getSessionSchema(env: Env): Promise<SessionSchema> {
  const now = nowSeconds();
  if (
    cachedSessionSchema === "v2" ||
    (cachedSessionSchema === "legacy" &&
      now - cachedSessionSchemaAt < LEGACY_SCHEMA_RECHECK_SECONDS)
  ) {
    return cachedSessionSchema;
  }
  cachedSessionSchemaAt = now;
  try {
    await env.DB.prepare(
      "SELECT client_type, device_id, last_active_at, session_id FROM sessions LIMIT 1"
    ).first();
    cachedSessionSchema = "v2";
  } catch (err) {
    if (String(err).toLowerCase().includes("no such column")) {
      cachedSessionSchema = "legacy";
    } else {
      // Transient D1 failure: do not cache a guess.
      throw err;
    }
  }
  return cachedSessionSchema;
}

// Parse and validate a JSON request body. Rejects non-JSON content types.
async function readJsonBody(request: Request): Promise<Record<string, any> | null> {
  const contentType = request.headers.get("Content-Type") || "";
  if (!contentType.includes("application/json")) return null;
  try {
    const body = await request.json();
    if (typeof body !== "object" || body === null) return null;
    return body as Record<string, any>;
  } catch {
    return null;
  }
}

function adminAuthorized(key: unknown, env: Env): boolean {
  return (
    typeof env.ADMIN_KEY === "string" &&
    env.ADMIN_KEY.length > 0 &&
    typeof key === "string" &&
    key === env.ADMIN_KEY
  );
}

// ------------------------------------------------------------ rate limits

// Returns true when the request is allowed, false when the window is full.
async function consumeRateLimit(
  env: Env,
  key: string,
  max: number,
  windowSeconds: number
): Promise<boolean> {
  const now = nowSeconds();
  const row = await env.DB.prepare(
    "SELECT count, window_end FROM rate_limits WHERE key = ?"
  )
    .bind(key)
    .first<RateLimitRow>();

  if (row && Number(row.window_end) > now) {
    if (Number(row.count) >= max) return false;
    await env.DB.prepare(
      "UPDATE rate_limits SET count = count + 1 WHERE key = ?"
    )
      .bind(key)
      .run();
    return true;
  }

  await env.DB.prepare(
    "INSERT OR REPLACE INTO rate_limits (key, count, window_end) VALUES (?, 1, ?)"
  )
    .bind(key, now + windowSeconds)
    .run();
  return true;
}

// Gives back a consumed slot (used when Telegram delivery never happened).
async function refundRateLimit(env: Env, key: string): Promise<void> {
  try {
    await env.DB.prepare(
      "UPDATE rate_limits SET count = MAX(0, count - 1) WHERE key = ?"
    )
      .bind(key)
      .run();
  } catch (err) {
    console.error("auth-worker: rate-limit refund failed:", String(err));
  }
}

function isLinkedId(value: string | null | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

// ------------------------------------------------------- discord DM delivery

async function readDiscordError(response: Response): Promise<string> {
  try {
    const parsed = (await response.json()) as { message?: string };
    return typeof parsed?.message === "string" ? parsed.message : "";
  } catch {
    return "";
  }
}

function isDmBlocked(status: number, description: string): boolean {
  const lower = description.toLowerCase();
  return status === 403 || lower.includes("cannot send messages to this user");
}

// Creates a DM channel with the recipient and sends the OTP message.
// Logs status/description only — never the token, the code or the raw ds_id.
async function sendOtpToDiscord(
  dsId: string,
  code: string,
  env: Env
): Promise<DiscordSendResult> {
  const token = env.DS_BOT_TOKEN;
  if (typeof token !== "string" || token.length === 0) {
    console.error("auth-worker: DS_BOT_TOKEN is not configured");
    return { ok: false, blocked: false };
  }

  let channelId = "";

  try {
    const channelResponse = await fetch("https://discord.com/api/v10/users/@me/channels", {
      method: "POST",
      headers: {
        Authorization: `Bot ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ recipient_id: dsId }),
    });

    if (!channelResponse.ok) {
      const description = await readDiscordError(channelResponse);
      console.error(
        "auth-worker: discord DM channel failed:",
        channelResponse.status,
        description.slice(0, 160)
      );
      return { ok: false, blocked: isDmBlocked(channelResponse.status, description) };
    }

    const channel = (await channelResponse.json()) as { id?: string };
    channelId = typeof channel?.id === "string" ? channel.id : "";
    if (channelId.length === 0) {
      console.error("auth-worker: discord DM channel response has no id");
      return { ok: false, blocked: false };
    }
  } catch (err) {
    console.error("auth-worker: discord DM channel failed:", String(err));
    return { ok: false, blocked: false };
  }

  try {
    const messageResponse = await fetch(
      `https://discord.com/api/v10/channels/${channelId}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bot ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          // Код скрыт спойлером Discord (||...||): не виден при шаринге экрана.
          content: `Ваш код для входа в EscB Client: ||${code}||\nНикому не сообщайте этот код.`,
        }),
      }
    );

    if (messageResponse.ok) return { ok: true, blocked: false };

    const description = await readDiscordError(messageResponse);
    console.error(
      "auth-worker: discord DM message failed:",
      messageResponse.status,
      description.slice(0, 160)
    );
    return { ok: false, blocked: isDmBlocked(messageResponse.status, description) };
  } catch (err) {
    console.error("auth-worker: discord DM message failed:", String(err));
    return { ok: false, blocked: false };
  }
}

// Deliver the OTP directly to the player's Telegram DM.
// Logs status/description only — never the token or the code.
async function sendOtpToTelegram(
  tgId: string,
  code: string,
  env: Env
): Promise<TelegramSendResult> {
  try {
    if (typeof env.TG_BOT_TOKEN !== "string" || env.TG_BOT_TOKEN.length === 0) {
      console.error("auth-worker: TG_BOT_TOKEN is not configured");
      return { ok: false, notStarted: false };
    }
    const response = await fetch(
      `https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: tgId,
          // Код скрыт спойлером: не читается при шаринге экрана/скриншотах.
          text: `Ваш код для входа в EscB Client: <tg-spoiler>${code}</tg-spoiler>\nНикому не сообщайте этот код.`,
          parse_mode: "HTML",
        }),
      }
    );

    if (response.ok) return { ok: true, notStarted: false };

    let description = "";
    try {
      const parsed = (await response.json()) as { description?: string };
      description = typeof parsed?.description === "string" ? parsed.description : "";
    } catch {
      // Non-JSON Telegram response — status is enough.
    }

    const lower = description.toLowerCase();
    const notStarted =
      response.status === 403 ||
      lower.includes("bot can't initiate conversation") ||
      lower.includes("user is deactivated");

    console.error(
      "auth-worker: telegram sendMessage failed:",
      response.status,
      description.slice(0, 160)
    );
    return { ok: false, notStarted };
  } catch (err) {
    console.error("auth-worker: telegram sendMessage failed:", String(err));
    return { ok: false, notStarted: false };
  }
}

// POST /auth/request-otp — body: {mc_nickname, hwid}
async function handleRequestOTP(request: Request, env: Env): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body) return fail("invalid_json", 400);

  const { mc_nickname, hwid } = body;
  if (typeof mc_nickname !== "string" || !NICKNAME_RE.test(mc_nickname)) {
    return fail("invalid_nickname");
  }
  if (typeof hwid !== "string" || hwid.length === 0) {
    return fail("invalid_request");
  }

  const now = nowSeconds();

  // Rate limit: max 3 OTP requests per nickname per 10-minute window.
  const rateKey = "otp:" + mc_nickname;
  const allowed = await consumeRateLimit(env, rateKey, 3, 600);
  if (!allowed) return fail("rate_limited");

  const player = await env.DB.prepare(
    "SELECT tg_id, is_banned FROM players WHERE mc_nickname = ?"
  )
    .bind(mc_nickname)
    .first<{ tg_id: string | null; is_banned: number }>();
  if (!player) return fail("player_not_found");
  if (Number(player.is_banned) === 1) return fail("banned");
  if (
    player.tg_id === null ||
    player.tg_id === undefined ||
    String(player.tg_id).length === 0
  ) {
    return fail("no_tg_linked");
  }

  // 6-digit OTP, valid for 5 minutes, resets attempts counter.
  const code = Math.floor(100000 + Math.random() * 900000).toString();
  await env.DB.prepare(
    "INSERT OR REPLACE INTO otp_codes (mc_nickname, code, expires_at, confirmed, attempts) VALUES (?, ?, ?, 0, 0)"
  )
    .bind(mc_nickname, code, now + 300)
    .run();

  // Send the OTP to the player's Telegram DM (chat_id accepts a numeric
  // string). Delivery problems are reported explicitly so the client can
  // guide the user instead of silently waiting for a code.
  const delivery = await sendOtpToTelegram(String(player.tg_id), code, env);

  if (!delivery.ok) {
    // The user could not receive anything: refund the rate-limit slot and
    // drop the unusable OTP row.
    await refundRateLimit(env, rateKey);
    await env.DB.prepare("DELETE FROM otp_codes WHERE mc_nickname = ?")
      .bind(mc_nickname)
      .run();

    if (delivery.notStarted) {
      return json({
        ok: false,
        reason: "tg_not_started",
        bot_username:
          typeof env.TG_BOT_USERNAME === "string" ? env.TG_BOT_USERNAME : "",
      });
    }
    return fail("tg_delivery_failed");
  }

  // NOTE: the OTP code itself is never returned to the client and never logged.
  return ok();
}

// POST /auth/request-otp-discord — body: {mc_nickname, hwid}
// Second OTP channel: the code is delivered via a Discord DM from the bot.
// Confirmation reuses /auth/confirm-otp (same auto-trust of the HWID).
async function handleRequestOtpDiscord(request: Request, env: Env): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body) return fail("invalid_json", 400);

  const { mc_nickname, hwid } = body;
  if (typeof mc_nickname !== "string" || !NICKNAME_RE.test(mc_nickname)) {
    return fail("invalid_nickname");
  }
  if (typeof hwid !== "string" || hwid.length === 0) {
    return fail("invalid_request");
  }

  const now = nowSeconds();

  // Separate bucket: max 3 Discord OTP requests per nickname / 10 minutes.
  const rateKey = "otp_ds:" + mc_nickname;
  const allowed = await consumeRateLimit(env, rateKey, 3, 600);
  if (!allowed) return fail("rate_limited");

  const player = await env.DB.prepare(
    "SELECT ds_id, is_banned FROM players WHERE mc_nickname = ?"
  )
    .bind(mc_nickname)
    .first<{ ds_id: string | null; is_banned: number }>();
  if (!player) return fail("player_not_found");
  if (Number(player.is_banned) === 1) return fail("banned");
  if (!isLinkedId(player.ds_id)) return fail("no_ds_linked");

  const code = Math.floor(100000 + Math.random() * 900000).toString();
  const delivery = await sendOtpToDiscord(String(player.ds_id), code, env);

  if (!delivery.ok) {
    // Nothing was delivered: refund the slot; no OTP row was created yet.
    await refundRateLimit(env, rateKey);
    return fail(delivery.blocked ? "ds_dm_blocked" : "ds_delivery_failed");
  }

  await env.DB.prepare(
    "INSERT OR REPLACE INTO otp_codes (mc_nickname, code, expires_at, confirmed, attempts) VALUES (?, ?, ?, 0, 0)"
  )
    .bind(mc_nickname, code, now + 300)
    .run();

  // NOTE: the OTP code itself is never returned to the client and never logged.
  return ok();
}

// POST /auth/confirm-otp — body:
//   {mc_nickname, code, hwid, client_type?, device_id?}
// The HWID may also be supplied via the X-HWID header. `client_type` defaults
// to "web" and `device_id` to the HWID; neither revokes existing sessions.
async function handleConfirmOTP(request: Request, env: Env): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body) return fail("invalid_json", 400);

  const { mc_nickname, code } = body;
  let hwid = body.hwid;
  if (typeof mc_nickname !== "string" || !NICKNAME_RE.test(mc_nickname)) {
    return fail("invalid_nickname");
  }
  if (typeof code !== "string" || code.length === 0) {
    return fail("invalid_request");
  }

  // Header fallback: a client may send the device ID as X-HWID instead of
  // embedding it in the JSON body.
  if (typeof hwid !== "string" || hwid.length === 0) {
    const headerHwid = request.headers.get("X-HWID");
    if (typeof headerHwid === "string" && headerHwid.trim().length > 0) {
      hwid = headerHwid.trim();
    }
  }

  // Every session must be bound to a device: a token without HWID would be
  // usable from anywhere, which defeats the security model.
  if (typeof hwid !== "string" || hwid.length === 0) {
    return fail("invalid_request");
  }

  const now = nowSeconds();
  const row = await env.DB.prepare(
    "SELECT code, expires_at, confirmed, attempts FROM otp_codes WHERE mc_nickname = ?"
  )
    .bind(mc_nickname)
    .first<OtpRow>();
  if (!row) return fail("no_otp_requested");

  if (Number(row.expires_at) < now) {
    await env.DB.prepare("DELETE FROM otp_codes WHERE mc_nickname = ?")
      .bind(mc_nickname)
      .run();
    return fail("otp_expired");
  }

  if (Number(row.attempts) >= 5) {
    await env.DB.prepare("DELETE FROM otp_codes WHERE mc_nickname = ?")
      .bind(mc_nickname)
      .run();
    return fail("too_many_attempts");
  }

  if (row.code !== code) {
    await env.DB.prepare(
      "UPDATE otp_codes SET attempts = attempts + 1 WHERE mc_nickname = ?"
    )
      .bind(mc_nickname)
      .run();
    return fail("invalid_code");
  }

  // Auto-trust: the device that confirmed the OTP is trusted immediately, so
  // the client needs no separate /auth/register-device call.
  if (typeof hwid === "string" && hwid.length > 0) {
    await env.DB.prepare(
      "INSERT INTO devices (mc_nickname, hwid, trusted, last_seen) VALUES (?, ?, 1, strftime('%s','now')) " +
        "ON CONFLICT(mc_nickname, hwid) DO UPDATE SET trusted = 1, last_seen = strftime('%s','now')"
    )
      .bind(mc_nickname, hwid)
      .run();
  }

  // Re-check the player (a banned/removed account must not receive a token)
  // and read the linked IDs stored alongside the session.
  const player = await env.DB.prepare(
    "SELECT ds_id, tg_id, is_banned FROM players WHERE mc_nickname = ?"
  )
    .bind(mc_nickname)
    .first<{ ds_id: string | null; tg_id: string | null; is_banned: number }>();
  if (!player) return fail("player_not_found");
  if (Number(player.is_banned) === 1) return fail("banned");

  // Multiple independent sessions per player: signing in here must NOT revoke
  // the website/launcher sessions that already exist.
  const schema = await getSessionSchema(env);
  const sessionToken = generateSessionToken();
  const sessionId = generateSessionId();
  const clientType = normalizeClientType(body.client_type);
  // Launcher clients send their HWID as `device_id` (or only as `hwid`).
  const deviceId = normalizeDeviceId(body.device_id) ?? hwid;
  const expiresAt = now + SESSION_TTL_SECONDS;

  if (schema === "v2") {
    const ipHash = await hashIp(request.headers.get("CF-Connecting-IP"));
    await env.DB.prepare(
      "INSERT INTO sessions (token, session_id, ds_id, tg_id, mc_nickname, hwid, " +
        "client_type, device_id, last_active_at, ip_hash, created_at, expires_at, is_valid) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)"
    )
      .bind(
        sessionToken,
        sessionId,
        player.ds_id ?? null,
        player.tg_id ?? null,
        mc_nickname,
        hwid,
        clientType,
        deviceId,
        now,
        ipHash,
        now,
        expiresAt
      )
      .run();

    // Housekeeping: expire stale rows, then keep at most 10 active sessions,
    // evicting the ones with the oldest activity (never the one just created).
    await env.DB.prepare(
      "UPDATE sessions SET is_valid = 0 WHERE mc_nickname = ? AND is_valid = 1 AND expires_at <= ?"
    )
      .bind(mc_nickname, now)
      .run();
    await env.DB.prepare(
      "UPDATE sessions SET is_valid = 0 WHERE token IN (" +
        "SELECT token FROM sessions WHERE mc_nickname = ? AND is_valid = 1 " +
        "ORDER BY COALESCE(last_active_at, created_at) DESC, created_at DESC, token DESC " +
        "LIMIT -1 OFFSET ?)"
    )
      .bind(mc_nickname, MAX_ACTIVE_SESSIONS)
      .run();
  } else {
    // Migration 004 has not been applied yet: keep logins working, without the
    // client metadata. Multiple sessions already work on the old schema.
    await env.DB.prepare(
      "INSERT INTO sessions (token, ds_id, tg_id, mc_nickname, hwid, created_at, expires_at, is_valid) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, 1)"
    )
      .bind(
        sessionToken,
        player.ds_id ?? null,
        player.tg_id ?? null,
        mc_nickname,
        hwid,
        now,
        expiresAt
      )
      .run();
  }

  // The OTP is single-use: delete it right after a successful confirmation.
  await env.DB.prepare("DELETE FROM otp_codes WHERE mc_nickname = ?")
    .bind(mc_nickname)
    .run();

  return ok({ session_token: sessionToken, client_type: clientType });
}

// POST /auth/register-device — body: {mc_nickname, hwid, session_token}
async function handleRegisterDevice(request: Request, env: Env): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body) return fail("invalid_json", 400);

  const { mc_nickname, hwid, session_token } = body;
  if (typeof mc_nickname !== "string" || !NICKNAME_RE.test(mc_nickname)) {
    return fail("invalid_nickname");
  }
  if (typeof hwid !== "string" || hwid.length === 0) {
    return fail("invalid_request");
  }
  if (typeof session_token !== "string" || session_token.length === 0) {
    return fail("invalid_session");
  }

  const confirmed = await env.DB.prepare(
    "SELECT mc_nickname FROM otp_codes WHERE mc_nickname = ? AND confirmed = 1"
  )
    .bind(mc_nickname)
    .first<{ mc_nickname: string }>();
  if (!confirmed) return fail("invalid_session");

  await env.DB.prepare(
    "INSERT OR REPLACE INTO devices (mc_nickname, hwid, trusted, last_seen) VALUES (?, ?, 1, ?)"
  )
    .bind(mc_nickname, hwid, nowSeconds())
    .run();

  // One confirmed OTP grants exactly one device registration.
  await env.DB.prepare("DELETE FROM otp_codes WHERE mc_nickname = ?")
    .bind(mc_nickname)
    .run();

  return ok();
}

// POST /auth/links — body: {mc_nickname, hwid}
// Returns linked-account flags for a TRUSTED device. Raw IDs are never
// returned; unknown nickname and untrusted device share one generic answer.
async function handleLinks(request: Request, env: Env): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body) return fail("invalid_json", 400);

  const { mc_nickname, hwid } = body;
  if (typeof mc_nickname !== "string" || !NICKNAME_RE.test(mc_nickname)) {
    return fail("invalid_nickname");
  }
  if (typeof hwid !== "string" || hwid.length === 0) {
    return fail("invalid_request");
  }

  // Reuse the rate-limit table: max 30 lookups / 10 min per nickname.
  const allowed = await consumeRateLimit(env, "links:" + mc_nickname, 30, 600);
  if (!allowed) return fail("rate_limited");

  const device = await env.DB.prepare(
    "SELECT hwid FROM devices WHERE mc_nickname = ? AND hwid = ? AND trusted = 1"
  )
    .bind(mc_nickname, hwid)
    .first<{ hwid: string }>();

  const player = await env.DB.prepare(
    "SELECT tg_id, ds_id FROM players WHERE mc_nickname = ?"
  )
    .bind(mc_nickname)
    .first<{ tg_id: string | null; ds_id: string | null }>();

  // Identical generic response for unknown nickname and untrusted device.
  if (!device || !player) return fail("unauthorized");

  return ok({
    tg_linked: isLinkedId(player.tg_id),
    ds_linked: isLinkedId(player.ds_id),
    bot_username:
      typeof env.TG_BOT_USERNAME === "string" ? env.TG_BOT_USERNAME : "",
  });
}

// GET /auth/validate — Authorization: Bearer <session_token>
// Optional header: X-HWID: <device id>
// Used by the launcher and other workers (e.g. skins uploads) to verify a
// session without touching the OTP flow.
//
// Rules:
//   - missing/expired/revoked token -> 401 invalid_or_expired_token
//   - X-HWID present and != stored HWID -> 401 hwid_mismatch
//   - X-HWID absent (web uploads) -> token validity alone is enough
//   - database failure -> 503 auth_unavailable
// A successful call slides the 30-day inactivity window forward.
async function handleValidate(request: Request, env: Env): Promise<Response> {
  const token = parseBearerToken(request);
  if (token.length === 0) {
    return json({ valid: false, error: "invalid_or_expired_token" }, 401);
  }

  const requestHwid = request.headers.get("X-HWID");
  const hwidHeader =
    typeof requestHwid === "string" && requestHwid.trim().length > 0
      ? requestHwid.trim()
      : null;

  try {
    const schema = await getSessionSchema(env);
    const session =
      schema === "v2"
        ? await env.DB.prepare(
            "SELECT mc_nickname, hwid, expires_at, is_valid, " +
              "session_id, client_type, device_id, last_active_at " +
              "FROM sessions WHERE token = ?"
          )
            .bind(token)
            .first<SessionRow>()
        : await env.DB.prepare(
            "SELECT mc_nickname, hwid, expires_at, is_valid FROM sessions WHERE token = ?"
          )
            .bind(token)
            .first<SessionRow>();

    const now = nowSeconds();
    if (
      !session ||
      Number(session.is_valid) !== 1 ||
      Number(session.expires_at) <= now
    ) {
      return json({ valid: false, error: "invalid_or_expired_token" }, 401);
    }

    // A device-bound check only applies when the caller presents an HWID.
    // Stored HWID is compared byte-for-byte (both are 32-hex strings).
    if (hwidHeader !== null && hwidHeader !== (session.hwid ?? "")) {
      return json({ valid: false, error: "hwid_mismatch" }, 401);
    }

    // Banned players keep losing access even with a technically valid token.
    const player = await env.DB.prepare(
      "SELECT is_banned FROM players WHERE mc_nickname = ?"
    )
      .bind(session.mc_nickname)
      .first<{ is_banned: number }>();
    if (!player || Number(player.is_banned) === 1) {
      return json({ valid: false, error: "invalid_or_expired_token" }, 401);
    }

    // Sliding TTL: activity keeps the session alive for another 30 days. A
    // failure here must not invalidate an otherwise valid session.
    const nextExpiresAt = now + SESSION_TTL_SECONDS;
    try {
      if (schema === "v2") {
        await env.DB.prepare(
          "UPDATE sessions SET last_active_at = ?, expires_at = ? WHERE token = ?"
        )
          .bind(now, nextExpiresAt, token)
          .run();
      } else {
        await env.DB.prepare(
          "UPDATE sessions SET expires_at = ? WHERE token = ?"
        )
          .bind(nextExpiresAt, token)
          .run();
      }
    } catch (err) {
      console.error("auth-worker: session touch failed:", String(err));
    }

    return json({
      valid: true,
      nickname: session.mc_nickname,
      client_type: session.client_type || "web",
      device_id: session.device_id ?? session.hwid ?? null,
      expires_at: nextExpiresAt,
    });
  } catch (err) {
    // Never log the token or the HWID; the error class is enough.
    console.error("auth-worker: session validation failed:", String(err));
    return json({ ok: false, error: "auth_unavailable" }, 503);
  }
}

// GET /auth/me — Authorization: Bearer <session_token>
// Returns the public profile for a valid session. Tokens/IDs are never logged.
async function handleMe(request: Request, env: Env): Promise<Response> {
  const token = parseBearerToken(request);
  if (token.length === 0) {
    return json({ error: "invalid_or_expired_token" }, 401);
  }

  try {
    const now = nowSeconds();
    const session = await env.DB.prepare(
      "SELECT ds_id, tg_id, mc_nickname, expires_at FROM sessions " +
        "WHERE token = ? AND is_valid = 1 AND expires_at > ?"
    )
      .bind(token, now)
      .first<MeRow>();

    if (!session) {
      return json({ error: "invalid_or_expired_token" }, 401);
    }

    return json({
      nickname: session.mc_nickname,
      ds_id: session.ds_id ?? null,
      tg_id: session.tg_id ?? null,
      expires_at: Number(session.expires_at),
    });
  } catch (err) {
    // Never log the token or the returned IDs.
    console.error("auth-worker: me lookup failed:", String(err));
    return json({ error: "auth_unavailable" }, 503);
  }
}

// POST /auth/logout — Authorization: Bearer <session_token>
// Revokes ONLY the presented token: the same player's other sessions (e.g. the
// launcher) stay signed in. Use /auth/sessions/revoke-all to end them all.
async function handleLogout(request: Request, env: Env): Promise<Response> {
  const token = parseBearerToken(request);
  if (token.length === 0) {
    return json({ ok: false, error: "invalid_or_missing_token" }, 401);
  }

  try {
    await env.DB.prepare(
      "UPDATE sessions SET is_valid = 0 WHERE token = ?"
    )
      .bind(token)
      .run();
    return ok();
  } catch (err) {
    // Never log the token itself.
    console.error("auth-worker: logout failed:", String(err));
    return json({ ok: false, error: "auth_unavailable" }, 503);
  }
}

// Resolves the player behind an active session token. Returns null when the
// token is missing, revoked or expired.
async function findActiveSession(
  env: Env,
  token: string
): Promise<{ mc_nickname: string } | null> {
  const now = nowSeconds();
  return env.DB.prepare(
    "SELECT mc_nickname FROM sessions WHERE token = ? AND is_valid = 1 AND expires_at > ?"
  )
    .bind(token, now)
    .first<{ mc_nickname: string }>();
}

// GET /auth/sessions/list — Authorization: Bearer <session_token>
// Returns the player's active sessions. The raw token is never part of the
// answer: clients identify a row by `session_id`.
async function handleSessionsList(
  request: Request,
  env: Env
): Promise<Response> {
  const token = parseBearerToken(request);
  if (token.length === 0) {
    return json({ ok: false, error: "invalid_or_missing_token" }, 401);
  }

  try {
    if ((await getSessionSchema(env)) !== "v2") {
      // Old schema: the migration has not been applied yet.
      return json({ ok: false, error: "sessions_unavailable" }, 503);
    }

    const current = await findActiveSession(env, token);
    if (!current) {
      return json({ ok: false, error: "invalid_or_expired_token" }, 401);
    }

    const now = nowSeconds();
    const result = await env.DB.prepare(
      "SELECT session_id, client_type, device_id, last_active_at, ip_hash, " +
        "created_at, expires_at, token = ? AS is_current " +
        "FROM sessions WHERE mc_nickname = ? AND is_valid = 1 AND expires_at > ? " +
        "ORDER BY COALESCE(last_active_at, created_at) DESC, created_at DESC"
    )
      .bind(token, current.mc_nickname, now)
      .all<SessionListRow>();

    const sessions = (result.results ?? []).map((row) => ({
      id: row.session_id,
      session_id: row.session_id,
      client_type: row.client_type || "web",
      device_id: row.device_id ?? null,
      last_active_at:
        row.last_active_at !== null && row.last_active_at !== undefined
          ? Number(row.last_active_at)
          : Number(row.created_at),
      ip_hash: row.ip_hash ?? null,
      created_at: Number(row.created_at),
      expires_at: Number(row.expires_at),
      is_current: Number(row.is_current) === 1,
    }));

    return ok({ sessions });
  } catch (err) {
    // Never log tokens or row contents.
    console.error("auth-worker: sessions list failed:", String(err));
    return json({ ok: false, error: "auth_unavailable" }, 503);
  }
}

// POST /auth/sessions/revoke — Authorization: Bearer <session_token>
// body: {session_id}. Revokes one session of the same player (idempotent).
async function handleSessionsRevoke(
  request: Request,
  env: Env
): Promise<Response> {
  const token = parseBearerToken(request);
  if (token.length === 0) {
    return json({ ok: false, error: "invalid_or_missing_token" }, 401);
  }

  const body = await readJsonBody(request);
  if (!body) return fail("invalid_json", 400);

  const rawId = body.session_id ?? body.id;
  const sessionId =
    typeof rawId === "string" && /^[A-Za-z0-9_-]{6,64}$/.test(rawId.trim())
      ? rawId.trim()
      : "";
  if (sessionId.length === 0) return fail("invalid_request");

  try {
    if ((await getSessionSchema(env)) !== "v2") {
      return json({ ok: false, error: "sessions_unavailable" }, 503);
    }

    const current = await findActiveSession(env, token);
    if (!current) {
      return json({ ok: false, error: "invalid_or_expired_token" }, 401);
    }

    // The nickname in the WHERE clause prevents revoking somebody else's row.
    const result = await env.DB.prepare(
      "UPDATE sessions SET is_valid = 0 " +
        "WHERE mc_nickname = ? AND session_id = ? AND is_valid = 1"
    )
      .bind(current.mc_nickname, sessionId)
      .run();

    return ok({ revoked_count: Number(result.meta.changes ?? 0) });
  } catch (err) {
    console.error("auth-worker: session revoke failed:", String(err));
    return json({ ok: false, error: "auth_unavailable" }, 503);
  }
}

// POST /auth/sessions/revoke-all — Authorization: Bearer <session_token>
// Revokes every active session of the player, including the current one.
async function handleSessionsRevokeAll(
  request: Request,
  env: Env
): Promise<Response> {
  const token = parseBearerToken(request);
  if (token.length === 0) {
    return json({ ok: false, error: "invalid_or_missing_token" }, 401);
  }

  try {
    const current = await findActiveSession(env, token);
    if (!current) {
      return json({ ok: false, error: "invalid_or_expired_token" }, 401);
    }

    // Same base columns on both schema versions: works before migration 004.
    const result = await env.DB.prepare(
      "UPDATE sessions SET is_valid = 0 WHERE mc_nickname = ? AND is_valid = 1"
    )
      .bind(current.mc_nickname)
      .run();

    return ok({ revoked_count: Number(result.meta.changes ?? 0) });
  } catch (err) {
    console.error("auth-worker: session revoke-all failed:", String(err));
    return json({ ok: false, error: "auth_unavailable" }, 503);
  }
}

// POST /admin/ban — body: {mc_nickname, admin_key}
// GET /api/news — public news feed, pinned items first, newest next.
// Читает схему News Sync; алиасы сохраняют старый формат ответа для сайта.
async function handleNews(env: Env): Promise<Response> {
  try {
    const result = await env.DB.prepare(
      "SELECT id, title, body, image_url, author, " +
        "date AS published_at, pinned AS is_pinned " +
        "FROM news ORDER BY pinned DESC, date DESC LIMIT 50"
    ).all<NewsRow>();
    return json(result.results ?? []);
  } catch (err) {
    // Never log row contents; only the error class.
    console.error("auth-worker: news query failed:", String(err));
    return json({ error: "news_unavailable" }, 503);
  }
}

async function handleBan(request: Request, env: Env): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body) return fail("invalid_json", 400);
  if (!adminAuthorized(body.admin_key, env)) return fail("unauthorized", 401);

  const { mc_nickname } = body;
  if (typeof mc_nickname !== "string" || !NICKNAME_RE.test(mc_nickname)) {
    return fail("invalid_nickname");
  }

  const result = await env.DB.prepare(
    "UPDATE players SET is_banned = 1 WHERE mc_nickname = ?"
  )
    .bind(mc_nickname)
    .run();
  if (!result.meta.changes) return fail("player_not_found", 404);

  return ok();
}

// POST /admin/unban — body: {mc_nickname, admin_key}
async function handleUnban(request: Request, env: Env): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body) return fail("invalid_json", 400);
  if (!adminAuthorized(body.admin_key, env)) return fail("unauthorized", 401);

  const { mc_nickname } = body;
  if (typeof mc_nickname !== "string" || !NICKNAME_RE.test(mc_nickname)) {
    return fail("invalid_nickname");
  }

  const result = await env.DB.prepare(
    "UPDATE players SET is_banned = 0 WHERE mc_nickname = ?"
  )
    .bind(mc_nickname)
    .run();
  if (!result.meta.changes) return fail("player_not_found", 404);

  return ok();
}

// POST /admin/link — body: {mc_nickname, tg_id?, ds_id?, admin_key}
async function handleLink(request: Request, env: Env): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body) return fail("invalid_json", 400);
  if (!adminAuthorized(body.admin_key, env)) return fail("unauthorized", 401);

  const { mc_nickname, tg_id, ds_id } = body;
  if (typeof mc_nickname !== "string" || !NICKNAME_RE.test(mc_nickname)) {
    return fail("invalid_nickname");
  }

  const hasTg = tg_id !== undefined && tg_id !== null && String(tg_id).length > 0;
  const hasDs = ds_id !== undefined && ds_id !== null && String(ds_id).length > 0;
  if (!hasTg && !hasDs) return fail("invalid_request");

  // Snowflake IDs are handled strictly as numeric strings (no Number()).
  const tgStr = hasTg ? String(tg_id) : null;
  const dsStr = hasDs ? String(ds_id) : null;
  if ((tgStr !== null && !NUMERIC_ID_RE.test(tgStr)) || (dsStr !== null && !NUMERIC_ID_RE.test(dsStr))) {
    return fail("invalid_request");
  }

  // Build a dynamic but fully parameterized UPDATE statement.
  const sets: string[] = [];
  const binds: unknown[] = [];
  if (hasTg) {
    sets.push("tg_id = ?");
    binds.push(tgStr);
  }
  if (hasDs) {
    sets.push("ds_id = ?");
    binds.push(dsStr);
  }
  binds.push(mc_nickname);

  const result = await env.DB.prepare(
    `UPDATE players SET ${sets.join(", ")} WHERE mc_nickname = ?`
  )
    .bind(...binds)
    .run();
  if (!result.meta.changes) return fail("player_not_found", 404);

  return ok();
}

// GET /admin/info?mc_nickname=X (admin_key via query param or x-admin-key header)
async function handleInfo(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const adminKey =
    url.searchParams.get("admin_key") || request.headers.get("x-admin-key");
  if (!adminAuthorized(adminKey, env)) return fail("unauthorized", 401);

  const mcNickname = url.searchParams.get("mc_nickname");
  if (typeof mcNickname !== "string" || !NICKNAME_RE.test(mcNickname)) {
    return fail("invalid_nickname");
  }

  const player = await env.DB.prepare(
    "SELECT mc_nickname, tg_id, ds_id, is_banned, created_at FROM players WHERE mc_nickname = ?"
  )
    .bind(mcNickname)
    .first<PlayerRow>();
  if (!player) return fail("player_not_found", 404);

  const devicesResult = await env.DB.prepare(
    "SELECT mc_nickname, hwid, trusted, last_seen FROM devices WHERE mc_nickname = ?"
  )
    .bind(mcNickname)
    .all<DeviceRow>();

  return ok({ player, devices: devicesResult.results });
}

async function dispatch(
  path: string,
  request: Request,
  env: Env
): Promise<Response> {
  switch (path) {
    case "/auth/request-otp":
      return await handleRequestOTP(request, env);
    case "/auth/confirm-otp":
      return await handleConfirmOTP(request, env);
    case "/auth/register-device":
      return await handleRegisterDevice(request, env);
    case "/auth/links":
      return await handleLinks(request, env);
    case "/auth/request-otp-discord":
      return await handleRequestOtpDiscord(request, env);
    case "/auth/validate":
      return await handleValidate(request, env);
    case "/auth/me":
      return await handleMe(request, env);
    case "/auth/logout":
      return await handleLogout(request, env);
    case "/auth/sessions/list":
      return await handleSessionsList(request, env);
    case "/auth/sessions/revoke":
      return await handleSessionsRevoke(request, env);
    case "/auth/sessions/revoke-all":
      return await handleSessionsRevokeAll(request, env);
    case "/api/news":
      return await handleNews(env);
    case "/admin/ban":
      return await handleBan(request, env);
    case "/admin/unban":
      return await handleUnban(request, env);
    case "/admin/link":
      return await handleLink(request, env);
    case "/admin/info":
      return await handleInfo(request, env);
    default:
      return json({ error: "not_found" }, 404);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const cors = corsHeaders(request);

    // CORS preflight: answer before method/path checks so every POST route
    // works from both site hosts.
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    const allowedMethod = ROUTES[path];
    if (!allowedMethod) {
      return withCors(json({ error: "not_found" }, 404), cors);
    }
    if (request.method !== allowedMethod) {
      return withCors(json({ error: "method_not_allowed" }, 405), cors);
    }

    try {
      return withCors(await dispatch(path, request, env), cors);
    } catch (err) {
      // Log the error class only — never SQL details, tokens or bodies.
      console.error("auth-worker error on", path, ":", String(err));
      return withCors(fail("internal_error", 500), cors);
    }
  },
};
