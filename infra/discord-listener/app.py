"""EscapeBook Discord listener (Hugging Face Space, Docker).

Listens to a single Discord channel via the official discord.py bot client
(Message Content Intent required) and forwards every non-bot message to the
Cloudflare telegram-bridge-worker. The worker unifies delivery into one
Telegram group, forwards media and preserves reply threads. The Telegram bot
token NEVER touches this script — it stays in Cloudflare secrets.

Environment variables:
- DS_BOT_TOKEN        : Discord bot token (Message Content Intent enabled)
- DISCORD_CHANNEL_ID  : only messages from this channel are forwarded
- AUTH_WORKER_URL     : base URL of the telegram-bridge-worker
                        (e.g. https://escapebook-tg-bridge.<account>.workers.dev)
- BRIDGE_SECRET       : (optional) shared secret sent as x-bridge-secret header
                        when the worker has BRIDGE_SECRET configured
- PORT                : health endpoint port (default 7860, required by HF)

Diagnostics: a tiny HTTP server answers GET / on PORT. Hugging Face marks a
Docker Space as "Runtime error" when nothing listens on the app port, so this
endpoint is what keeps the bridge alive. It also reports bot readiness, which
is the fastest way to check DS->TG from the outside.
"""

import json
import os
import re
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import discord
import requests
from dotenv import load_dotenv

load_dotenv()

# Gradio 6 включает SSR по умолчанию; при медленном старте это даёт таймауты
# health-check на стороне HF. Наш UI — статическая страница статуса.
os.environ.setdefault("GRADIO_SSR_MODE", "false")

# Консоль/логгер Space может быть не в UTF-8: без этого emoji в log() бросают
# UnicodeEncodeError и роняют процесс.
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[union-attr]
    except (AttributeError, OSError):
        pass

# ZeroGPU: Space работает на бесплатном ZeroGPU, и HF требует, чтобы хотя бы один
# обработчик, ЗАРЕГИСТРИРОВАННЫЙ в Gradio (.click/.load), был помечен @spaces.GPU.
# Проверка обходит зарегистрированные обработчики, а не модуль: декоратор на
# функции, которую никто не привязал к UI, ошибку не снимает. Приложение без
# Gradio тоже не проходит — поэтому ниже поднимается минимальный UI, а Discord
# остаётся отдельным потоком.
try:
    import spaces  # type: ignore[import-not-found]

    _zerogpu = True
except ImportError:  # локальный запуск / обычный Docker — ZeroGPU не нужен
    spaces = None  # type: ignore[assignment]
    _zerogpu = False

if _zerogpu:

    @spaces.GPU(duration=1)
    def _gpu_ping() -> str:
        """Заглушка для сканера ZeroGPU: GPU мосту не нужен."""
        return "ok"

else:

    def _gpu_ping() -> str:
        return "ok"

intents = discord.Intents.default()
intents.message_content = True

client = discord.Client(intents=intents)

BRIDGE_PATH = "/bridge/ds-to-tg"
NEWS_PUBLISH_PATH = "/bridge/news-publish"
THREAD_COMMENT_PATH = "/bridge/discord-thread-comment"
REQUEST_TIMEOUT_SECONDS = 15
HEALTH_PORT = int(os.getenv("PORT") or "7860")

# Канал новостей задаётся секретом Space; значение по умолчанию — боевой канал,
# чтобы мост не молчал, пока переменную не добавили.
DEFAULT_NEWS_CHANNEL_ID = "1233818221421924354"

STARTED_AT = time.time()
# Каналы, о которых уже предупредили (чтобы не спамить лог каждым сообщением).
_SEEN_CHANNELS: set[str] = set()


def log(message: str) -> None:
    """Печать с меткой времени и принудительным сбросом буфера.

    В Docker stdout — не терминал, поэтому print() без flush=True копится в
    буфере и логи Space выглядят пустыми. flush=True делает диагностику
    видимой сразу.
    """
    print(f"[{time.strftime('%H:%M:%S')}] {message}", flush=True)


