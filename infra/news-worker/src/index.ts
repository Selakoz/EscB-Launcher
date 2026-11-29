import { Hono } from "hono";
import { cors } from "hono/cors";
import { v4 as uuidv4 } from "uuid";

export interface Env {
  /** D1 database `escapebook-db`. */
  DB: D1Database;
  /** R2 bucket `news-media`. */
  NEWS_MEDIA: R2Bucket;
  /** Shared secret for `x-bridge-secret`. */
  BRIDGE_SECRET: string;
  /** Public base URL of the `news-media` bucket (r2.dev or custom domain). */
  R2_PUBLIC_URL?: string;
}

type NewsSource = "discord" | "telegram" | "manual";
type CommentSource = "discord" | "telegram";

interface IngestMedia {
  url: string;
  size?: number;
  type?: string;
}

interface NewsRow {
  id: string;
  date: number;
  title: string;
  excerpt: string;
  body: string;
  image_url: string | null;
  author: string;
  tags: string;
  pinned: number;
  source: NewsSource;
  discord_message_id: string | null;
  telegram_message_id: string | null;
}

interface CommentRow {
  id: string;
  news_id: string;
  author: string;
  text: string;
  date: number;
  source: CommentSource;
  thread_id: string | null;
}

interface ParsedIngest {
  source: NewsSource;
  discordMessageId: string | null;
  telegramMessageId: string | null;
  author: string;
  text: string;
  media: IngestMedia | null;
}

interface ParsedComment {
  source: CommentSource;
  author: string;
  text: string;
  threadId: string | null;
}

const app = new Hono<{ Bindings: Env }>();

/** media.size больше 5 МБ -> медиа игнорируется. */
const MAX_MEDIA_BYTES = 5 * 1024 * 1024;
const TITLE_MAX = 100;
const EXCERPT_MAX = 300;
const DEFAULT_AUTHOR = "Администрация";

/** Ровно как в ТЗ: теги — `#слово`, регистр не важен. */
const TAG_RE = /(#[a-zA-Zа-яА-ЯёЁ0-9_]+)/gi;

const CONTENT_TYPE_EXT: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/avif": ".avif",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "application/pdf": ".pdf",
};

app.use(
  "/api/*",
  cors({
    origin: "*",
    allowMethods: ["GET", "POST", "OPTIONS"],
    allowHeaders: ["Content-Type", "x-bridge-secret"],
    maxAge: 86400,
  })
);

app.get("/health", (c) => c.json({ ok: true, service: "escapebook-news" }));

/**
 * POST /api/news/ingest
 * Заголовок: x-bridge-secret
 * Тело: { source, discord_message_id?, telegram_message_id?, author, text, media? }
 */
