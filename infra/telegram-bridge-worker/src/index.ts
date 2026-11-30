// EscapeBook telegram-bridge-worker: двусторонний мост Discord <-> Telegram.
//  • Все сообщения из Discord уходят в ОДИН Telegram-чат (TG_CHAT_ID).
//  • Медиа пересылаются как photo/document (TG) и files[0] (Discord).
//  • Reply-треды сохраняются через таблицы message_map_*.
// Токены и содержимое файлов никогда не логируются.

interface Env {
  DB: D1Database;
  TG_WEBHOOK_SECRET: string;
  TG_BOT_TOKEN: string;
  DISCORD_WEBHOOK_URL: string;
  // Optional shared secret for the /bridge/ds-to-tg route.
  BRIDGE_SECRET?: string;
  // Single Telegram group for ALL Discord messages.
  TG_CHAT_ID?: string;
  // Discord REST API (TG -> DS): bot token + target channel.
  DS_BOT_TOKEN?: string;
  DISCORD_CHANNEL_ID?: string;
  // News sync (Discord тред комментариев <-> Telegram пост новости).
  DS_GUILD_ID?: string;
  DS_NEWS_CHANNEL_ID?: string;
  /** Канал публикации новостей (посты). */
  TG_NEWS_CHANNEL_ID?: string;
  /** Группа обсуждения, привязанная к каналу (комментарии). */
  TG_NEWS_DISCUSSION_ID?: string;
}

interface TelegramUser {
  id?: number;
  username?: string;
  first_name?: string;
  is_bot?: boolean;
}

interface TelegramFileMeta {
  file_id?: string;
  file_size?: number;
}

interface TelegramMessage {
  message_id?: number;
  from?: TelegramUser;
  /** Канал/группа, от имени которой отправлено сообщение (автопересылки). */
  sender_chat?: { id?: number; title?: string };
  text?: string;
  caption?: string;
  chat?: { id?: number; type?: string };
  reply_to_message?: ForwardedMessageRef;
  /** Пост канала, автоматически пересланный в привязанную группу обсуждения. */
  is_automatic_forward?: boolean;
  forward_origin?: { message_id?: number; chat?: { id?: number } };
  /** Устаревшее поле: Bot API 7+ отдаёт forward_origin. */
  forward_from_message_id?: number;
  photo?: TelegramFileMeta[];
  document?: TelegramFileMeta;
  video?: TelegramFileMeta;
  audio?: TelegramFileMeta;
  voice?: TelegramFileMeta;
  animation?: TelegramFileMeta;
}

/**
 * Ссылка на исходное сообщение у пересланной/авто-пересланной копии.
 *
 * В привязанной группе обсуждения копия поста канала имеет СВОЙ message_id,
 * а id оригинала лежит в forward_origin.message_id (Bot API 7+) либо в
 * устаревшем forward_from_message_id. Без этой проверки ответ на копию
 * не находится в news_threads.
 */
interface ForwardedMessageRef {
  message_id?: number;
  is_automatic_forward?: boolean;
  forward_origin?: { message_id?: number; chat?: { id?: number } };
  forward_from_message_id?: number;
}

interface TelegramUpdate {
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  /** Пост в канале (новостной канал) приходит отдельным типом. */
  channel_post?: TelegramMessage;
}

interface DiscordAttachmentPayload {
  url?: string;
  filename?: string;
  content_type?: string;
}

const WEBHOOK_PATH = "/telegram/webhook";
const BRIDGE_PATH = "/bridge/ds-to-tg";
const NEWS_INGEST_PATH = "/bridge/news-ingest";
const NEWS_PUBLISH_PATH = "/bridge/news-publish";
const THREAD_COMMENT_PATH = "/bridge/discord-thread-comment";

// Русские строки интерфейса — менять только вместе с ТЗ.
const NEWS_THREAD_PREFIX = "💬 Обсуждение: ";
// Приветствие в группе обсуждения. В самом посте канала НЕТ inline-кнопок:
// любая своя клавиатура ломает нативную кнопку Telegram «Комментировать».
const NEWS_WELCOME_TEXT =
  "Комментарии под постом синхронизированы между Discord и Telegram.\n\n" +
  "Будьте уважительными и не нарушайте правила общения.";

// Пауза перед приветствием: Telegram создаёт автопересылку поста в группу
// обсуждения асинхронно, поэтому без неё приветствие оказывается выше поста.
const WELCOME_DELAY_MS = 2000;
const WELCOME_POLL_MS = 500;
// Потолок ожидания: дольше держать HTTP-запрос news-publish нельзя
// (HF-listener ждёт ответ 15 секунд).
const WELCOME_MAX_WAIT_MS = 5000;

const NEWS_THREAD_TITLE_MAX = 50;
const NEWS_TITLE_MAX = 100;
const NEWS_EXCERPT_MAX = 300;
const DEFAULT_NEWS_AUTHOR = "Администрация";
const THREAD_AUTO_ARCHIVE_SECONDS = 10080;
const THREAD_AUTO_ARCHIVE_FALLBACK = 1440;

const TG_API_BASE = "https://api.telegram.org";
const TG_FILE_BASE = "https://api.telegram.org/file";
const DISCORD_API_BASE = "https://discord.com/api/v10";

const MAX_TG_FILE_BYTES = 50 * 1024 * 1024; // лимит Telegram Bot API
const MAX_DISCORD_FILE_BYTES = 25 * 1024 * 1024; // лимит загрузки Discord
const MAX_TG_TEXT = 4096;
const MAX_DISCORD_TEXT = 2000;
const MAX_CAPTION = 1024;

// Значение по умолчанию: считается «не настроено», пока не заменено.
const TG_CHAT_ID_PLACEHOLDER = "YOUR_FALLBACK_CHAT_ID";

function getChatId(value: string | undefined): string {
  const chatId = typeof value === "string" ? value.trim() : "";
  return chatId.length === 0 || chatId === TG_CHAT_ID_PLACEHOLDER ? "" : chatId;
}

/**
 * id исходного сообщения у пересланной/авто-пересланной копии.
 * Bot API 7+ кладёт его в forward_origin.message_id, а forward_from_message_id
 * остаётся устаревшим дублем (Telegram всё ещё присылает его в некоторых
 * апдейтах) — проверяем оба, чтобы ответ на копию не терялся.
 */
