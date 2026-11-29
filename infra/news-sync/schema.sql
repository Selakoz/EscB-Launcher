-- EscapeBook News Sync — схема D1 (SQLite).
--
-- Новые базы:
--   npx wrangler d1 execute escapebook-db --remote --file=infra/news-sync/schema.sql
--
-- Существующие базы со старой таблицей `news`
-- (published_at / is_pinned, INTEGER id):
--   сначала выполните ОДИН раз миграцию
--   infra/news-sync/migrations/001_legacy_news.sql, затем этот файл.
--
-- Держите определения в синхроне с infra/shared/schema.sql.
PRAGMA foreign_keys = ON;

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