def worker_base_url() -> str:
    return (os.getenv("AUTH_WORKER_URL") or "").rstrip("/")


def attachments_payload(message: discord.Message) -> list:
    """Вложения Discord в формате, который понимает воркер."""
    result = []
    for attachment in message.attachments:
        result.append(
            {
                "url": attachment.url,
                "filename": attachment.filename,
                "content_type": attachment.content_type or "",
            }
        )
    return result


def parse_discord_mentions(text: str, message: discord.Message) -> str:
    """Заменяет Discord-упоминания на читаемый текст.

    <@123> / <@!123> -> @display_name, <@&123> -> @role_name.

    Сначала берём уже разобранные кэши самого сообщения
    (`message.mentions` / `message.role_mentions`): они заполняются всегда,
    даже если участника нет в кэше гильдии. Гильдия — вторая попытка,
    `@user_<id>` / `@role_<id>` — последняя, чтобы текст не терялся.
    """
    if not text or "<@" not in text:
        return text

    users = {
        str(user.id): getattr(user, "display_name", None) or user.name
        for user in message.mentions
    }
    roles = {str(role.id): role.name for role in message.role_mentions}
    guild = message.guild

    def replace_user(match) -> str:
        user_id = match.group(1)
        if user_id in users:
            return f"@{users[user_id]}"
        if guild is not None:
            member = guild.get_member(int(user_id))
            if member is not None:
                return f"@{getattr(member, 'display_name', None) or member.name}"
        return f"@user_{user_id}"

    def replace_role(match) -> str:
        role_id = match.group(1)
        if role_id in roles:
            return f"@{roles[role_id]}"
        if guild is not None:
            role = guild.get_role(int(role_id))
            if role is not None:
                return f"@{role.name}"
        return f"@role_{role_id}"

    # Роли — первыми: `<@&id>` иначе не матчится, но так намерение очевиднее.
    text = re.sub(r"<@&(\d+)>", replace_role, text)
    text = re.sub(r"<@!?(\d+)>", replace_user, text)
    return text


def post_to_worker(path: str, payload: dict, label: str) -> None:
    """POST в воркер с логированием результата (для новых news-роутов)."""
    worker_url = worker_base_url()
    if not worker_url:
        log(f"❌ AUTH_WORKER_URL is not set; {label} dropped")
        return

    headers = {"Content-Type": "application/json"}
    bridge_secret = os.getenv("BRIDGE_SECRET")
    if bridge_secret:
        headers["x-bridge-secret"] = bridge_secret

    try:
        response = requests.post(
            worker_url + path,
            json=payload,
            headers=headers,
            timeout=REQUEST_TIMEOUT_SECONDS,
        )
        if response.ok:
            log(f"✅ {label}: {response.text[:200]}")
        else:
            log(f"⚠️ {label} HTTP {response.status_code}: {response.text[:200]}")
    except requests.RequestException as exc:
        log(f"❌ {label} failed: {exc.__class__.__name__}: {exc}")


def handle_news_post(message: discord.Message) -> None:
    """Пост в #news: воркер создаст тред, зеркало в Telegram и кнопку."""
    text = parse_discord_mentions((message.content or "").strip(), message)
    attachments = attachments_payload(message)
    if not text and not attachments:
        return

    title = text.splitlines()[0][:100] if text else "Новость"
    image_url = next(
        (
            attachment["url"]
            for attachment in attachments
            if (attachment["content_type"] or "").startswith("image/")
        ),
        None,
    )
    tags = re.findall(r"#[\wа-яёА-ЯЁ-]+", text, re.IGNORECASE)

    payload = {
        "source": "discord",
        "discord_message_id": str(message.id),
        "telegram_message_id": None,
        "author": getattr(message.author, "display_name", None)
        or message.author.name,
        "title": title,
        "text": text,
        "image_url": image_url,
        "tags": tags,
    }

    log(f"📰 News post {message.id}: {title[:40]!r} (media: {len(attachments)})")
    threading.Thread(
        target=post_to_worker,
        args=(NEWS_PUBLISH_PATH, payload, f"News publish {message.id}"),
        daemon=True,
    ).start()