function forwardedOriginId(
  message: ForwardedMessageRef | null | undefined
): number | null {
  const origin = message?.forward_origin?.message_id;
  if (typeof origin === "number") return origin;

  const legacy = message?.forward_from_message_id;
  if (typeof legacy === "number") return legacy;

  return null;
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

// Telegram MarkdownV2: экранируем полный набор спецсимволов.
// Legacy parse_mode "Markdown" не поддерживает escape для "." "!" "(" ")" и др.,
// поэтому используется MarkdownV2 — синтаксис **bold** в нём работает так же.
function escapeTelegramMarkdown(value: string): string {
  return value.replace(/([_*\[\]()~`>#+\-=|{}.!\\])/g, "\\$1");
}

// Discord Markdown: экранируем спецсимволы, чтобы имена не ломали разметку.
function escapeMarkdown(value: string): string {
  return value.replace(/([*_~`\[\]()>#+\-=|{}.!])/g, "\\$1");
}

// ------------------------------------------------------------ Telegram API

// Разбор ошибок API без утечки секретов (только description/message).
async function readTelegramDescription(response: Response): Promise<string> {
  try {
    const data = (await response.json()) as { description?: string };
    return typeof data.description === "string" ? data.description : "";
  } catch {
    return "";
  }
}

async function readDiscordDescription(response: Response): Promise<string> {
  try {
    const data = (await response.json()) as { message?: string };
    return typeof data.message === "string" ? data.message : "";
  } catch {
    return "";
  }
}

async function sendTelegramText(
  env: Env,
  chatId: string,
  text: string,
  replyToMessageId?: string
): Promise<string | null> {
  const token = env.TG_BOT_TOKEN;
  if (typeof token !== "string" || token.length === 0) {
    console.error("tg-bridge: TG_BOT_TOKEN is not configured");
    return null;
  }

  try {
    const body: Record<string, unknown> = {
      chat_id: chatId,
      text: text.substring(0, MAX_TG_TEXT),
      parse_mode: "MarkdownV2",
    };
    if (replyToMessageId) {
      const replyId = Number(replyToMessageId);
      if (Number.isSafeInteger(replyId)) body.reply_to_message_id = replyId;
    }

    const response = await fetch(`${TG_API_BASE}/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const description = await readTelegramDescription(response);
      console.error(
        "tg-bridge: telegram sendMessage failed:",
        response.status,
        description
      );
      return null;
    }

    const data = (await response.json()) as { result?: { message_id?: number } };
    return data.result?.message_id ? String(data.result.message_id) : null;
  } catch (err) {
    console.error("tg-bridge: telegram sendMessage failed:", String(err));
    return null;
  }
}

function isImageAttachment(attachment: DiscordAttachmentPayload): boolean {
  const contentType = (attachment.content_type || "").toLowerCase();
  if (contentType.startsWith("image/")) return true;

  const name = (attachment.filename || "").toLowerCase();
  return /\.(png|jpe?g|gif|webp)$/.test(name);
}

async function sendTelegramMedia(
  env: Env,
  chatId: string,
  attachment: DiscordAttachmentPayload,
  caption: string | undefined,
  replyToMessageId?: string
): Promise<string | null> {
  const token = env.TG_BOT_TOKEN;
  if (typeof token !== "string" || token.length === 0) return null;

  const url = attachment.url;
  if (typeof url !== "string" || url.length === 0) return null;

  try {
    const fileResponse = await fetch(url);
    if (!fileResponse.ok) {
      console.error("tg-bridge: attachment download failed", fileResponse.status);
      return null;
    }

    const buffer = await fileResponse.arrayBuffer();
    if (buffer.byteLength > MAX_TG_FILE_BYTES) {
      console.warn("tg-bridge: attachment skipped (> 50 MB)");
      return null;
    }

    const isPhoto = isImageAttachment(attachment);
    const method = isPhoto ? "sendPhoto" : "sendDocument";
    const field = isPhoto ? "photo" : "document";
    const filename =
      attachment.filename || (isPhoto ? "photo.jpg" : "file.bin");

    const form = new FormData();
    form.append("chat_id", chatId);
    if (caption && caption.trim().length > 0) {
      form.append("caption", caption.substring(0, MAX_CAPTION));
      form.append("parse_mode", "MarkdownV2");
    }
    if (replyToMessageId) {
      const replyId = Number(replyToMessageId);
      if (Number.isSafeInteger(replyId)) {
        form.append("reply_to_message_id", String(replyId));
      }
    }
    form.append(
      field,
      new File([buffer], filename, {
        type: attachment.content_type || "application/octet-stream",
      }),
      filename
    );

    const response = await fetch(`${TG_API_BASE}/bot${token}/${method}`, {
      method: "POST",
      body: form,
    });

    if (!response.ok) {
      const description = await readTelegramDescription(response);
      console.error(
        `tg-bridge: telegram ${method} failed:`,
        response.status,
        description
      );
      return null;
    }

    const data = (await response.json()) as { result?: { message_id?: number } };
    return data.result?.message_id ? String(data.result.message_id) : null;
  } catch (err) {
    console.error("tg-bridge: telegram media send failed:", String(err));
    return null;
  }
}

// ------------------------------------------------------------- Discord API

async function sendDiscordText(
  env: Env,
  content: string,
  referenceMessageId?: string
): Promise<string | null> {
  const channelId = env.DISCORD_CHANNEL_ID;

  if (typeof channelId !== "string" || channelId.length === 0) {
    console.error("tg-bridge: DISCORD_CHANNEL_ID is not configured");
    return null;
  }

  return sendDiscordMessageTo(env, channelId, content, referenceMessageId);
}

/** Отправка в произвольный канал/тред (новости используют свой канал). */
async function sendDiscordMessageTo(
  env: Env,
  channelId: string,
  content: string,
  referenceMessageId?: string
): Promise<string | null> {
  const token = env.DS_BOT_TOKEN;

  if (typeof token !== "string" || token.length === 0) {
    console.error("tg-bridge: DS_BOT_TOKEN is not configured");
    return null;
  }

  try {
    const payload: Record<string, unknown> = {
      content: content.substring(0, MAX_DISCORD_TEXT),
    };
    if (referenceMessageId) {
      payload.message_reference = { message_id: referenceMessageId };
    }

    const response = await fetch(
      `${DISCORD_API_BASE}/channels/${channelId}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bot ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      }
    );

    if (!response.ok) {
      const description = await readDiscordDescription(response);
      console.error(
        "tg-bridge: discord message failed:",
        response.status,
        description
      );
      return null;
    }

    const data = (await response.json()) as { id?: string };
    return typeof data.id === "string" ? data.id : null;
  } catch (err) {
    console.error("tg-bridge: discord message failed:", String(err));
    return null;
  }
}

function extractTelegramFileId(message: TelegramMessage): string | null {
  if (Array.isArray(message.photo) && message.photo.length > 0) {
    const largest = message.photo[message.photo.length - 1];
    if (largest?.file_id) return largest.file_id;
  }

  const candidates: Array<TelegramFileMeta | undefined> = [
    message.document,
    message.video,
    message.audio,
    message.voice,
    message.animation,
  ];

  for (const candidate of candidates) {
    if (candidate?.file_id) return candidate.file_id;
  }

  return null;
}

async function sendDiscordMedia(
  env: Env,
  content: string,
  fileId: string,
  referenceMessageId?: string
): Promise<string | null> {
  const channelId = env.DISCORD_CHANNEL_ID;

  if (typeof channelId !== "string" || channelId.length === 0) {
    console.error("tg-bridge: DISCORD_CHANNEL_ID is not configured");
    return null;
  }

  return sendDiscordMediaTo(env, channelId, content, fileId, referenceMessageId);
}

/** Медиа в произвольный канал/тред. */
async function sendDiscordMediaTo(
  env: Env,
  channelId: string,
  content: string,
  fileId: string,
  referenceMessageId?: string
): Promise<string | null> {
  const token = env.DS_BOT_TOKEN;
  const tgToken = env.TG_BOT_TOKEN;

  if (typeof token !== "string" || token.length === 0 ||
      typeof tgToken !== "string" || tgToken.length === 0) {
    console.error("tg-bridge: Discord/Telegram token is not configured");
    return null;
  }

  try {
    // 1. getFile -> file_path + size
    const metaResponse = await fetch(
      `${TG_API_BASE}/bot${tgToken}/getFile?file_id=${encodeURIComponent(fileId)}`
    );
    if (!metaResponse.ok) {
      console.error("tg-bridge: telegram getFile returned", metaResponse.status);
      return null;
    }

    const meta = (await metaResponse.json()) as {
      result?: { file_path?: string; file_size?: number };
    };
    const filePath = meta.result?.file_path;
    const fileSize = meta.result?.file_size;

    if (typeof filePath !== "string" || filePath.length === 0) {
      console.error("tg-bridge: telegram getFile has no file_path");
      return null;
    }
    if (typeof fileSize === "number" && fileSize > MAX_DISCORD_FILE_BYTES) {
      console.warn("tg-bridge: telegram file skipped (> 25 MB)");
      return null;
    }

    // 2. download
    const fileResponse = await fetch(`${TG_FILE_BASE}/bot${tgToken}/${filePath}`);
    if (!fileResponse.ok) {
      console.error("tg-bridge: telegram file download returned", fileResponse.status);
      return null;
    }

    const bytes = await fileResponse.arrayBuffer();
    if (bytes.byteLength > MAX_DISCORD_FILE_BYTES) {
      console.warn("tg-bridge: telegram file skipped (> 25 MB)");
      return null;
    }

    // 3. multipart upload to Discord
    const filename = filePath.split("/").pop() || "file";

    const payload: Record<string, unknown> = {
      content: content.substring(0, MAX_DISCORD_TEXT),
    };
    if (referenceMessageId) {
      payload.message_reference = { message_id: referenceMessageId };
    }

    const form = new FormData();
    form.append("payload_json", JSON.stringify(payload));
    form.append("files[0]", new File([bytes], filename), filename);

    const response = await fetch(
      `${DISCORD_API_BASE}/channels/${channelId}/messages`,
      {
        method: "POST",
        headers: { Authorization: `Bot ${token}` },
        body: form,
      }
    );

    if (!response.ok) {
      const description = await readDiscordDescription(response);
      console.error(
        "tg-bridge: discord media message failed:",
        response.status,
        description
      );
      return null;
    }

    const data = (await response.json()) as { id?: string };
    return typeof data.id === "string" ? data.id : null;
  } catch (err) {
    console.error("tg-bridge: discord media send failed:", String(err));
    return null;
  }
}

// ---------------------------------------------------------------- TG -> DS

// POST /telegram/webhook — Telegram update -> Discord channel (REST API).
async function handleWebhook(request: Request, env: Env): Promise<Response> {
  const secretToken = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  if (
    typeof env.TG_WEBHOOK_SECRET !== "string" ||
    env.TG_WEBHOOK_SECRET.length === 0 ||
    secretToken !== env.TG_WEBHOOK_SECRET
  ) {
    return json({ ok: false, reason: "unauthorized" }, 401);
  }

  let update: TelegramUpdate;
  try {
    update = (await request.json()) as TelegramUpdate;
    if (typeof update !== "object" || update === null) {
      return json({ ok: false, reason: "invalid_json" }, 400);
    }
  } catch {
    return json({ ok: false, reason: "invalid_json" }, 400);
  }

  const newsChatId = (env.TG_NEWS_CHANNEL_ID ?? "").trim();
  // Группа обсуждения задаётся отдельно; без неё комментарии идут в канал.
  const explicitDiscussionId = (env.TG_NEWS_DISCUSSION_ID ?? "").trim();

  // Пост в канале новостей: только новость. В основной чат он НЕ пересылается.
  if (update.channel_post) {
    const post = update.channel_post;
    if (post.from?.is_bot) {
      return json({ ok: true, ignored: "bot_message" });
    }
    if (newsChatId.length === 0 || String(post.chat?.id ?? "") !== newsChatId) {
      return json({ ok: true, ignored: "unknown_channel" });
    }
    const result = await ingestFromTelegramPost(env, post);
    return json({ ok: true, routed: "news_post", ...result });
  }

  const message = update.message || update.edited_message;
  if (!message) {
    return json({ ok: true, skipped: true });
  }

  // Автопересылка поста канала приходит от GroupAnonymousBot (is_bot = true),
  // поэтому обычная защита от ботов её бы выбросила — и карта копий никогда
  // не заполнялась. Это не наш бот и не эхо, исключение безопасно.
  const isAutoForward = message.is_automatic_forward === true;

  // Part A: никогда не реагируем на сообщения ботов (защита от цикла
  // Telegram -> Discord -> Telegram).
  if (message.from?.is_bot && !isAutoForward) {
    if (String(message.chat?.id ?? "") === explicitDiscussionId) {
      console.log(
        "[TG Webhook] ignored bot message in discussion",
        JSON.stringify({
          from_id: message.from?.id ?? null,
          auto_forward: isAutoForward,
        })
      );
    }
    return json({ ok: true, ignored: "bot_message" });
  }

  const chatId = String(message.chat?.id ?? "");
  const inNewsChat = newsChatId.length > 0 && chatId === newsChatId;
  const inDiscussion =
    explicitDiscussionId.length > 0 && chatId === explicitDiscussionId;

  // Диагностика для Cloudflare -> Worker -> Logs (Real-time): каждый апдейт,
  // его чат (строкой) и reply. Если здесь `chat` не совпадает с `discussion`,
  // значит либо не та группа, либо TG_NEWS_DISCUSSION_ID не задан.
  console.log(
    "[TG Webhook]",
    JSON.stringify({
      chat: chatId,
      discussion: explicitDiscussionId || "(unset)",
      in_discussion: inDiscussion,
      reply_to: message.reply_to_message?.message_id ?? null,
      auto_forward: message.is_automatic_forward === true,
      has_text: typeof message.text === "string",
      has_caption: typeof message.caption === "string",
    })
  );

  // Автопересылка поста канала в привязанную группу обсуждения.
  // В группе у копии может быть свой message_id, отличный от id поста в
  // канале, поэтому запоминаем соответствие: ответ на копию должен попадать
  // в тот же тред Discord.
  if (inDiscussion && message.is_automatic_forward) {
    const originId = forwardedOriginId(message);
    const originChatId = message.forward_origin?.chat?.id;
    // forward_origin отдаёт канал-источник; legacy-поле — только id сообщения.
    // Если чат известен и это не #news, чужую пересылку не записываем.
    const fromNewsChannel =
      typeof originChatId !== "number" ||
      newsChatId.length === 0 ||
      String(originChatId) === newsChatId;

    console.log(
      "[TG Webhook] auto_forward candidate",
      JSON.stringify({
        chat: chatId,
        copy_message_id: message.message_id ?? null,
        from_bot: message.from?.is_bot === true,
        from_id: message.from?.id ?? null,
        sender_chat: message.sender_chat?.id ?? null,
        origin_chat: originChatId ?? null,
        origin_message_id: originId,
        from_news_channel: fromNewsChannel,
      })
    );

    if (
      typeof originId === "number" &&
      typeof message.message_id === "number" &&
      fromNewsChannel
    ) {
      // Основная карта: пост канала -> копия в группе. По ней приветствие и
      // комментарии отвечают на копию, а не на пост канала (id другого чата).
      const saved = await safeRun(
        env,
        "INSERT OR IGNORE INTO news_auto_forwards " +
          "(channel_message_id, discussion_message_id, created_at) VALUES (?, ?, ?)",
        String(originId),
        String(message.message_id),
        nowSeconds()
      );

      const mapping = await safeFirst<{ discord_thread_id: string }>(
        env,
        "SELECT discord_thread_id FROM news_threads WHERE telegram_post_message_id = ?",
        String(originId)
      );

      const stored = await safeRun(
        env,
        "INSERT OR REPLACE INTO message_map_tg_to_ds " +
          "(telegram_message_id, discord_message_id, created_at, discord_thread_id) " +
          "VALUES (?, ?, ?, ?)",
        String(message.message_id),
        String(originId),
        nowSeconds(),
        mapping?.discord_thread_id ?? null
      );

      if (!stored) {
        // Колонки discord_thread_id ещё нет (ALTER не применён) — сохраняем
        // хотя бы пару id: ответ на пост всё равно должен находиться.
        await safeRun(
          env,
          "INSERT OR REPLACE INTO message_map_tg_to_ds " +
            "(telegram_message_id, discord_message_id, created_at) VALUES (?, ?, ?)",
          String(message.message_id),
          String(originId),
          nowSeconds()
        );
      }

      console.log(
        "[TG Webhook] auto_forward saved",
        JSON.stringify({
          from_chat: originChatId ?? "unknown",
          from_msg: originId,
          to_msg: message.message_id,
          news_auto_forwards: saved,
          message_map: stored,
          thread: mapping?.discord_thread_id ?? null,
        })
      );
    } else {
      console.log(
        "[TG Webhook] auto_forward NOT saved",
        JSON.stringify({
          reason:
            typeof originId !== "number"
              ? "no_origin_message_id"
              : fromNewsChannel
                ? "no_copy_message_id"
                : "origin_chat_mismatch",
        })
      );
    }
    return json({ ok: true, ignored: "automatic_forward" });
  }

  const text = typeof message.text === "string"
    ? message.text
    : typeof message.caption === "string"
      ? message.caption
      : "";

  const tgUsername =
    message.from?.username || message.from?.first_name || "Игрок";

  // Minecraft-ник для симметрии с DS->TG: ищем привязанного игрока
  // по Telegram ID (хранится как TEXT). Не найден -> без скобок.
  let mcNickname: string | null = null;
  const tgUserId = message.from?.id?.toString();
  if (tgUserId) {
    try {
      const player = await env.DB.prepare(
        "SELECT mc_nickname FROM players WHERE tg_id = ?"
      )
        .bind(tgUserId)
        .first<{ mc_nickname: string }>();

      if (
        player &&
        typeof player.mc_nickname === "string" &&
        player.mc_nickname.trim() !== ""
      ) {
        mcNickname = player.mc_nickname.trim();
      }
    } catch (err) {
      console.error("tg-bridge: mc nickname lookup failed:", String(err));
    }
  }

  const displayName = mcNickname
    ? `${escapeMarkdown(tgUsername)} (${escapeMarkdown(mcNickname)})`
    : escapeMarkdown(tgUsername);
  const discordText = `**${displayName}**: ${text}`;

  // --- News comments (новые ветки маршрутизации, основной чат не затрагивают).
  // 1) ответ на пост новости -> тред новости в Discord;
  // 2) ответ на пересланный комментарий -> ответ в том же треде.
  const newsReplyToId = message.reply_to_message?.message_id;
  if (typeof newsReplyToId === "number") {
    const routed = await routeNewsReply(
      env,
      message,
      discordText,
      newsReplyToId
    );
    if (routed) {
      return json({ ok: true, routed });
    }
    // Ответ в новостном чате/обсуждении на неизвестное сообщение: в основной
    // чат его отправлять нельзя, иначе обсуждение утечёт в игровой чат.
    if (inDiscussion || inNewsChat) {
      console.log(
        "[TG->DS]",
        JSON.stringify({
          chat: chatId,
          reply_to: newsReplyToId,
          reason: "unmatched_news_reply",
        })
      );
      return json({ ok: true, ignored: "unmatched_news_reply" });
    }
  }

  // Группа обсуждения: только ответы (выше). Обычная переписка сюда не
  // публикуется как новость и не уходит в игровой чат.
  if (inDiscussion) {
    return json({ ok: true, ignored: "news_discussion_chat" });
  }

  // Новый пост в новостном чате (супергруппа/обсуждение) — это новость.
  if (inNewsChat) {
    const result = await ingestFromTelegramPost(env, message);
    return json({ ok: true, routed: "news_post", ...result });
  }

  // Reply-тред: ищем Discord-сообщение, на которое ответили в Telegram.
  // Проверяем ОБЕ таблицы: ответ может быть на сообщение, которое бот переслал
  // из Discord (тогда связь в message_map_ds_to_tg).
  let referenceMessageId: string | undefined;
  const replyToId = message.reply_to_message?.message_id;
  if (typeof replyToId === "number") {
    try {
      const map1 = await env.DB.prepare(
        "SELECT discord_message_id FROM message_map_tg_to_ds WHERE telegram_message_id = ?"
      )
        .bind(String(replyToId))
        .first<{ discord_message_id: string }>();
      if (map1?.discord_message_id) {
        referenceMessageId = map1.discord_message_id;
      }
    } catch (err) {
      console.log("Reply lookup (tg->ds table) failed:", String(err));
    }

    if (!referenceMessageId) {
      try {
        const map2 = await env.DB.prepare(
          "SELECT discord_message_id FROM message_map_ds_to_tg WHERE telegram_message_id = ?"
        )
          .bind(String(replyToId))
          .first<{ discord_message_id: string }>();
        if (map2?.discord_message_id) {
          referenceMessageId = map2.discord_message_id;
        }
      } catch (err) {
        console.log("Reply lookup (ds->tg table) failed:", String(err));
      }
    }
  }

  const fileId = extractTelegramFileId(message);
  const sentDiscordId = fileId
    ? await sendDiscordMedia(env, discordText, fileId, referenceMessageId)
    : await sendDiscordText(env, discordText, referenceMessageId);

  // Сохраняем обратное соответствие для будущих reply из Discord.
  if (sentDiscordId && typeof message.message_id === "number") {
    try {
      await env.DB.prepare(
        "INSERT OR REPLACE INTO message_map_tg_to_ds (telegram_message_id, discord_message_id, created_at) " +
          "VALUES (?, ?, strftime('%s','now'))"
      )
        .bind(String(message.message_id), sentDiscordId)
        .run();
    } catch (err) {
      console.error("tg-bridge: mapping save failed:", String(err));
    }
  }

  return json({ ok: true });
}

// ---------------------------------------------------------------- DS -> TG

// POST /bridge/ds-to-tg — body: {ds_id, ds_username, ds_nick, text, message_id,
//                                attachments[], reference_message_id}
// ВСЕ сообщения уходят в единый Telegram-чат TG_CHAT_ID.
async function handleDsToTg(request: Request, env: Env): Promise<Response> {
  if (
    typeof env.BRIDGE_SECRET === "string" &&
    env.BRIDGE_SECRET.length > 0 &&
    request.headers.get("x-bridge-secret") !== env.BRIDGE_SECRET
  ) {
    return json({ ok: false, reason: "unauthorized" }, 401);
  }

  let payload: {
    ds_id?: unknown;
    ds_username?: unknown;
    ds_nick?: unknown;
    text?: unknown;
    message_id?: unknown;
    attachments?: unknown;
    reference_message_id?: unknown;
  };

  try {
    payload = (await request.json()) as typeof payload;
    if (typeof payload !== "object" || payload === null) {
      return json({ ok: false, reason: "invalid_json" }, 400);
    }
  } catch {
    return json({ ok: false, reason: "invalid_json" }, 400);
  }

  const { ds_id, ds_username, ds_nick, text, message_id } = payload;

  if (typeof ds_id !== "string" || ds_id.length === 0) {
    return json({ ok: false, reason: "invalid_request" }, 400);
  }

  const messageId = typeof message_id === "string" ? message_id.trim() : "";
  const textValue = typeof text === "string" ? text : "";

  const attachments: DiscordAttachmentPayload[] = Array.isArray(payload.attachments)
    ? (payload.attachments as unknown[])
        .filter((item): item is DiscordAttachmentPayload =>
          typeof item === "object" && item !== null)
        .filter((item) => typeof item.url === "string" && item.url!.length > 0)
    : [];

  if (textValue.length === 0 && attachments.length === 0) {
    return json({ ok: true, skipped: true });
  }

  // English diagnostic (no secrets): what the listener actually sent.
  console.log(
    "DS->TG payload:",
    JSON.stringify({
      ds_id,
      ds_nick,
      message_id: messageId,
      attachments: attachments.length,
      reference_message_id:
        typeof payload.reference_message_id === "string"
          ? payload.reference_message_id
          : null,
    })
  );

  // Идемпотентность по message_id (защита от повторных POST-ов listener-а).
  if (messageId.length > 0) {
    const now = Math.floor(Date.now() / 1000);
    try {
      await env.DB.prepare(
        "DELETE FROM rate_limits WHERE key LIKE 'dsmsg:%' AND window_end < ?"
      )
        .bind(now)
        .run();

      const inserted = await env.DB.prepare(
        "INSERT OR IGNORE INTO rate_limits (key, count, window_end) VALUES (?, 1, ?)"
      )
        .bind(`dsmsg:${ds_id}:${messageId}`, now + 300)
        .run();

      if (!inserted.meta.changes) {
        return json({ ok: true, skipped: true, duplicate: true });
      }
    } catch (err) {
      console.error("tg-bridge: dedupe failed:", String(err));
    }
  }

  // Очистка старых соответствий (30 дней). Каждая операция изолирована:
  // отсутствие таблиц не должно блокировать доставку.
  try {
    await env.DB.prepare(
      "DELETE FROM message_map_ds_to_tg WHERE created_at < strftime('%s','now','-30 days')"
    ).run();
  } catch (err) {
    console.log("tg-bridge: mapping cleanup (ds->tg) skipped:", String(err));
  }

  try {
    await env.DB.prepare(
      "DELETE FROM message_map_tg_to_ds WHERE created_at < strftime('%s','now','-30 days')"
    ).run();
  } catch (err) {
    console.log("tg-bridge: mapping cleanup (tg->ds) skipped:", String(err));
  }

  // Единый Telegram-чат (обязателен для доставки).
  const groupChatId = getChatId(env.TG_CHAT_ID);
  if (groupChatId.length === 0) {
    console.log("TG_CHAT_ID is not configured; message skipped");
    return json({ ok: false, reason: "tg_chat_id_not_configured" });
  }

  console.log("Target Telegram chat:", groupChatId, "source: env.TG_CHAT_ID");

  // Display name: ds_nick -> ds_username -> "Игрок".
  let displayName: string;
  if (typeof ds_nick === "string" && ds_nick.trim() !== "") {
    displayName = ds_nick.trim();
  } else if (typeof ds_username === "string" && ds_username.trim() !== "") {
    displayName = ds_username.trim();
  } else {
    displayName = "Игрок";
  }

  // Minecraft-ник из D1 (или «не привязан»).
  let player: { mc_nickname: string } | null = null;
  try {
    player = await env.DB.prepare(
      "SELECT mc_nickname FROM players WHERE ds_id = ?"
    )
      .bind(ds_id)
      .first<{ mc_nickname: string }>();
  } catch (err) {
    console.error("tg-bridge db error (ds-to-tg):", String(err));
    return json({ ok: false, reason: "internal_error" }, 500);
  }

  const mcNick =
    player && typeof player.mc_nickname === "string" && player.mc_nickname.trim() !== ""
      ? player.mc_nickname.trim()
      : "не привязан";

  // MarkdownV2: литеральные скобки вокруг ника тоже обязаны быть экранированы.
  const telegramText =
    `**${escapeTelegramMarkdown(displayName)}** \\(${escapeTelegramMarkdown(mcNick)}\\): ` +
    escapeTelegramMarkdown(textValue);

  // Reply-тред: Discord message_id -> telegram_message_id.
  // Ищем в ОБЕИХ таблицах: исходное сообщение могло прийти из Telegram и быть
  // пересланным ботом в Discord (тогда связь живёт в message_map_tg_to_ds).
  let replyToTelegramId: string | undefined;
  const referenceMessageId =
    typeof payload.reference_message_id === "string"
      ? payload.reference_message_id.trim()
      : "";
  if (referenceMessageId.length > 0) {
    try {
      const map1 = await env.DB.prepare(
        "SELECT telegram_message_id FROM message_map_ds_to_tg WHERE discord_message_id = ?"
      )
        .bind(referenceMessageId)
        .first<{ telegram_message_id: string }>();
      if (map1?.telegram_message_id) {
        replyToTelegramId = map1.telegram_message_id;
      }
    } catch (err) {
      console.log("Reply lookup (ds->tg table) failed:", String(err));
    }

    if (!replyToTelegramId) {
      try {
        const map2 = await env.DB.prepare(
          "SELECT telegram_message_id FROM message_map_tg_to_ds WHERE discord_message_id = ?"
        )
          .bind(referenceMessageId)
          .first<{ telegram_message_id: string }>();
        if (map2?.telegram_message_id) {
          replyToTelegramId = map2.telegram_message_id;
        }
      } catch (err) {
        console.log("Reply lookup (tg->ds table) failed:", String(err));
      }
    }
  }

  // Доставка: медиа (первое с подписью) или текст.
  let sentTelegramId: string | null = null;

  if (attachments.length > 0) {
    for (let index = 0; index < attachments.length; index++) {
      const attachment = attachments[index];
      const caption = index === 0 && textValue.length > 0 ? telegramText : undefined;
      const replyId = index === 0 ? replyToTelegramId : undefined;

      const sentId = await sendTelegramMedia(env, groupChatId, attachment, caption, replyId);
      if (sentId) sentTelegramId = sentId;
    }

    // Если все вложения не удалось отправить, но есть текст — шлём текст.
    if (!sentTelegramId && textValue.length > 0) {
      sentTelegramId = await sendTelegramText(env, groupChatId, telegramText, replyToTelegramId);
    }
  } else {
    sentTelegramId = await sendTelegramText(env, groupChatId, telegramText, replyToTelegramId);
  }

  if (!sentTelegramId) {
    return json({ ok: false, reason: "telegram_send_failed" });
  }

  // Сохраняем соответствие для reply-тредов из Telegram.
  if (messageId.length > 0) {
    try {
      await env.DB.prepare(
        "INSERT OR REPLACE INTO message_map_ds_to_tg (discord_message_id, telegram_message_id, created_at) " +
          "VALUES (?, ?, strftime('%s','now'))"
      )
        .bind(messageId, sentTelegramId)
        .run();
    } catch (err) {
      console.error("tg-bridge: mapping save (ds->tg) failed:", String(err));
    }
  }

  return json({ ok: true });
}

// ---------------------------------------------------------------- News sync
//
// Новость живёт в трёх местах: строка `news`, пост в Discord и пост в Telegram.
// `news_threads` связывает их, чтобы комментарии ходили в обе стороны:
//   DS-тред -> TG (ответ на пост новости)
//   TG-ответ на пост -> DS-тред
//   TG-ответ на комментарий -> DS-ответ на зеркало этого комментария
//
// Все запросы к новым таблицам идут через safeFirst/safeRun: если миграция
// 002_news_threads.sql ещё не применена, основной чат продолжает работать,
// а новостные роуты просто отвечают ошибкой.

interface NewsThreadRow {
  news_id: string;
  discord_thread_id: string;
  discord_post_message_id: string;
  telegram_post_message_id: string;
  title: string;
  created_at: number;
}

interface NewsRecord {
  id: string;
  title: string;
  body: string;
  image_url: string | null;
  discord_message_id: string | null;
  telegram_message_id: string | null;
}

interface NewsInput {
  source: "discord" | "telegram" | "manual";
  discordMessageId: string | null;
  telegramMessageId: string | null;
  author: string;
  text: string;
  title: string | null;
  imageUrl: string | null;
  tags: string[] | null;
}

function bridgeAuthorized(env: Env, request: Request): boolean {
  if (typeof env.BRIDGE_SECRET !== "string" || env.BRIDGE_SECRET.length === 0) {
    return true;
  }
  return request.headers.get("x-bridge-secret") === env.BRIDGE_SECRET;
}

async function safeFirst<T>(
  env: Env,
  sql: string,
  ...bindings: unknown[]
): Promise<T | null> {
  try {
    return await env.DB.prepare(sql).bind(...bindings).first<T>();
  } catch (err) {
    console.log("news: query skipped:", String(err));
    return null;
  }
}

async function safeRun(
  env: Env,
  sql: string,
  ...bindings: unknown[]
): Promise<boolean> {
  try {
    await env.DB.prepare(sql).bind(...bindings).run();
    return true;
  } catch (err) {
    console.log("news: update skipped:", String(err));
    return false;
  }
}

function truncateChars(value: string, maxChars: number): string {
  const chars = Array.from(value);
  return chars.length <= maxChars ? value : chars.slice(0, maxChars).join("");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Копия поста канала в привязанной группе обсуждения.
 *
 * Основной источник — таблица `news_auto_forwards` (её заполняет обработчик
 * `is_automatic_forward` при приходе копии в группу). Запасной —
 * `message_map_tg_to_ds`: туда пишется та же пара, и там она есть даже в
 * базах, которые ещё не мигрировали на `news_auto_forwards`.
 *
 * Ответ на пост канала внутри группы невозможен: это id другого чата,
 * Telegram отвечает "message to be replied not found".
 */
async function findDiscussionPostCopy(
  env: Env,
  postMessageId: string
): Promise<string | null> {
  const forward = await safeFirst<{ discussion_message_id: string }>(
    env,
    "SELECT discussion_message_id FROM news_auto_forwards WHERE channel_message_id = ?",
    postMessageId
  );
  if (forward?.discussion_message_id) {
    return String(forward.discussion_message_id);
  }

  const row = await safeFirst<{ telegram_message_id: string }>(
    env,
    "SELECT telegram_message_id FROM message_map_tg_to_ds " +
      "WHERE discord_message_id = ? ORDER BY created_at DESC LIMIT 1",
    postMessageId
  );
  return row?.telegram_message_id ? String(row.telegram_message_id) : null;
}

/**
 * Ждёт появления автопересылки поста в группе: сначала 2 секунды (как в ТЗ),
 * затем опрашивает таблицу до WELCOME_MAX_WAIT_MS. Без ожидания приветствие
 * уходит без reply или раньше поста.
 *
 * Опрос идёт по НАШЕЙ базе, а не через Telegram getUpdates: пока у бота
 * установлен вебхук, getUpdates отвечает 409 Conflict, и вызывать его нельзя
 * (иначе пришлось бы снимать вебхук и ломать всё направление TG -> Discord).
 */
async function waitForDiscussionCopy(
  env: Env,
  postMessageId: string
): Promise<string | null> {
  const attempts =
    1 + Math.ceil((WELCOME_MAX_WAIT_MS - WELCOME_DELAY_MS) / WELCOME_POLL_MS);

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    await delay(attempt === 1 ? WELCOME_DELAY_MS : WELCOME_POLL_MS);

    const copy = await findDiscussionPostCopy(env, postMessageId);
    console.log(
      "[News Publish] auto-forward poll",
      JSON.stringify({
        attempt,
        attempts,
        post: postMessageId,
        copy: copy ?? false,
      })
    );

    if (copy) return copy;
  }

  return null;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function newsTitleOf(text: string): string {
  const firstLine = text.split("\n")[0].trim();
  return truncateChars(firstLine.length > 0 ? firstLine : text.trim(), NEWS_TITLE_MAX);
}

/** Текст поста новости для зеркала (без разметки, обрезан под оба лимита). */
function newsPostText(news: NewsRecord): string {
  const title = news.title.trim();
  const body = news.body.trim();
  const text =
    title.length > 0 && !body.startsWith(title)
      ? `${title}\n\n${body}`
      : body.length > 0
        ? body
        : title;
  return truncateChars(text, 3800);
}

function newsThreadName(title: string): string {
  return NEWS_THREAD_PREFIX + truncateChars(title.trim(), NEWS_THREAD_TITLE_MAX);
}

/**
 * Чат для комментариев новостей.
 *
 * Посты публикуются в TG_NEWS_CHANNEL_ID, а обсуждение живёт в привязанной
 * группе TG_NEWS_DISCUSSION_ID. Если переменная не задана (старая настройка),
 * комментарии идут в сам канал — поведение остаётся рабочим.
 */
function newsDiscussionChatId(env: Env): string {
  const discussion = (env.TG_NEWS_DISCUSSION_ID ?? "").trim();
  if (discussion.length > 0) return discussion;
  return (env.TG_NEWS_CHANNEL_ID ?? "").trim();
}

/**
 * Приветствие в треде Discord. Текст ровно тот же, что и в Telegram:
 * обсуждение одно, правила должны быть озвучены в обеих платформах.
 *
 * Listener игнорирует сообщения ботов, поэтому эха Telegram -> Discord нет.
 */
async function sendDiscordWelcome(
  env: Env,
  threadId: string
): Promise<string | null> {
  const sentId = await sendDiscordMessageTo(env, threadId, NEWS_WELCOME_TEXT);

  if (sentId) {
    console.log(
      "[News Publish]",
      JSON.stringify({
        discord_welcome_thread: threadId,
        discord_message_id: sentId,
      })
    );
  } else {
    console.error(
      "[News Publish] discord welcome failed for thread",
      threadId
    );
  }

  return sentId;
}

/**
 * Приветствие в группе обсуждения.
 *
 * В канал кнопки не добавляются: пост должен остаться обычным сообщением
 * канала, иначе Telegram не показывает нативную кнопку «Комментировать»
 * (она появляется только у постов, привязанных к группе обсуждения).
 *
 * Два подводных камня привязанной группы:
 * 1) автопересылка поста в группу создаётся не мгновенно, поэтому без паузы
 *    приветствие оказывается ВЫШЕ поста;
 * 2) у копии поста свой message_id, поэтому reply на id поста канала почти
 *    всегда отвергается с "message to be replied not found". Поэтому сначала
 *    ищем копию (её запоминает обработчик is_automatic_forward) и отвечаем
 *    уже на неё, а если копию не успели увидеть — шлём без цитаты.
 */
async function sendNewsWelcome(
  env: Env,
  chatId: string,
  telegramPostMessageId: string
): Promise<string | null> {
  const token = env.TG_BOT_TOKEN;
  if (typeof token !== "string" || token.length === 0) return null;

  const copyId = await waitForDiscussionCopy(env, telegramPostMessageId);
  const replyNumber = copyId === null ? NaN : Number(copyId);
  const attempts: Array<number | undefined> = Number.isSafeInteger(replyNumber)
    ? [replyNumber, undefined]
    : [undefined];

  if (copyId === null) {
    console.log(
      "[News Publish] welcome: auto-forward copy not seen within",
      WELCOME_MAX_WAIT_MS,
      "ms, sending without reply"
    );
  }

  for (const replyTo of attempts) {
    try {
      const response = await fetch(`${TG_API_BASE}/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: NEWS_WELCOME_TEXT,
          parse_mode: "Markdown",
          ...(replyTo === undefined ? {} : { reply_to_message_id: replyTo }),
        }),
      });

      if (response.ok) {
        const data = (await response.json()) as {
          result?: { message_id?: number };
        };
        const welcomeId = data.result?.message_id
          ? String(data.result.message_id)
          : null;
        console.log(
          "[News Publish]",
          JSON.stringify({
            welcome_chat: chatId,
            reply_to: replyTo ?? "none",
            telegram_message_id: welcomeId,
          })
        );
        return welcomeId;
      }

      const description = await readTelegramDescription(response);
      console.error(
        "[News Publish] welcome failed:",
        response.status,
        description,
        replyTo === undefined ? "(no reply)" : "(reply)"
      );

      // Повторяем без reply только если причина — сама цитата.
      if (!/repl/i.test(description)) return null;
    } catch (err) {
      console.error("[News Publish] welcome error:", String(err));
      return null;
    }
  }

  return null;
}

async function fetchMessageThread(
  env: Env,
  channelId: string,
  messageId: string
): Promise<string | null> {
  const token = env.DS_BOT_TOKEN;
  if (typeof token !== "string" || token.length === 0) return null;

  try {
    const response = await fetch(
      `${DISCORD_API_BASE}/channels/${channelId}/messages/${messageId}`,
      { headers: { Authorization: `Bot ${token}` } }
    );
    if (!response.ok) return null;
    const data = (await response.json()) as { thread?: { id?: string } };
    return typeof data.thread?.id === "string" ? data.thread.id : null;
  } catch {
    return null;
  }
}

async function createNewsThread(
  env: Env,
  channelId: string,
  messageId: string,
  title: string
): Promise<string | null> {
  const token = env.DS_BOT_TOKEN;
  if (typeof token !== "string" || token.length === 0) {
    console.error("news: DS_BOT_TOKEN is not configured");
    return null;
  }

  const name = newsThreadName(title);

  // POST /channels/{channel}/messages/{message}/threads — тред от поста новости.
  // 10080 минут доступны не всем серверам, 1440 — безопасный запасной вариант.
  for (const duration of [
    THREAD_AUTO_ARCHIVE_SECONDS,
    THREAD_AUTO_ARCHIVE_FALLBACK,
  ]) {
    try {
      const response = await fetch(
        `${DISCORD_API_BASE}/channels/${channelId}/messages/${messageId}/threads`,
        {
          method: "POST",
          headers: {
            Authorization: `Bot ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            name,
            auto_archive_duration: duration,
          }),
        }
      );

      if (response.ok) {
        const data = (await response.json()) as { id?: string };
        if (typeof data.id === "string") return data.id;
        return null;
      }

      const description = await readDiscordDescription(response);
      // 160004: тред уже создан для этого сообщения — подхватываем его.
      if (/already/i.test(description)) {
        console.log("news: thread already exists; adopting");
        return await fetchMessageThread(env, channelId, messageId);
      }

      console.error(
        "news: thread create failed:",
        response.status,
        description,
        `(auto_archive_duration=${duration})`
      );

      // 400 из-за длительности — пробуем меньшее значение, иначе выходим.
      if (response.status !== 400) return null;
    } catch (err) {
      console.error("news: thread create error:", String(err));
      return null;
    }
  }

  return null;
}

/** Пост-картинка: Telegram сам скачивает файл по URL. */
async function sendTelegramPhoto(
  env: Env,
  chatId: string,
  photoUrl: string,
  caption: string
): Promise<string | null> {
  const token = env.TG_BOT_TOKEN;
  if (typeof token !== "string" || token.length === 0) return null;

  try {
    const response = await fetch(`${TG_API_BASE}/bot${token}/sendPhoto`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        photo: photoUrl,
        // 1024 — лимит caption; берём с запасом на экранирование.
        caption: caption.substring(0, 1000),
        parse_mode: "MarkdownV2",
      }),
    });

    if (!response.ok) {
      console.error(
        "news: sendPhoto failed:",
        response.status,
        await readTelegramDescription(response)
      );
      return null;
    }

    const data = (await response.json()) as { result?: { message_id?: number } };
    return data.result?.message_id ? String(data.result.message_id) : null;
  } catch (err) {
    console.error("news: sendPhoto error:", String(err));
    return null;
  }
}

