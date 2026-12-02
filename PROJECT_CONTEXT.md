# 🎯 EscB Client — Полный контекст проекта (для переноса между чатами)

## 📌 Краткое описание проекта
**EscB Client** — лаунчер для Minecraft-сервера EscapeBook (.NET 8 WinForms, C#) + инфраструктура авторизации и мост чатов Discord ↔ Telegram.

**Репозиторий:** `https://github.com/Selakoz/EscB-Launcher_private` (приватный, исходники)  
**Публичный репо для релизов:** `https://github.com/Selakoz/EscB-Launcher` (только Releases)  
**Основная ветка:** `main`  
**Пользователь:** Selakoz (Fireman777sasha@gmail.com)  
**Модель по умолчанию:** `deepseek-v4.1-flash` (qwen3.8-max только для критичных архитектурных задач)

---

## 🌉 МОСТ МЕССЕНДЖЕРОВ (Discord ↔ Telegram)

### Архитектура
```
Discord Channel ←→ [Python Listener на Hugging Face Space] 
                        ↓ (HTTP POST)
                   [Cloudflare Worker: escapebook-tg-bridge]
                        ↓ (Telegram Bot API + Discord REST API)
                   Telegram Group ←→ Discord Channel
```

### Компоненты

#### 1. Python Listener (`infra/discord-listener/app.py`)
- Хостится на **Hugging Face Space** (`selakoz-escapebook-discord-listener`)
- SDK: Gradio (но используется как Docker-контейнер с Python)
- Библиотеки: `discord.py>=2.3.2`, `requests`, `python-dotenv`
- Использует `discord.Client` (не `commands.Bot`) с `message_content` intent
- Отправляет на воркер payload:
  ```python
  {
    "ds_id": str,           # Discord user ID (Snowflake)
    "ds_username": str,     # Discord username
    "ds_nick": str,         # Discord display_name (серверный ник)
    "text": str,            # текст сообщения
    "message_id": str,      # ID сообщения Discord (для дедупа)
    "attachments": [...],   # [{url, filename, content_type}]
    "reference_message_id": str | None  # ID сообщения, на которое отвечают
  }
  ```
- Отправка в фоне через `threading.Thread(daemon=True)`

#### 2. Cloudflare Worker (`infra/telegram-bridge-worker/src/index.ts`)
- TypeScript, деплой через GitHub Actions (локальный `wrangler deploy` не работает из-за сетевых проблем)
- База данных: **D1** `escapebook-db`
- Роуты:
  - `POST /bridge/ds-to-tg` — Discord → Telegram
  - `POST /telegram/webhook` — Telegram → Discord (webhook от Telegram Bot API)

#### 3. D1 База данных (`escapebook-db`)
Таблицы:
```sql
-- Основная таблица игроков (существует с начала)
CREATE TABLE players (
  ds_id TEXT PRIMARY KEY,
  mc_nickname TEXT,
  tg_id TEXT
);

-- Маппинг сообщений для реплаев
CREATE TABLE message_map_ds_to_tg (
  discord_message_id TEXT PRIMARY KEY,
  telegram_message_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE message_map_tg_to_ds (
  telegram_message_id TEXT PRIMARY KEY,
  discord_message_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  discord_thread_id TEXT  -- добавлено для новостных комментариев
);

-- Для умных разделителей между игроками
CREATE TABLE last_sender (
  chat_id TEXT PRIMARY KEY,
  sender_id TEXT NOT NULL,
  timestamp INTEGER NOT NULL
);

-- Rate limits / dedupe
CREATE TABLE rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER,
  window_end INTEGER
);

-- Новостные треды (для синхронизации комментариев)
CREATE TABLE news_threads (
  news_id TEXT PRIMARY KEY,
  discord_thread_id TEXT NOT NULL UNIQUE,
  discord_post_message_id TEXT NOT NULL UNIQUE,
  telegram_post_message_id TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- Маппинг автофорвардов Telegram (канал → группа обсуждений)
CREATE TABLE news_auto_forwards (
  channel_message_id TEXT PRIMARY KEY,
  discussion_message_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
```

---

### Форматы сообщений

#### Discord → Telegram (все в одну группу `TG_CHAT_ID`)
- **Привязанный игрок:** `> **DiscordNick** (MinecraftNick): текст`
- **Непривязанный:** `> **DiscordNick** (не привязан): текст`
- **Разделитель:** `─────────────────────` добавляется ПЕРЕД сообщением, если:
  - sender_id отличается от предыдущего, ИЛИ
  - прошло >5 минут с последнего сообщения того же sender
- **parse_mode:** `Markdown` (НЕ MarkdownV2, НЕ HTML)
- **Цитирование:** через `>` (Markdown blockquote)

#### Telegram → Discord (в канал `DISCORD_CHANNEL_ID`)
- **Привязанный:** `**TGUsername** (MinecraftNick): текст`
- **Непривязанный:** `**TGUsername**: текст` (без скобок и "не привязан")
- **Разделитель:** аналогично, `─────────────────────` перед сообщением при смене sender/времени
- Отправка через **Discord REST API** (НЕ webhook): `POST /channels/{DISCORD_CHANNEL_ID}/messages` с заголовком `Authorization: Bot {DS_BOT_TOKEN}`

---

### Reply threading (ответы на сообщения)
- При reply в Discord: ищем `reference_message_id` в **ОБЕИХ** таблицах `message_map_ds_to_tg` и `message_map_tg_to_ds` (потому что оригинальное сообщение могло прийти из любого направления)
- Аналогично для reply в Telegram: ищем `reply_to_message.message_id` в обеих таблицах
- Если не найдено — отправляем как обычное сообщение (graceful degradation)
- Все операции с `message_map_*` обёрнуты в `try/catch` — ошибки не блокируют доставку

### Media forwarding
- Discord → Telegram: скачиваем `attachment.url`, отправляем как `sendPhoto` (для изображений) или `sendDocument` (для остальных). Caption только у первого файла.
- Telegram → Discord: `getFile` → скачивание → `multipart/form-data` с `payload_json` + `files[0]`. Лимит 25 МБ для Discord.

### Bot loop guard
- В `/telegram/webhook`: `if (message.from?.is_bot) return json({ok: true, ignored: "bot_message"})` — предотвращает бесконечный цикл

### Deduplication
- По `message_id` в таблице `rate_limits` (окно 5 минут)
- `INSERT OR IGNORE` — если запись уже есть, возвращаем `{ok: true, skipped: true, duplicate: true}`

---

### Секреты и переменные

#### Hugging Face Space (`selakoz-escapebook-discord-listener`)
- `DS_BOT_TOKEN` — токен Discord-бота (Message Content Intent включён)
- `DISCORD_CHANNEL_ID` — ID канала Discord для мониторинга
- `DS_NEWS_CHANNEL_ID` — ID канала новостей Discord
- `AUTH_WORKER_URL` — `https://escapebook-tg-bridge.fireman777sasha.workers.dev` (без слэша в конце!)
- `BRIDGE_SECRET` — shared secret для проверки запросов от Python listener

#### Cloudflare Worker (`escapebook-tg-bridge`)
**Secrets:**
- `TG_BOT_TOKEN` — токен Telegram-бота
- `DS_BOT_TOKEN` — токен Discord-бота (для REST API отправки в канал)
- `BRIDGE_SECRET` — shared secret (проверка через `x-bridge-secret` header)
- `TG_WEBHOOK_SECRET` — для проверки webhook от Telegram (если настроен)

**Variables (в `wrangler.toml` под `[vars]`):**
- `TG_CHAT_ID` — ID Telegram-группы (формат `-100...`). **ВАЖНО:** должен быть в `wrangler.toml`, а не только в Dashboard, иначе `wrangler deploy` из GitHub Actions перезапишет его пустой строкой.
- `DISCORD_CHANNEL_ID` — ID канала Discord для отправки
- `DS_GUILD_ID` — ID сервера Discord
- `DS_NEWS_CHANNEL_ID` — ID канала новостей Discord
- `TG_NEWS_CHANNEL_ID` — ID Telegram-канала новостей (для публикации постов)
- `TG_NEWS_DISCUSSION_ID` — ID Telegram-группы обсуждений (для комментариев)

#### GitHub Actions Secrets (приватный репо)
- `CLOUDFLARE_API_TOKEN` — API токен с правами: `Account → Cloudflare D1 → Edit` и `Account → Workers Scripts → Edit`
- `CLOUDFLARE_ACCOUNT_ID` — ID аккаунта Cloudflare
- `PUBLIC_REPO_PAT` — fine-grained PAT с правами `Contents: Read and write` на публичный репо `Selakoz/EscB-Launcher`

---

### Деплой

#### GitHub Actions Workflows
1. **Deploy escapebook-tg-bridge** — деплой воркера при push в `infra/telegram-bridge-worker/**` или ручном запуске
2. **D1 Migrations** — выполнение SQL из `infra/shared/schema.sql` (часто падает из-за прав токена)
3. **Publish Release to Public Repo** — при публикации релиза в приватном репо автоматически создаёт идентичный релиз в публичном репо с артефактами

#### Ручной деплой (если сеть позволяет)
```cmd
cd infra/telegram-bridge-worker
npx wrangler deploy
```

#### Миграции D1 (через Dashboard, т.к. CLI не работает)
Cloudflare Dashboard → Workers & Pages → D1 → `escapebook-db` → Console → Execute SQL

---

### Telegram Bot настройки (критично!)
- **Privacy Mode:** должен быть **DISABLED** (BotFather → `/mybots` → Bot Settings → Group Privacy → Turn off)
- После изменения — удалить бота из группы и добавить заново (с правами админа)
- Webhook должен указывать на: `https://escapebook-tg-bridge.fireman777sasha.workers.dev/telegram/webhook`
- Проверка: `https://api.telegram.org/bot<TOKEN>/getWebhookInfo`

---

### История проблем и решений

| Проблема | Причина | Решение |
|---|---|---|
| Дублирование сообщений в Telegram | Два запущенных Space (старый + новый) | Удалить дубликаты Space на HF |
| "Игрок" вместо ника | Старый listener слал только `ds_id` без `ds_nick` | Удалить старый Space |
| Сообщения не идут DS→TG | `TG_CHAT_ID` стирался при деплое из Actions | Добавить в `wrangler.toml` + GitHub secret |
| Реплаи на сообщения бота не работают | Lookup только в "своей" таблице | Искать в обеих таблицах `message_map_*` |
| Authentication error 10000 | У токена нет прав D1:Edit | Создать новый токен с нужными правами |
| Pre-release не виден бутстрапером | `/releases/latest` игнорирует pre-release | Снять галочку Pre-release |
| Маленькое окно + огромный текст | Нет DPI awareness | `SetProcessDPIAware()` + manifest PerMonitorV2 |
| HF Space засыпает | Free Spaces засыпают через 48ч без активности | Создан keepalive Worker с cron `*/5 * * * *` |
| TG→DS новости не работают | Тип `message.chat.id` (number) не равен строке | Использовать `String(message.chat.id)` |
| Автофорварды в TG не видны через webhook | Telegram не шлёт webhook для бот-форвардов | Использовать polling `getUpdates` |
| Кнопка "Прокомментировать" пропадает | Кастомные inline кнопки конфликтуют с нативной | Убрать кастомные кнопки из постов канала |

---

## 🖥️ ЛАУНЧЕР (EscB Client)

### Технологии
- .NET 8, Windows Forms, C#
- Кастомные контролы: `RoundedButton`, `RoundedComboBox`
- Тёмная тема: `#04100f`, `#0b211f` (фон), `#f0b429` (золото), `#4cc8d6` (лёд)
- CmlLib.Core 4.1.0 для управления Minecraft

### Ключевые файлы
- `Program.cs` — точка входа (с `SetProcessDPIAware()`)
- `Forms/MainForm.cs` — главное окно
- `Forms/BaseDarkForm.cs` — базовый класс с `AutoScaleMode.Dpi`
- `Forms/SettingsForm.cs` — настройки (выбор модов)
- `Services/ConfigService.cs` — загрузка `config.json`
- `Services/LauncherPaths.cs` — пути (должен читать кастомный путь установки)
- `config.json` — удалённая конфигурация (сборки, опциональные моды)

### EscBBootstrapper (net48)
- Отдельный проект `EscapeBookBootstrapper/`
- Target: `net48` (для работы на Windows без .NET 8)
- Single-file через **Costura.Fody** (НЕ `PublishSingleFile` — не поддерживается в net48)
- Встраивает `EscBUpdater.exe` как ресурс
- Создаёт ярлык `EscB Client.lnk` на рабочем столе после первого запуска
- Проверяет релизы в **публичном** репо `Selakoz/EscB-Launcher`

### EscBUpdater (net48, новый проект)
- Легковесный (< 1 MB) исполнитель обновлений
- Проверяет GitHub → скачивает → переустанавливает → запускает лаунчер
- Сохраняет `user_settings.json`, `.launcher_config.json`, папку `instances/`
- Лог: `%APPDATA%\.escapebook\launcher\updater.log`

### Выбор папки установки
- При первом запуске бутстрапер спрашивает: "Автоматическая установка" (%APPDATA%\.escapebook) или "Выбрать папку вручную"
- Выбор сохраняется в `%LOCALAPPDATA%\EscB\install_path.txt`
- `LauncherPaths.cs` читает этот файл и fallback'ится на APPDATA

### Кнопка "Сайт"
- Текст: "🌐 Сайт"
- Открывает `https://escapebook.site/` в браузере по умолчанию
- Debounce 1 секунда, tooltip с URL
- Цвета бренда

---

## 📦 ПУБЛИКАЦИЯ РЕЛИЗОВ (приватный → публичный репо)

### Архитектура
- **Исходный код**: приватный репо `Selakoz/EscB-Launcher_private`
- **Релизы для игроков**: публичный репо `Selakoz/EscB-Launcher` (вкладка Releases)
- Конкуренты видят только бинарники, исходники защищены

### Workflow
- Файл: `.github/workflows/publish-release-to-public.yml`
- Триггер: `release: published` (когда релиз публикуется в приватном репо)
- Действия:
  1. Собирает `EscBClient.zip` и `EscapeBookBootstrapper.exe`
  2. Создаёт релиз с тем же тегом в публичном репо
  3. Загружает оба ассета

### Как опубликовать релиз
1. В приватном репо создай Release с тегом (например, `v1.0.0`)
2. Прикрепи любые файлы (опционально — workflow сам соберёт)
3. Нажми **Publish release**
4. Workflow автоматически создаст идентичный релиз в публичном репо через 2-3 минуты

### Важно
- Загрузчик использует `/releases/latest` API, который **игнорирует prereleases**
- Чтобы релиз был виден игрокам, **сними галочку "Set as a pre-release"** при публикации
- Для тестирования можно использовать prerelease, но игроки его не увидят

---

## 🕐 KEEPALIVE WORKER (Hugging Face Space)

### Назначение
Бесплатные Hugging Face Spaces засыпают после периода неактивности. Этот воркер отправляет GET-запрос каждые 5 минут (`*/5 * * * *`), чтобы поддерживать Space в активном состоянии и обеспечить бесперебойную пересылку Discord → Telegram.

### Конфигурация
- **Путь**: `infra/hf-keepalive-worker/`
- **Worker name**: `escapebook-hf-keepalive`
- **Переменные**: `HF_SPACE_URL` хранится строго в `wrangler.toml` в секции `[vars]`
- **Секреты**: Не требуются
- **Cron**: `*/5 * * * *` (каждые 5 минут)

### Проверка
1. Открой `https://escapebook-hf-keepalive.fireman777sasha.workers.dev/ping` → ожидаемый ответ: `{"ok": true, "status": 200, ...}`
2. Cloudflare Dashboard → Workers → `escapebook-hf-keepalive` → Logs → Real-time logs → должно появляться `[Keepalive] ... ok=true` каждые 5 минут

---

## 📝 TODO / Известные проблемы

1. **Мост:**
   - [ ] Проверить, что все таблицы D1 созданы (выполнить SQL в Console)
   - [ ] Протестировать реплаи в обе стороны после создания таблиц
   - [ ] Убедиться, что `TG_CHAT_ID` в `wrangler.toml` не пустой

2. **Лаунчер:**
   - [ ] Загрузить новые релизы на GitHub (текущие файлы в `publish/` устарели)
   - [ ] Проверить DPI на мониторе с 125%/150% масштабированием
   - [ ] Протестировать выбор папки установки (удалить `%LOCALAPPDATA%\EscB`)
   - [ ] Проверить работу EscBUpdater через ярлык

3. **Безопасность:**
   - [ ] Удалить `register.js` с диска (содержит токен в открытом виде)
   - [ ] Перегенерировать токен Discord-бота в Developer Portal

4. **Архитектура (долгосрочно):**
   - [ ] Серверный плагин авторизации для NeoForge (Mac/Linux игроки)
   - [ ] Синхронизация редактирования/удаления сообщений (только DS→TG, т.к. Telegram не шлёт события edit/delete пользовательских сообщений в группах)

---

## 🚀 Команды для быстрой работы

```cmd
# Сборка всего
cd C:\Users\FireM\Desktop\additional\launcher
dotnet build EscapeBook.sln -c Release

# Публикация лаунчера
dotnet publish EscapeBook.csproj -c Release -r win-x64 --self-contained false -o publish/client
powershell -Command "Compress-Archive -Path publish/client/* -DestinationPath publish/EscBClient.zip -Force"

# Публикация бутстрапера
dotnet publish EscapeBookBootstrapper/EscapeBookBootstrapper.csproj -c Release -r win-x64 --self-contained false -o publish/bootstrapper

# Git
git add .
git commit -m "..."
git push

# Очистка для тестов (с бекапом)
powershell -ExecutionPolicy Bypass -File cleanup-for-test.ps1
```

---

## 📌 Правила работы с OpenCode

1. **Модель:** `deepseek-v4.1-flash` по умолчанию. `qwen3.8-max` только для сложных архитектурных задач.
2. **В промптах всегда указывать конкретные файлы** в "Context & Files to Inspect" — иначе агент читает слишком много.
3. **Запрещать трогать** C# файлы лаунчера при работе с мостом, и наоборот.
4. **Требовать `dotnet build`** после любых правок C# кода.
5. **Требовать `npx tsc --noEmit`** после правок TypeScript.
6. **Не использовать `PublishSingleFile`** для net48 — только Costura.Fody.
7. **Все UI строки на русском.**
8. **При деплое через GitHub Actions** помнить: `wrangler deploy` перезаписывает Dashboard Variables значениями из `wrangler.toml` — поэтому `TG_CHAT_ID` должен быть в toml.
9. **При создании нового релиза** в приватном репо — workflow автоматически публикует его в публичный репо.
10. **Hugging Face Space** должен быть публичным и пинговаться каждые 5 минут через keepalive Worker.

---

## 🔒 Безопасность

### Приватный репо (`EscB-Launcher_private`)
- Исходный код лаунчера, воркеров, инфраструктуры
- GitHub Actions секреты: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `PUBLIC_REPO_PAT`

### Публичный репо (`EscB-Launcher`)
- Только вкладка Releases с бинарниками (`EscBClient.zip`, `EscapeBookBootstrapper.exe`)
- README.md с инструкцией по установке
- Issues и Discussions отключены (фидбек через Discord/Telegram)

### Токены и секреты
- `PUBLIC_REPO_PAT` — fine-grained, только для публичного репо (если утечёт — приватный в безопасности)
- `DS_BOT_TOKEN`, `TG_BOT_TOKEN` — в Cloudflare Secrets (не в коде)
- `BRIDGE_SECRET` — синхронизирован между HF Space и Cloudflare Worker

---

*Документ создан 02.12.2026. Актуален для коммита ~`latest`.*