def handle_news_thread_comment(message: discord.Message) -> None:
    """Комментарий в треде новости: цитатой в Telegram-пост."""
    text = parse_discord_mentions((message.content or "").strip(), message)
    attachments = attachments_payload(message)
    if not text and not attachments:
        return

    payload = {
        "thread_id": str(message.channel.id),
        "comment_id": str(message.id),
        "author": str(message.author),
        "author_nick": getattr(message.author, "display_name", None)
        or message.author.name,
        "text": text,
        "attachments": attachments,
    }

    log(
        f"💬 News comment {message.id} in thread {message.channel.id} "
        f"from {payload['author_nick']}"
    )
    threading.Thread(
        target=post_to_worker,
        args=(THREAD_COMMENT_PATH, payload, f"Thread comment {message.id}"),
        daemon=True,
    ).start()


def forward_to_worker(
    ds_id: str,
    ds_username: str,
    ds_nick: str,
    text: str,
    message_id: int,
    attachments: list,
    reference_message_id: "str | None",
) -> None:
    worker_url = worker_base_url()
    if not worker_url:
        log("❌ AUTH_WORKER_URL is not set; message dropped")
        return

    payload = {
        "ds_id": ds_id,
        "ds_username": ds_username,
        "ds_nick": ds_nick,
        "text": text,
        "message_id": str(message_id),
        "attachments": attachments,
        "reference_message_id": reference_message_id,
    }

    headers = {"Content-Type": "application/json"}
    # Обязателен, если в воркере настроен BRIDGE_SECRET (иначе HTTP 401).
    bridge_secret = os.getenv("BRIDGE_SECRET")
    if bridge_secret:
        headers["x-bridge-secret"] = bridge_secret

    try:
        log(
            f"📤 Sending to worker: {ds_nick} -> {text[:30]!r} "
            f"(attachments: {len(attachments)}, reply: {reference_message_id is not None})"
        )
        response = requests.post(
            worker_url + BRIDGE_PATH,
            json=payload,
            headers=headers,
            timeout=REQUEST_TIMEOUT_SECONDS,
        )
        if response.ok:
            log(f"✅ Bridge OK for message {message_id}: {response.text[:200]}")
        else:
            log(
                f"⚠️ Bridge HTTP {response.status_code} for message {message_id}: "
                f"{response.text[:200]}"
            )
    except requests.RequestException as exc:
        log(f"❌ Bridge request failed for message {message_id}: {exc.__class__.__name__}: {exc}")


def probe_worker() -> None:
    """Безопасная проверка маршрута воркера при старте (GET не пересылает)."""
    worker_url = worker_base_url()
    if not worker_url:
        log("❌ AUTH_WORKER_URL is not set; DS->TG will not work")
        return
    try:
        response = requests.get(worker_url + BRIDGE_PATH, timeout=10)
        log(f"🔎 Worker reachable: GET {BRIDGE_PATH} -> HTTP {response.status_code}")
        if response.status_code == 404:
            log("⚠️ Worker route missing: deploy telegram-bridge-worker")
    except requests.RequestException as exc:
        log(f"❌ Worker unreachable at {worker_url}: {exc.__class__.__name__}: {exc}")


def status_snapshot() -> str:
    """Текст для страницы Space (без GPU)."""
    return json.dumps(
        {
            "discord_ready": client.is_ready(),
            "bot": str(client.user) if client.user else None,
            "channel_id": os.getenv("DISCORD_CHANNEL_ID"),
            "worker_url": worker_base_url(),
            "uptime_s": int(time.time() - STARTED_AT),
            "zerogpu": _zerogpu,
        },
        ensure_ascii=False,
        indent=2,
    )


