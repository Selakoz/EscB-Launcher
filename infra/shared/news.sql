-- EscapeBook news feed: пример данных для схемы News Sync.
-- Сначала примените infra/news-sync/schema.sql, затем:
--   npx wrangler d1 execute escapebook-db --remote --file=infra/shared/news.sql
-- (этот файл является примером; на боевой базе запускайте только при необходимости).

INSERT INTO news (
    id, date, title, excerpt, body, image_url, author, tags, pinned, source,
    discord_message_id, telegram_message_id
) VALUES
(
    '11111111-1111-4111-8111-111111111111',
    1795541595,
    'Добро пожаловать в EscapeBook!',
    'Мы рады приветствовать вас на нашем сервере. Приятной игры!',
    'Мы рады приветствовать вас на нашем сервере. Приятной игры!',
    NULL,
    'Администрация',
    '[]',
    1,
    'manual',
    NULL,
    NULL
),
(
    '22222222-2222-4222-8222-222222222222',
    1795455195,
    'Обновление лаунчера v0.0.9',
    'Добавлена система скинов, исправлены баги DPI.',
    'Добавлена система скинов, исправлены баги DPI.',
    NULL,
    'Администрация',
    '["#обновление"]',
    0,
    'manual',
    NULL,
    NULL
);
