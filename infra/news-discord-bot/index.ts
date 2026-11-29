import "dotenv/config";

import { promises as fs } from "node:fs";
import path from "node:path";

import axios from "axios";
import {
  ChannelType,
  Client,
  GatewayIntentBits,
  Message,
} from "discord.js";

const DISCORD_TOKEN = requireEnv("DISCORD_TOKEN");
const NEWS_CHANNEL_ID = requireEnv("NEWS_CHANNEL_ID");
const WORKER_URL = requireEnv("WORKER_URL").replace(/\/+$/, "");
const BRIDGE_SECRET = requireEnv("BRIDGE_SECRET");

const AUTO_CREATE_THREAD =
  (process.env.AUTO_CREATE_THREAD ?? "true").trim().toLowerCase() !== "false";
const STATE_FILE = path.resolve(
  process.env.STATE_FILE?.trim() || "data/news-map.json"
);

const MAX_MEDIA_BYTES = 5 * 1024 * 1024;
const THREAD_PREFIX = "Комментарии: ";

interface BotState {
  /** discord message id -> news id */
  byMessage: Record<string, string>;
  /** discord thread id -> news id */
  byThread: Record<string, string>;
}

let state: BotState = { byMessage: {}, byThread: {} };
let saveChain: Promise<void> = Promise.resolve();

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

client.once("ready", (readyClient) => {
  console.log(`[discord] logged in as ${readyClient.user.tag}`);
  console.log(`[discord] news channel: ${NEWS_CHANNEL_ID}`);
  console.log(`[discord] auto-create threads: ${AUTO_CREATE_THREAD}`);
});

client.on("messageCreate", (message) => {
  void handleMessage(message).catch((err) => {
    console.error("[discord] message handling failed:", errorText(err));
  });
});

async function handleMessage(message: Message): Promise<void> {
  if (message.author.bot) return;

  if (message.channel.isThread()) {
    await handleThreadComment(message);
    return;
  }

  if (message.channelId !== NEWS_CHANNEL_ID) return;
  await handleNewsPost(message);
}

async function handleNewsPost(message: Message): Promise<void> {
  const text = message.content.trim();
  if (text.length === 0) {
    console.warn(`[discord] skip empty news message ${message.id}`);
    return;
  }

  const attachment = message.attachments.first();
  const includeMedia = attachment !== undefined && attachment.size <= MAX_MEDIA_BYTES;

  if (attachment !== undefined && !includeMedia) {
    console.warn(
      `[discord] attachment ${attachment.id} is larger than 5 MB; skipped`
    );
  }

  const result = await postJson("/api/news/ingest", {
    source: "discord",
    discord_message_id: message.id,
    telegram_message_id: null,
    author: message.author.username,
    text,
    ...(includeMedia && attachment !== undefined
      ? {
          media: {
            url: attachment.url,
            size: attachment.size,
            type: attachment.contentType ?? undefined,
          },
        }
      : {}),
  });

  if (!result.ok) {
    console.error(
      `[discord] ingest failed (${result.status}):`,
      JSON.stringify(result.data)
    );
    return;
  }

  if (result.data?.skipped === true) {
    console.log(`[discord] duplicate news message ${message.id}; skipped`);
    return;
  }

  const newsId =
    typeof result.data?.news_id === "string" ? result.data.news_id : null;
  if (newsId === null) {
    console.error("[discord] ingest response has no news_id");
    return;
  }

  state.byMessage[message.id] = newsId;
  await saveState();
  console.log(`[discord] news ${newsId} <- message ${message.id}`);

  if (AUTO_CREATE_THREAD) {
    await createNewsThread(message, text, newsId);
  }
}

async function createNewsThread(
  message: Message,
  text: string,
  newsId: string
): Promise<void> {
  if (!message.inGuild()) return;

  if (
    message.channel.type !== ChannelType.GuildText &&
    message.channel.type !== ChannelType.GuildAnnouncement
  ) {
    console.warn(
      `[discord] channel ${message.channelId} does not support threads`
    );
    return;
  }

  try {
    const thread = await message.startThread({
      name: buildThreadName(text),
      autoArchiveDuration: 10080,
      reason: "EscapeBook news comments",
    });

    state.byThread[thread.id] = newsId;
    await saveState();
    console.log(`[discord] thread ${thread.id} -> news ${newsId}`);
  } catch (err) {
    // Most often: missing "Create Public Threads" permission.
    console.error(
      `[discord] failed to create thread for message ${message.id}:`,
      errorText(err)
    );
  }
}