class _HealthHandler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802 (stdlib naming)
        body = json.dumps(
            {
                "ok": True,
                "discord_ready": client.is_ready(),
                "bot": str(client.user) if client.user else None,
                "channel_id": os.getenv("DISCORD_CHANNEL_ID"),
                "worker_url": worker_base_url(),
                "uptime_s": int(time.time() - STARTED_AT),
            }
        ).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt: str, *args) -> None:  # silence per-request noise
        return


def start_health_server() -> None:
    try:
        server = ThreadingHTTPServer(("0.0.0.0", HEALTH_PORT), _HealthHandler)
    except OSError as exc:
        log(f"⚠️ Health endpoint not started on :{HEALTH_PORT}: {exc}")
        return
    threading.Thread(target=server.serve_forever, daemon=True).start()
    log(f"🩺 Health endpoint listening on :{HEALTH_PORT}")


def _build_ui():
    """Минимальный Gradio-интерфейс.

    Нужен по двум причинам: (1) ZeroGPU находит GPU-функцию только среди
    обработчиков, зарегистрированных в Gradio; (2) Gradio сам занимает порт
    7860, который требует HF, и отдаёт страницу статуса моста.
    """
    import gradio as gr

    with gr.Blocks(title="EscapeBook Discord → Telegram bridge") as demo:
        gr.Markdown(
            "### EscapeBook: Discord → Telegram bridge\n"
            "Служебная страница. Мост работает в фоне; здесь только статус."
        )
        status_box = gr.Textbox(label="Status", value=status_snapshot, lines=10)
        with gr.Row():
            gr.Button("Refresh status").click(fn=status_snapshot, outputs=status_box)
            # Единственная причина существования кнопки — зарегистрировать
            # @spaces.GPU-обработчик, которого требует ZeroGPU.
            gr.Button("GPU check").click(fn=_gpu_ping, outputs=status_box)
    return demo


def start_ui_blocking() -> bool:
    """Запускает Gradio в ГЛАВНОМ потоке и блокирует его.

    Gradio 6 при старте поднимает Node/SSR-сервер, а он требует main thread
    («signal only works in main thread»), поэтому Discord уходит в фоновый
    поток, а порт 7860 занимает Gradio. Возвращает False, если gradio нет —
    тогда вызывающий поднимает простой health-endpoint.
    """
    try:
        demo = _build_ui()
    except Exception as exc:  # noqa: BLE001 — отсутствие gradio не должно ломать мост
        log(f"⚠️ Gradio UI unavailable ({exc.__class__.__name__}: {exc})")
        return False

    log(f"🖥️ Gradio UI starting on :{HEALTH_PORT}")
    try:
        try:
            demo.launch(server_name="0.0.0.0", server_port=HEALTH_PORT, ssr_mode=False)
        except TypeError:  # старые версии Gradio без ssr_mode
            demo.launch(server_name="0.0.0.0", server_port=HEALTH_PORT)
    except Exception as exc:  # noqa: BLE001
        log(f"❌ Gradio launch failed: {exc.__class__.__name__}: {exc}")
        # Без слушающего порта Space уйдёт в Runtime error — держим 7860 живым.
        start_health_server()
        while True:
            time.sleep(3600)
    return True



@client.event
async def on_ready() -> None:
    log(f"✅ Discord bot is ready: {client.user} (id {getattr(client.user, 'id', '?')})")
    log(f"📡 Monitoring channel ID: {os.getenv('DISCORD_CHANNEL_ID')}")
    news_channel = os.getenv("DS_NEWS_CHANNEL_ID") or DEFAULT_NEWS_CHANNEL_ID
    source = "env" if os.getenv("DS_NEWS_CHANNEL_ID") else "default"
    log(f"📰 News channel ID: {news_channel} (source: {source})")
    log(f"🧩 message_content intent requested: {intents.message_content}")
    log(f"🔗 Worker: {worker_base_url()}{BRIDGE_PATH}")


