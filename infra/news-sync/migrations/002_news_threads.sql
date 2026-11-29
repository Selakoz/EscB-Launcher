-- EscapeBook News Sync — миграция 002: треды комментариев Discord <-> Telegram.
--
-- Применить ОДИН раз (SQLite не поддерживает ADD COLUMN IF NOT EXISTS):
--   npx wrangler d1 execute escapebook-db --remote --file=infra/news-sync/migrations/002_news_threads.sql
-- или вручную: Cloudflare Dashboard -> D1 -> escapebook-db -> Console (по одному запросу).
--
-- Повторный запуск блока ALTER даст "duplicate column name: discord_thread_id" —
-- это значит, что миграция уже применена, действие не требуется.

-- 1. Таблица соответствий: новость -> тред Discord -> пост в Telegram.
CREATE TABLE IF NOT EXISTS news_threads (
  news_id TEXT PRIMARY KEY,
  discord_thread_id TEXT NOT NULL UNIQUE,
  discord_post_message_id TEXT NOT NULL UNIQUE,
  telegram_post_message_id TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_nt_thread ON news_threads(discord_thread_id);
CREATE INDEX IF NOT EXISTS idx_nt_tg ON news_threads(telegram_post_message_id);
CREATE INDEX IF NOT EXISTS idx_nt_ds_post ON news_threads(discord_post_message_id);

-- 2. Контекст треда для вложенных ответов Telegram -> Discord.
--    NULL у обычных сообщений основного чата.
ALTER TABLE message_map_tg_to_ds ADD COLUMN discord_thread_id TEXT;

CREATE INDEX IF NOT EXISTS idx_map_tg_thread ON message_map_tg_to_ds(discord_thread_id);