app.post("/api/news/ingest", async (c) => {
  if (!isBridgeAuthorized(c.env, c.req.header("x-bridge-secret"))) {
    return c.json({ ok: false, error: "unauthorized" }, 401);
  }

  const raw = await readJson(c.req.raw);
  if (raw === undefined) {
    return c.json({ ok: false, error: "invalid_json" }, 400);
  }

  const parsed = parseIngest(raw);
  if (!parsed.ok) {
    return c.json({ ok: false, error: parsed.error }, 400);
  }
  const payload = parsed.value;

  try {
    const duplicateId = await findDuplicate(
      c.env.DB,
      payload.discordMessageId,
      payload.telegramMessageId
    );
    if (duplicateId !== null) {
      return c.json({ ok: true, skipped: true });
    }

    const tags = parseTags(payload.text);
    const imageUrl = await storeMedia(c.env, payload.media);
    const id = uuidv4();
    const date = nowSeconds();

    await c.env.DB.prepare(
      "INSERT INTO news (" +
        "id, date, title, excerpt, body, image_url, author, tags, pinned, source, " +
        "discord_message_id, telegram_message_id" +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
      .bind(
        id,
        date,
        truncate(payload.text, TITLE_MAX),
        truncate(payload.text, EXCERPT_MAX),
        payload.text,
        imageUrl,
        payload.author,
        JSON.stringify(tags),
        0,
        payload.source,
        payload.discordMessageId,
        payload.telegramMessageId
      )
      .run();

    return c.json({ ok: true, news_id: id });
  } catch (err) {
    // Two bots can race on the same message id: the UNIQUE index wins.
    if (isUniqueViolation(err)) {
      return c.json({ ok: true, skipped: true });
    }
    console.error("news-worker: ingest failed:", String(err));
    return c.json({ ok: false, error: "ingest_failed" }, 500);
  }
});

/**
 * POST /api/news/:id/comments
 * Заголовок: x-bridge-secret
 * Тело: { source, author, text, thread_id? }
 */
app.post("/api/news/:id/comments", async (c) => {
  if (!isBridgeAuthorized(c.env, c.req.header("x-bridge-secret"))) {
    return c.json({ ok: false, error: "unauthorized" }, 401);
  }

  const newsId = c.req.param("id");
  const raw = await readJson(c.req.raw);
  if (raw === undefined) {
    return c.json({ ok: false, error: "invalid_json" }, 400);
  }

  const parsed = parseComment(raw);
  if (!parsed.ok) {
    return c.json({ ok: false, error: parsed.error }, 400);
  }
  const payload = parsed.value;

  try {
    const news = await c.env.DB.prepare(
      "SELECT id, title, discord_message_id FROM news WHERE id = ?"
    )
      .bind(newsId)
      .first<{ id: string; title: string; discord_message_id: string | null }>();

    if (!news) {
      return c.json({ ok: false, error: "news_not_found" }, 404);
    }

    const id = uuidv4();
    const date = nowSeconds();

    await c.env.DB.prepare(
      "INSERT INTO news_comments (id, news_id, author, text, date, source, thread_id) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
      .bind(
        id,
        newsId,
        payload.author,
        payload.text,
        date,
        payload.source,
        payload.threadId
      )
      .run();

    const response: Record<string, unknown> = { ok: true, comment_id: id };

    // Для Discord без готового thread вызывающая сторона (бот) должна создать
    // ветку с русским названием «Комментарии: <название новости>».
    if (payload.source === "discord" && payload.threadId === null) {
      const existingThread = await c.env.DB.prepare(
        "SELECT thread_id FROM news_comments " +
          "WHERE news_id = ? AND thread_id IS NOT NULL LIMIT 1"
      )
        .bind(newsId)
        .first<{ thread_id: string }>();

      if (!existingThread) {
        response.discord_thread = {
          required: true,
          name: `Комментарии: ${news.title}`,
          news_id: newsId,
          discord_message_id: news.discord_message_id,
        };
      }
    }

    return c.json(response);
  } catch (err) {
    console.error("news-worker: comment insert failed:", String(err));
    return c.json({ ok: false, error: "comment_failed" }, 500);
  }
});

/** GET /api/news — закреплённые сверху, затем по дате (новые первыми). */
app.get("/api/news", async (c) => {
  try {
    const result = await c.env.DB.prepare(
      "SELECT * FROM news ORDER BY pinned DESC, date DESC"
    ).all<NewsRow>();

    return c.json({ items: (result.results ?? []).map(serializeNews) });
  } catch (err) {
    console.error("news-worker: news list failed:", String(err));
    return c.json({ ok: false, error: "news_unavailable" }, 503);
  }
});

/** GET /api/news/:id — новость вместе с комментариями (по возрастанию даты). */
app.get("/api/news/:id", async (c) => {
  const newsId = c.req.param("id");

  try {
    const news = await c.env.DB.prepare("SELECT * FROM news WHERE id = ?")
      .bind(newsId)
      .first<NewsRow>();

    if (!news) {
      return c.json({ ok: false, error: "news_not_found" }, 404);
    }

    const comments = await c.env.DB.prepare(
      "SELECT * FROM news_comments WHERE news_id = ? ORDER BY date ASC"
    )
      .bind(newsId)
      .all<CommentRow>();

    return c.json({
      ...serializeNews(news),
      comments: comments.results ?? [],
    });
  } catch (err) {
    console.error("news-worker: news detail failed:", String(err));
    return c.json({ ok: false, error: "news_unavailable" }, 503);
  }
});

app.onError((err, c) => {
  console.error("news-worker: unhandled error:", String(err));
  return c.json({ ok: false, error: "internal_error" }, 500);
});

export default app;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

async function readJson(request: Request): Promise<unknown | undefined> {
  try {
    return (await request.json()) as unknown;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBridgeAuthorized(env: Env, provided: string | undefined): boolean {
  const expected = env.BRIDGE_SECRET;
  if (typeof expected !== "string" || expected.length === 0) return false;
  if (typeof provided !== "string" || provided.length === 0) return false;

  // Constant-time comparison: не даём измерить префикс секрета по времени.
  const a = new TextEncoder().encode(provided);
  const b = new TextEncoder().encode(expected);
  if (a.length !== b.length) return false;

  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function parseIngest(
  raw: unknown
): { ok: true; value: ParsedIngest } | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: "invalid_body" };

  const source = raw.source;
  if (source !== "discord" && source !== "telegram" && source !== "manual") {
    return { ok: false, error: "invalid_source" };
  }

  const text = typeof raw.text === "string" ? raw.text.trim() : "";
  if (text.length === 0) return { ok: false, error: "text_required" };

  const author =
    typeof raw.author === "string" && raw.author.trim().length > 0
      ? raw.author.trim()
      : DEFAULT_AUTHOR;

  return {
    ok: true,
    value: {
      source,
      discordMessageId: normalizeMessageId(raw.discord_message_id),
      telegramMessageId: normalizeMessageId(raw.telegram_message_id),
      author,
      text,
      media: parseMedia(raw.media),
    },
  };
}

function parseComment(
  raw: unknown
): { ok: true; value: ParsedComment } | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: "invalid_body" };

  const source = raw.source;
  if (source !== "discord" && source !== "telegram") {
    return { ok: false, error: "invalid_source" };
  }

  const text = typeof raw.text === "string" ? raw.text.trim() : "";
  if (text.length === 0) return { ok: false, error: "text_required" };

  const author =
    typeof raw.author === "string" && raw.author.trim().length > 0
      ? raw.author.trim()
      : DEFAULT_AUTHOR;

  return {
    ok: true,
    value: {
      source,
      author,
      text,
      threadId: normalizeMessageId(raw.thread_id),
    },
  };
}

/** Discord/Telegram ID — строки. Number принимаем только безопасный. */
function normalizeMessageId(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return String(value);
  }
  return null;
}