/**
 * Гарантирует, что у новости есть пост в Discord, пост в Telegram и тред.
 * Для discord-источника пост в DS уже существует, для telegram — наоборот,
 * недостающая сторона создаётся зеркалом.
 */
async function ensureNewsThread(
  env: Env,
  news: NewsRecord
): Promise<NewsThreadRow | null> {
  const dsChannelId = (env.DS_NEWS_CHANNEL_ID ?? "").trim();
  const tgChannelId = (env.TG_NEWS_CHANNEL_ID ?? "").trim();
  if (dsChannelId.length === 0 || tgChannelId.length === 0) {
    console.error(
      "news: DS_NEWS_CHANNEL_ID / TG_NEWS_CHANNEL_ID is not configured"
    );
    return null;
  }

  const existing = await safeFirst<NewsThreadRow>(
    env,
    "SELECT * FROM news_threads WHERE news_id = ?",
    news.id
  );
  if (existing) {
    // Повторный ingest: пост и тред уже созданы, повторно ничего не отправляем.
    // Приветствие в группе — тоже одноразовое, иначе каждый ретрай добавлял бы
    // ещё одно сообщение в обсуждение.
    return existing;
  }

  let dsPostId = news.discord_message_id;
  let tgPostId = news.telegram_message_id;

  if (!dsPostId) {
    dsPostId = await sendDiscordMessageTo(env, dsChannelId, newsPostText(news));
    if (!dsPostId) return null;
    await safeRun(
      env,
      "UPDATE news SET discord_message_id = ? WHERE id = ?",
      dsPostId,
      news.id
    );
  }

  if (!tgPostId) {
    const caption = escapeTelegramMarkdown(newsPostText(news));
    tgPostId = news.image_url
      ? await sendTelegramPhoto(env, tgChannelId, news.image_url, caption)
      : null;
    if (!tgPostId) {
      tgPostId = await sendTelegramText(env, tgChannelId, caption);
    }
    if (!tgPostId) return null;
    await safeRun(
      env,
      "UPDATE news SET telegram_message_id = ? WHERE id = ?",
      tgPostId,
      news.id
    );
  }

  const threadId = await createNewsThread(env, dsChannelId, dsPostId, news.title);
  if (!threadId) return null;

  await safeRun(
    env,
    "INSERT OR IGNORE INTO news_threads " +
      "(news_id, discord_thread_id, discord_post_message_id, telegram_post_message_id, title, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?)",
    news.id,
    threadId,
    dsPostId,
    tgPostId,
    news.title,
    nowSeconds()
  );

  // Гонка двух ingest-ов: строку мог создать параллельный запрос.
  const row = await safeFirst<NewsThreadRow>(
    env,
    "SELECT * FROM news_threads WHERE news_id = ?",
    news.id
  );
  if (!row) return null;

  console.log(
    "[News Publish]",
    JSON.stringify({
      news_id: row.news_id,
      discord_thread_id: row.discord_thread_id,
      telegram_post_message_id: row.telegram_post_message_id,
    })
  );

  // Приветствие в Discord-тред — сразу после его создания и до приветствия
  // в Telegram. Стоит после записи в news_threads, чтобы ретрай публикации
  // (он выходит по `existing`) не задублировал сообщение.
  await sendDiscordWelcome(env, row.discord_thread_id);

  const welcomeChatId = (env.TG_NEWS_DISCUSSION_ID ?? "").trim();
  if (welcomeChatId.length > 0) {
    // Приветствие идёт ПОСЛЕ записи в news_threads и с паузой: к этому моменту
    // автопересылка поста уже в группе, а строка нужна обработчику
    // is_automatic_forward, чтобы связать копию с тредом.
    const welcomeId = await sendNewsWelcome(
      env,
      welcomeChatId,
      row.telegram_post_message_id
    );
    if (!welcomeId) {
      console.error(
        "[News Publish] welcome message was not delivered for post",
        row.telegram_post_message_id
      );
    }
  }

  return row;
}