async function handleThreadComment(message: Message): Promise<void> {
  const channel = message.channel;
  if (!channel.isThread()) return;
  if (channel.parentId !== NEWS_CHANNEL_ID) return;

  const text = message.content.trim();
  if (text.length === 0) return;

  let newsId = state.byThread[channel.id];

  if (newsId === undefined) {
    const starter = await channel.fetchStarterMessage().catch(() => null);
    if (starter !== null) {
      newsId = state.byMessage[starter.id] ?? (await findNewsIdByMessage(starter.id));
    }
  }

  if (newsId === undefined) {
    console.warn(
      `[discord] thread ${channel.id}: news id not found; comment skipped`
    );
    return;
  }

  state.byThread[channel.id] = newsId;
  await saveState();

  const result = await postJson(
    `/api/news/${encodeURIComponent(newsId)}/comments`,
    {
      source: "discord",
      author: message.author.username,
      text,
      thread_id: channel.id,
    }
  );

  if (!result.ok) {
    console.error(
      `[discord] comment failed (${result.status}):`,
      JSON.stringify(result.data)
    );
    return;
  }

  const threadRequest = result.data?.discord_thread;
  if (isRecord(threadRequest) && threadRequest.required === true) {
    console.warn(
      `[discord] worker asked to create thread for news ${newsId}, but the comment already has thread_id ${channel.id}`
    );
  }
}

/**
 * Fallback after a bot restart when the JSON state file was lost:
 * the public feed contains discord_message_id, so find our news there.
 */
async function findNewsIdByMessage(
  discordMessageId: string
): Promise<string | undefined> {
  const result = await requestWorker("GET", "/api/news");
  if (!result.ok || result.data === null) return undefined;

  const items = result.data.items;
  if (!Array.isArray(items)) return undefined;

  const found = items.find(
    (item): item is Record<string, unknown> =>
      isRecord(item) && item.discord_message_id === discordMessageId
  );

  if (found === undefined || typeof found.id !== "string") return undefined;

  state.byMessage[discordMessageId] = found.id;
  await saveState();
  return found.id;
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
  return requestWorker("POST", pathname, body);
}

async function requestWorker(
  method: "GET" | "POST",
  pathname: string,
  body?: unknown
): Promise<WorkerResult> {
  try {
    const response = await axios.request({
      method,
      url: `${WORKER_URL}${pathname}`,
      data: body,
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
    console.error(`[discord] ${method} ${pathname} failed:`, errorText(err));
    return { ok: false, status: 0, data: null };
  }
}

function buildThreadName(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const maxTitleChars = 100 - THREAD_PREFIX.length;
  const title = Array.from(flat).slice(0, maxTitleChars).join("");
  return `${THREAD_PREFIX}${title}`;
}

async function loadState(): Promise<void> {
  try {
    const raw = await fs.readFile(STATE_FILE, "utf8");
    const parsed = JSON.parse(raw) as Partial<BotState>;

    state = {
      byMessage: stringRecord(parsed.byMessage),
      byThread: stringRecord(parsed.byThread),
    };

    console.log(
      `[discord] state loaded: ${Object.keys(state.byMessage).length} messages, ${Object.keys(state.byThread).length} threads`
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn("[discord] state load failed:", errorText(err));
    }
  }
}

function saveState(): Promise<void> {
  saveChain = saveChain
    .then(async () => {
      await fs.mkdir(path.dirname(STATE_FILE), { recursive: true });
      await fs.writeFile(STATE_FILE, JSON.stringify(state, null, 2), "utf8");
    })
    .catch((err) => {
      console.error("[discord] state save failed:", errorText(err));
    });
  return saveChain;
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string") result[key] = item;
  }
  return result;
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
  await loadState();
  await client.login(DISCORD_TOKEN);
}

function shutdown(): void {
  console.log("[discord] shutting down");
  client.destroy();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

void main().catch((err) => {
  console.error("[discord] fatal:", errorText(err));
  process.exit(1);
});