function parseMedia(raw: unknown): IngestMedia | null {
  if (!isRecord(raw)) return null;

  const url = typeof raw.url === "string" ? raw.url.trim() : "";
  if (url.length === 0) return null;

  const media: IngestMedia = { url };
  if (typeof raw.size === "number" && Number.isFinite(raw.size) && raw.size >= 0) {
    media.size = raw.size;
  }
  if (typeof raw.type === "string" && raw.type.trim().length > 0) {
    media.type = raw.type.trim();
  }
  return media;
}

function parseTags(text: string): string[] {
  const matches = text.match(TAG_RE) ?? [];
  const unique = new Set<string>();
  for (const match of matches) {
    unique.add(match.toLowerCase());
  }
  return Array.from(unique);
}

function truncate(value: string, maxChars: number): string {
  const chars = Array.from(value);
  if (chars.length <= maxChars) return value;
  return chars.slice(0, maxChars).join("");
}

async function findDuplicate(
  db: D1Database,
  discordMessageId: string | null,
  telegramMessageId: string | null
): Promise<string | null> {
  const conditions: string[] = [];
  const bindings: string[] = [];

  if (discordMessageId !== null) {
    conditions.push("discord_message_id = ?");
    bindings.push(discordMessageId);
  }
  if (telegramMessageId !== null) {
    conditions.push("telegram_message_id = ?");
    bindings.push(telegramMessageId);
  }
  if (conditions.length === 0) return null;

  const row = await db
    .prepare(
      `SELECT id FROM news WHERE ${conditions.join(" OR ")} LIMIT 1`
    )
    .bind(...bindings)
    .first<{ id: string }>();

  return row?.id ?? null;
}

async function storeMedia(env: Env, media: IngestMedia | null): Promise<string | null> {
  if (media === null) return null;
  if (media.size !== undefined && media.size > MAX_MEDIA_BYTES) return null;

  const publicBase = (env.R2_PUBLIC_URL ?? "").trim().replace(/\/+$/, "");
  if (publicBase.length === 0) {
    console.warn("news-worker: R2_PUBLIC_URL is not configured; media skipped");
    return null;
  }
  if (!env.NEWS_MEDIA) {
    console.warn("news-worker: NEWS_MEDIA binding is missing; media skipped");
    return null;
  }

  let response: Response;
  try {
    response = await fetch(media.url);
  } catch (err) {
    console.warn("news-worker: media fetch failed:", String(err));
    return null;
  }

  if (!response.ok) {
    console.warn("news-worker: media fetch status", response.status);
    return null;
  }

  const declaredLength = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_MEDIA_BYTES) {
    return null;
  }

  let buffer: ArrayBuffer;
  try {
    buffer = await response.arrayBuffer();
  } catch (err) {
    console.warn("news-worker: media read failed:", String(err));
    return null;
  }

  if (buffer.byteLength === 0 || buffer.byteLength > MAX_MEDIA_BYTES) {
    return null;
  }

  const contentType = normalizeContentType(
    media.type ?? response.headers.get("content-type")
  );
  const key = `${uuidv4()}${extensionFor(contentType, media.url)}`;

  try {
    await env.NEWS_MEDIA.put(key, buffer, {
      httpMetadata: {
        contentType,
        // Ключи — UUID, содержимое никогда не меняется.
        cacheControl: "public, max-age=31536000, immutable",
      },
    });
  } catch (err) {
    console.warn("news-worker: R2 upload failed:", String(err));
    return null;
  }

  return `${publicBase}/${key}`;
}

function normalizeContentType(value: string | null | undefined): string {
  const type = (value ?? "").split(";")[0].trim().toLowerCase();
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(type)
    ? type
    : "application/octet-stream";
}

function extensionFor(contentType: string, url: string): string {
  const mapped = CONTENT_TYPE_EXT[contentType];
  if (mapped !== undefined) return mapped;

  try {
    const pathname = new URL(url).pathname;
    const match = /\.([a-z0-9]{1,8})$/i.exec(pathname);
    if (match) return `.${match[1].toLowerCase()}`;
  } catch {
    // Invalid URL: media fetch would already have failed.
  }
  return "";
}

function isUniqueViolation(err: unknown): boolean {
  return /UNIQUE constraint failed/i.test(String(err));
}

function serializeNews(row: NewsRow): Omit<NewsRow, "tags"> & { tags: string[] } {
  return { ...row, tags: parseTagsFromJson(row.tags) };
}

function parseTagsFromJson(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((tag): tag is string => typeof tag === "string");
  } catch {
    return [];
  }
}