@client.event
async def on_message(message: discord.Message) -> None:
    if message.author.bot:
        return

    expected_channel = os.getenv("DISCORD_CHANNEL_ID") or ""
    news_channel = os.getenv("DS_NEWS_CHANNEL_ID") or DEFAULT_NEWS_CHANNEL_ID
    actual_channel = str(message.channel.id)
    parent_id = getattr(message.channel, "parent_id", None)

    # CASE 1: комментарий в треде новости (тред под #news).
    # Треды основного чата и любые другие треды сюда не попадают.
    if parent_id is not None and str(parent_id) == news_channel:
        handle_news_thread_comment(message)
        return

    # CASE 2: новый пост в канале новостей.
    if actual_channel == news_channel:
        handle_news_post(message)
        return

    # CASE 3: основной чат — прежняя логика без изменений.
    if actual_channel != expected_channel:
        if actual_channel not in _SEEN_CHANNELS:
            _SEEN_CHANNELS.add(actual_channel)
            log(
                f"⏭️ Ignoring channel {actual_channel} "
                f"(DISCORD_CHANNEL_ID = {expected_channel or '<unset>'})"
            )
        return

    ds_id = str(message.author.id)
    ds_username = message.author.name
    ds_nick = getattr(message.author, "display_name", None) or ds_username
    text = parse_discord_mentions(message.content or "", message)

    # Собираем вложения
    attachments = []
    for attachment in message.attachments:
        attachments.append(
            {
                "url": attachment.url,
                "filename": attachment.filename,
                "content_type": attachment.content_type or "",
            }
        )

    # Проверяем, является ли сообщение ответом
    reference_message_id = None
    if message.reference and message.reference.message_id:
        reference_message_id = str(message.reference.message_id)

    log(
        f"📥 #{getattr(message.channel, 'name', actual_channel)} {ds_nick}: "
        f"text={len(text)} chars, attachments={len(attachments)}, "
        f"reply={reference_message_id is not None}"
    )

    if not text and not attachments:
        # Самая частая причина молчания: Message Content Intent выключен,
        # тогда Discord отдаёт пустой content у любых текстовых сообщений.
        log(
            f"⚠️ Dropped message {message.id}: empty text and no attachments — "
            "check Bot -> Privileged Gateway Intents -> Message Content Intent"
        )
        return

    # Отправляем в фоне, чтобы не блокировать discord-события
    threading.Thread(
        target=forward_to_worker,
        args=(
            ds_id,
            ds_username,
            ds_nick,
            text,
            message.id,
            attachments,
            reference_message_id,
        ),
        daemon=True,
    ).start()


def _run_discord(token: str) -> None:
    try:
        client.run(token)
    except Exception as exc:  # noqa: BLE001 — падение клиента не должно гасить порт
        log(f"❌ Discord client stopped: {exc.__class__.__name__}: {exc}")


def main() -> None:
    token = os.getenv("DS_BOT_TOKEN")
    if not token:
        log("❌ DS_BOT_TOKEN is not set in Secrets")
        raise SystemExit(1)
    if not os.getenv("DISCORD_CHANNEL_ID"):
        log("❌ DISCORD_CHANNEL_ID is not set in Secrets")
        raise SystemExit(1)
    if not worker_base_url():
        log("❌ AUTH_WORKER_URL is not set in Secrets")
        raise SystemExit(1)

    probe_worker()

    # Discord — в фоне: главный поток нужен Gradio (порт 7860 и ZeroGPU-скан).
    discord_thread = threading.Thread(target=_run_discord, args=(token,), daemon=True)
    log("🚀 Starting Discord client...")
    discord_thread.start()

    if start_ui_blocking():
        return

    # Gradio недоступен: отдаём простой JSON и держим процесс живым.
    start_health_server()
    discord_thread.join()


if __name__ == "__main__":
    main()
