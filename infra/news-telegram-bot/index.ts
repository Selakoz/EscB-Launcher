import "dotenv/config";

import axios from "axios";
import TelegramBot from "node-telegram-bot-api";

const TELEGRAM_BOT_TOKEN = requireEnv("TELEGRAM_BOT_TOKEN");
const NEWS_CHAT_ID = requireEnv("TELEGRAM_NEWS_CHAT_ID");
const WORKER_URL = requireEnv("WORKER_URL").replace(/\/+$/, "");
const BRIDGE_SECRET = requireEnv("BRIDGE_SECRET");

const MAX_MEDIA_BYTES = 5 * 1024 * 1024;
const DEFAULT_AUTHOR = "Администрация";

interface TelegramMedia {
  url: string;
  size: number;
  type: string;
}

const bot = new TelegramBot(TELEGRAM_BOT_TOKEN, { polling: false });

bot.on("channel_post", (message) => {
  void handlePost(message).catch((err) => {
    console.error("[telegram] channel_post failed:", errorText(err));
  });
});

bot.on("message", (message) => {
  void handlePost(message).catch((err) => {
    console.error("[telegram] message failed:", errorText(err));
  });
});

bot.on("polling_error", (err) => {
  console.error("[telegram] polling error:", errorText(err));
});

async function handlePost(message: TelegramBot.Message): Promise<void> {
  if (message.from?.is_bot === true) return;
  if (!isNewsChat(message.chat)) return;

  const text = (message.text ?? message.caption ?? "").trim();
  if (text.length === 0) {
    console.warn(`[telegram] skip empty news message ${message.message_id}`);
    return;
  }

  const media = await extractMedia(message);
  const author = message.from?.username?.trim() || DEFAULT_AUTHOR;

  const result = await postJson("/api/news/ingest", {
    source: "telegram",
    telegram_message_id: String(message.message_id),
    discord_message_id: null,
    author,
    text,
    ...(media !== undefined ? { media } : {}),
  });

  if (!result.ok) {
    console.error(
      `[telegram] ingest failed (${result.status}):`,
      JSON.stringify(result.data)
    );
    return;
  }

  if (result.data?.skipped === true) {
    console.log(
      `[telegram] duplicate message ${message.message_id}; skipped`
    );
    return;
  }

  const newsId =
    typeof result.data?.news_id === "string" ? result.data.news_id : null;
  if (newsId === null) {
    console.error("[telegram] ingest response has no news_id");
    return;
  }

  console.log(
    `[telegram] news ${newsId} <- message ${message.message_id}`
  );
}

async function extractMedia(
  message: TelegramBot.Message
): Promise<TelegramMedia | undefined> {
  if (message.document !== undefined) {
    return buildMedia(
      message.document.file_id,
      message.document.file_size,
      message.document.mime_type ?? "application/octet-stream"
    );
  }

  const photo = message.photo?.[message.photo.length - 1];
  if (photo !== undefined) {
    return buildMedia(photo.file_id, photo.file_size, "image/jpeg");
  }

  return undefined;
}

async function buildMedia(
  fileId: string,
  knownSize: number | undefined,
  type: string
): Promise<TelegramMedia | undefined> {
  let file: TelegramBot.File;

  try {
    file = await bot.getFile(fileId);
  } catch (err) {
    console.warn("[telegram] getFile failed:", errorText(err));
    return undefined;
  }

  const size = file.file_size ?? knownSize ?? 0;
  if (size > MAX_MEDIA_BYTES) {
    console.warn(`[telegram] media ${fileId} is larger than 5 MB; skipped`);
    return undefined;
  }

  if (typeof file.file_path !== "string" || file.file_path.length === 0) {
    return undefined;
  }

  // Telegram Bot API отдаёт файлы только по URL с токеном. URL не логируем.
  return {
    url: `https://api.telegram.org/file/bot${TELEGRAM_BOT_TOKEN}/${file.file_path}`,
    size,
    type,
  };
}

function isNewsChat(chat: TelegramBot.Chat): boolean {
  if (NEWS_CHAT_ID.startsWith("@")) {
    const expected = NEWS_CHAT_ID.slice(1).toLowerCase();
    return (chat.username ?? "").toLowerCase() === expected;
  }
  return String(chat.id) === NEWS_CHAT_ID;
}

interface WorkerResult {
  ok: boolean;
  status: number;
  data: Record<string, unknown> | null;
}

async function postJson(
  pathname: string,
  body: unknown
): Promise<WorkerResult> {
  try {
    const response = await axios.post(`${WORKER_URL}${pathname}`, body, {
      headers: {
        "content-type": "application/json",
        "x-bridge-secret": BRIDGE_SECRET,
      },
      timeout: 30_000,
      validateStatus: () => true,
    });

    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      data: isRecord(response.data) ? response.data : null,
    };
  } catch (err) {
    console.error(`[telegram] POST ${pathname} failed:`, errorText(err));
    return { ok: false, status: 0, data: null };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (value === undefined || value.length === 0) {
    throw new Error(`Environment variable ${name} is required`);
  }
  return value;
}

function errorText(err: unknown): string {
  if (axios.isAxiosError(err)) {
    const status = err.response ? ` (${err.response.status})` : "";
    return `${err.message}${status}`;
  }
  return err instanceof Error ? err.message : String(err);
}

async function main(): Promise<void> {
  const me = await bot.getMe();
  console.log(`[telegram] logged in as @${me.username ?? me.id}`);
  console.log(`[telegram] news chat: ${NEWS_CHAT_ID}`);

  await bot.startPolling();
  console.log("[telegram] polling started");
}

function shutdown(): void {
  console.log("[telegram] shutting down");
  void bot.stopPolling().finally(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

void main().catch((err) => {
  console.error("[telegram] fatal:", errorText(err));
  process.exit(1);
});
