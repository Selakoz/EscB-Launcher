-- Одноразовая миграция: старая таблица `news`
-- (id INTEGER AUTOINCREMENT, published_at, is_pinned)
-- -> новая схема News Sync (id TEXT UUID, date, excerpt, tags, source, ...).
--
-- Выполнять ТОЛЬКО если в базе уже есть таблица `news` со старыми колонками.
-- Старые данные не удаляются: таблица переименовывается в `news_legacy`.
--
--   npx wrangler d1 execute escapebook-db --remote \
--     --file=infra/news-sync/migrations/001_legacy_news.sql
--
-- После миграции дополнительно примените infra/news-sync/schema.sql
-- (он идемпотентен).
--
-- ВАЖНО: SQLite не поддерживает `IF EXISTS` для ALTER TABLE, поэтому повторный
-- запуск завершится ошибкой — это защита от случайной потери данных.

PRAGMA foreign_keys = ON;

ALTER TABLE news RENAME TO news_legacy;

-- Индекс переезжает вместе с таблицей и сохраняет глобальное имя,
-- поэтому освобождаем имя для нового индекса.
DROP INDEX IF EXISTS idx_news_feed;

CREATE TABLE IF NOT EXISTS news (
    id                  TEXT PRIMARY KEY,
    date                INTEGER NOT NULL,
    title               TEXT NOT NULL,
    excerpt             TEXT NOT NULL,
    body                TEXT NOT NULL,
    image_url           TEXT,
    author              TEXT NOT NULL,
    tags                TEXT NOT NULL DEFAULT '[]',
    pinned              INTEGER NOT NULL DEFAULT 0,
    source              TEXT NOT NULL CHECK (source IN ('discord', 'telegram', 'manual')),
    discord_message_id  TEXT UNIQUE,
    telegram_message_id TEXT UNIQUE
);

CREATE INDEX IF NOT EXISTS idx_news_feed
    ON news (pinned DESC, date DESC);
CREATE INDEX IF NOT EXISTS idx_news_source
    ON news (source);

CREATE TABLE IF NOT EXISTS news_comments (
    id        TEXT PRIMARY KEY,
    news_id   TEXT NOT NULL,
    author    TEXT NOT NULL,
    text      TEXT NOT NULL,
    date      INTEGER NOT NULL,
    source    TEXT NOT NULL CHECK (source IN ('discord', 'telegram')),
    thread_id TEXT,
    FOREIGN KEY (news_id) REFERENCES news (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_news_comments_news
    ON news_comments (news_id, date ASC);
CREATE INDEX IF NOT EXISTS idx_news_comments_thread
    ON news_comments (thread_id);

-- Переносим старые новости. UUID генерируется в формате v4-подобной строки.
INSERT INTO news (
    id, date, title, excerpt, body, image_url, author, tags, pinned, source,
    discord_message_id, telegram_message_id
)
SELECT
    lower(
        hex(randomblob(4)) || '-' ||
        hex(randomblob(2)) || '-4' ||
        substr(hex(randomblob(2)), 2) || '-' ||
        substr('89ab', abs(random() % 4) + 1, 1) ||
        substr(hex(randomblob(2)), 2) || '-' ||
        hex(randomblob(6))
    ),
    CAST(published_at AS INTEGER),
    substr(title, 1, 100),
    substr(body, 1, 300),
    body,
    image_url,
    COALESCE(NULLIF(author, ''), 'Администрация'),
    '[]',
    CASE WHEN is_pinned = 1 THEN 1 ELSE 0 END,
    'manual',
    NULL,
    NULL
FROM news_legacy;

-- news_legacy намеренно оставлена для проверки/отката.
-- Удалить вручную после проверки:
--   DROP TABLE news_legacy;