async function findNewsId(
  env: Env,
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

  const row = await safeFirst<{ id: string }>(
    env,
    `SELECT id FROM news WHERE ${conditions.join(" OR ")} LIMIT 1`,
    ...bindings
  );
  return row?.id ?? null;
}

async function loadNews(env: Env, newsId: string): Promise<NewsRecord | null> {
  return safeFirst<NewsRecord>(
    env,
    "SELECT id, title, body, image_url, discord_message_id, telegram_message_id FROM news WHERE id = ?",
    newsId
  );
}

/**
 * Общая часть для HTTP-роута и для постов, пришедших в Telegram-канал.
 * Возвращает news_id (существующий или новый) и признак дубликата.
 */
async function ingestNews(
  env: Env,
  input: NewsInput
): Promise<{ newsId: string | null; skipped: boolean }> {
  const existingId = await findNewsId(
    env,
    input.discordMessageId,
    input.telegramMessageId
  );
  if (existingId !== null) {
    return { newsId: existingId, skipped: true };
  }

  const id = crypto.randomUUID();
  // Новость-картинка без подписи: телом служит заголовок или «Новость».
  const body =
    input.text.trim().length > 0
      ? input.text.trim()
      : (input.title ?? "").trim() || "Новость";
  const title = truncateChars(
    (input.title ?? newsTitleOf(body)).trim() || newsTitleOf(body),
    NEWS_TITLE_MAX
  );
  const tags =
    input.tags ?? Array.from(new Set(body.match(/#[\wа-яё-]+/gi) ?? []));

  try {
    await env.DB.prepare(
      "INSERT INTO news (" +
        "id, date, title, excerpt, body, image_url, author, tags, pinned, source, " +
        "discord_message_id, telegram_message_id" +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
      .bind(
        id,
        nowSeconds(),
        title,
        truncateChars(body, NEWS_EXCERPT_MAX),
        body,
        input.imageUrl,
        input.author,
        JSON.stringify(tags.map((tag) => tag.toLowerCase())),
        0,
        input.source,
        input.discordMessageId,
        input.telegramMessageId
      )
      .run();
    return { newsId: id, skipped: false };
  } catch (err) {
    // Гонка двух ботов: UNIQUE-индекс по message_id решает, кто первый.
    if (/UNIQUE constraint failed/i.test(String(err))) {
      const racedId = await findNewsId(
        env,
        input.discordMessageId,
        input.telegramMessageId
      );
      return { newsId: racedId, skipped: true };
    }
    console.error("news: insert failed:", String(err));
    return { newsId: null, skipped: false };
  }
}

/** Пост новости из Telegram-канала: новость + зеркало в Discord + тред. */
async function ingestFromTelegramPost(
  env: Env,
  message: TelegramMessage
): Promise<{ news_id?: string; discord_thread_id?: string | null; error?: string }> {
  const text = (
    typeof message.text === "string"
      ? message.text
      : typeof message.caption === "string"
        ? message.caption
        : ""
  ).trim();

  if (text.length === 0) return { error: "text_required" };

  const author =
    message.from?.username || message.from?.first_name || DEFAULT_NEWS_AUTHOR;

  const result = await ingestNews(env, {
    source: "telegram",
    discordMessageId: null,
    telegramMessageId:
      typeof message.message_id === "number"
        ? String(message.message_id)
        : null,
    author,
    text,
    title: newsTitleOf(text),
    imageUrl: null,
    tags: null,
  });

  if (result.newsId === null) return { error: "ingest_failed" };

  const news = await loadNews(env, result.newsId);
  const thread = news ? await ensureNewsThread(env, news) : null;

  return {
    news_id: result.newsId,
    discord_thread_id: thread?.discord_thread_id ?? null,
  };
}

/**
 * Ответ в Telegram на пост новости или на пересланный комментарий.
 * Возвращает метку маршрута либо null — тогда работает старый reply-логика.
 */
async function routeNewsReply(
  env: Env,
  message: TelegramMessage,
  discordText: string,
  replyToId: number
): Promise<string | null> {
  const lookupThread = (postId: string) =>
    safeFirst<{ discord_thread_id: string; discord_post_message_id: string }>(
      env,
      "SELECT discord_thread_id, discord_post_message_id FROM news_threads " +
        "WHERE telegram_post_message_id = ?",
      postId
    );

  let direct = await lookupThread(String(replyToId));

  // Ответ на копию поста в привязанной группе: у копии свой message_id,
  // поэтому ищем по id оригинала из forward_origin.
  const forwardedId = forwardedOriginId(message.reply_to_message);
  if (!direct && forwardedId !== null && forwardedId !== replyToId) {
    direct = await lookupThread(String(forwardedId));
    console.log(
      "[TG->DS]",
      JSON.stringify({
        reply_to: replyToId,
        forward_origin: forwardedId,
        matched: direct?.discord_thread_id ?? false,
      })
    );
  }

  const fileId = extractTelegramFileId(message);

  const deliver = async (
    threadId: string,
    referenceId?: string
  ): Promise<string | null> => {
    const send = (ref?: string): Promise<string | null> =>
      fileId
        ? sendDiscordMediaTo(env, threadId, discordText, fileId, ref)
        : sendDiscordMessageTo(env, threadId, discordText, ref);

    // Если Discord отверг ссылку на исходное сообщение — доставляем без неё,
    // иначе комментарий потеряется.
    const first = await send(referenceId);
    if (first) return first;
    return referenceId ? send(undefined) : null;
  };

  const remember = async (threadId: string, sentId: string): Promise<void> => {
    if (typeof message.message_id !== "number") return;
    await safeRun(
      env,
      "INSERT OR REPLACE INTO message_map_tg_to_ds " +
        "(telegram_message_id, discord_message_id, created_at, discord_thread_id) " +
        "VALUES (?, ?, ?, ?)",
      String(message.message_id),
      sentId,
      nowSeconds(),
      threadId
    );
  };

  if (direct?.discord_thread_id) {
    // В треде все сообщения уже «под» постом новости: ссылка на сообщение
    // из родительского канала Discord не примет, поэтому шлём без неё.
    const sentId = await deliver(direct.discord_thread_id);
    console.log(
      "[TG->DS]",
      JSON.stringify({
        route: "news_thread_direct",
        reply_to: replyToId,
        thread: direct.discord_thread_id,
        sent: sentId ?? false,
      })
    );
    if (sentId) {
      await remember(direct.discord_thread_id, sentId);
      return "news_thread_direct";
    }
    return null;
  }

  // Вложенный ответ: на комментарий, который мы переслали в Telegram.
  const nested = await safeFirst<{
    discord_message_id: string;
    discord_thread_id: string | null;
  }>(
    env,
    "SELECT discord_message_id, discord_thread_id FROM message_map_tg_to_ds " +
      "WHERE telegram_message_id = ? AND discord_thread_id IS NOT NULL",
    String(replyToId)
  );

  if (nested?.discord_thread_id) {
    // Строка могла появиться из автопересылки поста канала в группу:
    // тогда discord_message_id — это пост новости, а не комментарий.
    const isPost = await safeFirst<{ news_id: string }>(
      env,
      "SELECT news_id FROM news_threads WHERE discord_post_message_id = ?",
      nested.discord_message_id
    );

    const sentId = await deliver(
      nested.discord_thread_id,
      isPost ? undefined : nested.discord_message_id
    );
    console.log(
      "[TG->DS]",
      JSON.stringify({
        route: "news_thread_nested",
        reply_to: replyToId,
        thread: nested.discord_thread_id,
        sent: sentId ?? false,
      })
    );
    if (sentId) {
      await remember(nested.discord_thread_id, sentId);
      return "news_thread_nested";
    }
    return null;
  }

  return null;
}

// POST /bridge/news-ingest — новость из Discord/Telegram.
async function handleNewsIngest(
  request: Request,
  env: Env
): Promise<Response> {
  if (!bridgeAuthorized(env, request)) {
    return json({ ok: false, reason: "unauthorized" }, 401);
  }

  let raw: Record<string, unknown>;
  try {
    const parsed = (await request.json()) as unknown;
    if (typeof parsed !== "object" || parsed === null) {
      return json({ ok: false, reason: "invalid_json" }, 400);
    }
    raw = parsed as Record<string, unknown>;
  } catch {
    return json({ ok: false, reason: "invalid_json" }, 400);
  }

  const source = raw.source;
  if (source !== "discord" && source !== "telegram" && source !== "manual") {
    return json({ ok: false, reason: "invalid_source" }, 400);
  }

  const text = typeof raw.text === "string" ? raw.text.trim() : "";
  const imageUrl = typeof raw.image_url === "string" ? raw.image_url : null;
  const discordMessageId = normalizeId(raw.discord_message_id);
  const telegramMessageId = normalizeId(raw.telegram_message_id);

  // Текст обязателен, кроме случая «новость-картинка без подписи».
  if (text.length === 0 && imageUrl === null) {
    return json({ ok: false, reason: "text_required" }, 400);
  }
  if (discordMessageId === null && telegramMessageId === null) {
    return json({ ok: false, reason: "message_id_required" }, 400);
  }

  const result = await ingestNews(env, {
    source,
    discordMessageId,
    telegramMessageId,
    author:
      typeof raw.author === "string" && raw.author.trim().length > 0
        ? raw.author.trim()
        : DEFAULT_NEWS_AUTHOR,
    text,
    title: typeof raw.title === "string" ? raw.title : null,
    imageUrl,
    tags: Array.isArray(raw.tags)
      ? raw.tags.filter((tag): tag is string => typeof tag === "string")
      : null,
  });

  if (result.newsId === null) {
    return json({ ok: false, reason: "ingest_failed" }, 500);
  }

  // Тред нужен и для дубликата: повторный вызов мог прийти после сбоя.
  const news = await loadNews(env, result.newsId);
  const thread = news ? await ensureNewsThread(env, news) : null;

  console.log(
    "news-ingest:",
    JSON.stringify({
      source,
      news_id: result.newsId,
      skipped: result.skipped,
      thread: thread?.discord_thread_id ?? null,
    })
  );

  return json({
    ok: true,
    news_id: result.newsId,
    ...(result.skipped ? { skipped: true } : {}),
    ...(thread
      ? {
          discord_thread_id: thread.discord_thread_id,
          telegram_post_message_id: thread.telegram_post_message_id,
        }
      : {}),
  });
}

/**
 * Комментарий в Telegram: сначала reply на пост новости, при отказе
 * (пост не привязан к группе обсуждения, сообщение удалено) — без reply,
 * чтобы комментарий не потерялся.
 */
async function sendNewsComment(
  env: Env,
  chatId: string,
  caption: string,
  replyToMessageId: string,
  attachments: DiscordAttachmentPayload[]
): Promise<string | null> {
  const attempts: Array<string | undefined> = [replyToMessageId, undefined];

  for (const replyId of attempts) {
    let sent: string | null = null;

    if (attachments.length > 0) {
      for (let index = 0; index < attachments.length; index += 1) {
        const id = await sendTelegramMedia(
          env,
          chatId,
          attachments[index],
          index === 0 ? caption : undefined,
          replyId
        );
        if (id) sent = id;
      }
    }

    if (!sent) {
      sent = await sendTelegramText(env, chatId, caption, replyId);
    }

    // Видно в Cloudflare -> Worker -> Logs (Real-time): в какой чат ушло,
    // на что отвечали и получилось ли. Причину отказа печатает
    // sendTelegramText/sendTelegramMedia строкой выше.
    console.log(
      "[DS->TG Comment]",
      JSON.stringify({
        chat: chatId,
        reply_to: replyId ?? "none",
        sent: sent ?? false,
      })
    );

    if (sent) return sent;
  }

  return null;
}

// POST /bridge/news-publish — публикация новости с готовым тредом и постом в TG.
// Отличается от /bridge/news-ingest контрактом ответа: вызывающая сторона
// сразу получает id треда и id поста в Telegram (или ошибку, если не вышло).
async function handleNewsPublish(
  request: Request,
  env: Env
): Promise<Response> {
  if (!bridgeAuthorized(env, request)) {
    return json({ ok: false, reason: "unauthorized" }, 401);
  }

  let raw: Record<string, unknown>;
  try {
    const parsed = (await request.json()) as unknown;
    if (typeof parsed !== "object" || parsed === null) {
      return json({ ok: false, reason: "invalid_json" }, 400);
    }
    raw = parsed as Record<string, unknown>;
  } catch {
    return json({ ok: false, reason: "invalid_json" }, 400);
  }

  const source = raw.source;
  if (source !== "discord" && source !== "telegram" && source !== "manual") {
    return json({ ok: false, reason: "invalid_source" }, 400);
  }

  const text = typeof raw.text === "string" ? raw.text.trim() : "";
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  const imageUrl = typeof raw.image_url === "string" ? raw.image_url : null;
  const discordMessageId = normalizeId(raw.discord_message_id);
  const telegramMessageId = normalizeId(raw.telegram_message_id);

  if (text.length === 0 && title.length === 0 && imageUrl === null) {
    return json({ ok: false, reason: "text_required" }, 400);
  }
  if (discordMessageId === null && telegramMessageId === null) {
    return json({ ok: false, reason: "message_id_required" }, 400);
  }

  const result = await ingestNews(env, {
    source,
    discordMessageId,
    telegramMessageId,
    author:
      typeof raw.author === "string" && raw.author.trim().length > 0
        ? raw.author.trim()
        : DEFAULT_NEWS_AUTHOR,
    text,
    title: title.length > 0 ? title : null,
    imageUrl,
    tags: Array.isArray(raw.tags)
      ? raw.tags.filter((tag): tag is string => typeof tag === "string")
      : null,
  });

  if (result.newsId === null) {
    return json({ ok: false, reason: "publish_failed" }, 500);
  }

  const news = await loadNews(env, result.newsId);
  const thread = news ? await ensureNewsThread(env, news) : null;

  if (!thread) {
    return json(
      { ok: false, reason: "thread_failed", news_id: result.newsId },
      500
    );
  }

  console.log(
    "news-publish:",
    JSON.stringify({
      source,
      news_id: result.newsId,
      skipped: result.skipped,
      thread: thread.discord_thread_id,
      tg_post: thread.telegram_post_message_id,
    })
  );

  return json({
    ok: true,
    news_id: result.newsId,
    discord_thread_id: thread.discord_thread_id,
    telegram_post_message_id: thread.telegram_post_message_id,
    ...(result.skipped ? { skipped: true } : {}),
  });
}

// POST /bridge/discord-thread-comment — комментарий из треда новости.
async function handleDiscordThreadComment(
  request: Request,
  env: Env
): Promise<Response> {
  if (!bridgeAuthorized(env, request)) {
    return json({ ok: false, reason: "unauthorized" }, 401);
  }

  let raw: Record<string, unknown>;
  try {
    const parsed = (await request.json()) as unknown;
    if (typeof parsed !== "object" || parsed === null) {
      return json({ ok: false, reason: "invalid_json" }, 400);
    }
    raw = parsed as Record<string, unknown>;
  } catch {
    return json({ ok: false, reason: "invalid_json" }, 400);
  }

  const threadId = normalizeId(raw.thread_id);
  const commentId = normalizeId(raw.comment_id);
  if (threadId === null || commentId === null) {
    return json({ ok: false, reason: "invalid_request" }, 400);
  }

  const text = typeof raw.text === "string" ? raw.text : "";
  const attachments: DiscordAttachmentPayload[] = Array.isArray(raw.attachments)
    ? (raw.attachments as unknown[])
        .filter(
          (item): item is DiscordAttachmentPayload =>
            typeof item === "object" && item !== null
        )
        .filter((item) => typeof item.url === "string" && item.url!.length > 0)
    : [];

  if (text.trim().length === 0 && attachments.length === 0) {
    return json({ ok: true, skipped: true });
  }

  const mapping = await safeFirst<{ telegram_post_message_id: string }>(
    env,
    "SELECT telegram_post_message_id FROM news_threads WHERE discord_thread_id = ?",
    threadId
  );
  if (!mapping) {
    // Не наш тред (обсуждение игры, тикеты и т.п.) — молча игнорируем.
    console.log(
      "[DS->TG Comment]",
      JSON.stringify({ thread: threadId, reason: "unknown_thread" })
    );
    return json(
      {
        ok: false,
        reason: "unknown_thread",
        error: "Thread not found in news_threads",
      },
      404
    );
  }

  // Комментарии идут в группу обсуждения, а не в канал публикации.
  const tgChatId = newsDiscussionChatId(env);
  if (tgChatId.length === 0) {
    return json({ ok: false, reason: "tg_discussion_not_configured" }, 500);
  }
  if ((env.TG_NEWS_DISCUSSION_ID ?? "").trim().length === 0) {
    // Не ошибка: комментарий уйдёт в канал публикации. Но для привязанной
    // группы это неверный чат, поэтому шумим в логах, а не молчим.
    console.warn(
      "[DS->TG Comment] TG_NEWS_DISCUSSION_ID is not set; falling back to",
      tgChatId
    );
  }

  // reply_to_message_id относится к чату группы, поэтому нужен id копии поста
  // в группе, а не id поста в канале. Если копию ещё не видели — падаем на id
  // канала: sendNewsComment повторит отправку без reply.
  const discussionPostId = await findDiscussionPostCopy(
    env,
    mapping.telegram_post_message_id
  );
  const replyTo = discussionPostId ?? mapping.telegram_post_message_id;

  console.log(
    "[DS->TG Comment]",
    JSON.stringify({
      thread: threadId,
      chat: tgChatId,
      auto_forward: discussionPostId !== null,
      reply_to: replyTo,
    })
  );

  const nick =
    (typeof raw.author_nick === "string" && raw.author_nick.trim()) ||
    (typeof raw.author === "string" && raw.author.trim()) ||
    "Игрок";

  // MC-ник приходит только если его передаёт listener (payload.mc_nickname).
  // Пока поле не заполняется — формат остаётся прежним.
  const mcNick =
    typeof raw.mc_nickname === "string" && raw.mc_nickname.trim().length > 0
      ? raw.mc_nickname.trim()
      : null;

  // Формат из ТЗ: цитата с ником. В MarkdownV2 `>` — служебный символ,
  // поэтому он добавляется как разметка, а не экранируется.
  const authorLabel = mcNick
    ? `**${escapeTelegramMarkdown(nick.trim())}** (${escapeTelegramMarkdown(mcNick)})`
    : `**${escapeTelegramMarkdown(nick.trim())}**`;

  const caption = `> ${authorLabel}: ${escapeTelegramMarkdown(text.trim())}`;

  const sentId = await sendNewsComment(
    env,
    tgChatId,
    caption,
    replyTo,
    attachments
  );

  if (!sentId) {
    return json({ ok: false, reason: "telegram_send_failed" });
  }

  // Прямое соответствие: комментарий DS -> сообщение TG.
  await safeRun(
    env,
    "INSERT OR REPLACE INTO message_map_ds_to_tg " +
      "(discord_message_id, telegram_message_id, created_at) VALUES (?, ?, ?)",
    commentId,
    sentId,
    nowSeconds()
  );

  // Обратное соответствие с контекстом треда — для вложенных ответов TG -> DS.
  await safeRun(
    env,
    "INSERT OR REPLACE INTO message_map_tg_to_ds " +
      "(telegram_message_id, discord_message_id, created_at, discord_thread_id) " +
      "VALUES (?, ?, ?, ?)",
    sentId,
    commentId,
    nowSeconds(),
    threadId
  );

  console.log(
    "thread-comment:",
    JSON.stringify({ thread: threadId, comment: commentId, tg: sentId })
  );

  // `telegram_comment_id` — имя поля из ТЗ; `telegram_message_id` оставлено
  // рядом, чтобы не ломать уже задеплоенный HF-listener.
  return json({
    ok: true,
    telegram_comment_id: sentId,
    telegram_message_id: sentId,
  });
}

function normalizeId(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return String(value);
  }
  return null;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // CORS preflight.
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    const knownPaths = [
      WEBHOOK_PATH,
      BRIDGE_PATH,
      NEWS_INGEST_PATH,
      NEWS_PUBLISH_PATH,
      THREAD_COMMENT_PATH,
    ];
    if (!knownPaths.includes(path)) {
      return json({ error: "not_found" }, 404);
    }
    if (request.method !== "POST") {
      return json({ error: "method_not_allowed" }, 405);
    }

    if (path === BRIDGE_PATH) {
      return handleDsToTg(request, env);
    }
    if (path === NEWS_INGEST_PATH) {
      return handleNewsIngest(request, env);
    }
    if (path === NEWS_PUBLISH_PATH) {
      return handleNewsPublish(request, env);
    }
    if (path === THREAD_COMMENT_PATH) {
      return handleDiscordThreadComment(request, env);
    }
    return handleWebhook(request, env);
  },
};
