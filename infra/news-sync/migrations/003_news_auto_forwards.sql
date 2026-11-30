-- EscapeBook News Sync — миграция 003: карта автопересылок поста канала в группу.
--
-- Зачем: в привязанной группе обсуждения у копии поста канала СВОЙ message_id,
-- а reply_to_message_id относится к чату группы. Поэтому приветствие и
-- комментарии должны отвечать на копию, а не на id поста канала (иначе
-- Telegram отвечает "message to be replied not found").
--
-- Таблицу заполняет /telegram/webhook, когда видит is_automatic_forward.
-- Воркер читает её в /bridge/news-publish (приветствие) и
-- /bridge/discord-thread-comment (ответ на пост).
--
-- Применить один раз:
--   npx wrangler d1 execute escapebook-db --remote --file=infra/news-sync/migrations/003_news_auto_forwards.sql
-- или вручную: Cloudflare Dashboard -> D1 -> escapebook-db -> Console.

CREATE TABLE IF NOT EXISTS news_auto_forwards (
  channel_message_id    TEXT PRIMARY KEY,
  discussion_message_id TEXT NOT NULL UNIQUE,
  created_at            INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_naf_discussion ON news_auto_forwards(discussion_message_id);
