CREATE TABLE IF NOT EXISTS players (
    mc_nickname TEXT PRIMARY KEY,
    tg_id       TEXT UNIQUE,
    ds_id       TEXT UNIQUE,
    is_banned   INTEGER DEFAULT 0,
    created_at  INTEGER DEFAULT (strftime('%s','now'))
);
CREATE TABLE IF NOT EXISTS devices (
    mc_nickname TEXT NOT NULL,
    hwid        TEXT NOT NULL,
    trusted     INTEGER DEFAULT 0,
    last_seen   INTEGER DEFAULT (strftime('%s','now')),
    PRIMARY KEY (mc_nickname, hwid),
    FOREIGN KEY (mc_nickname) REFERENCES players(mc_nickname) ON DELETE CASCADE
);
-- Session tokens are bound to the device that created them. A player may keep
-- several independent sessions at once (website, launcher, mobile), so signing
-- in on one client no longer invalidates the others. `client_type` records the
-- client that created the token, `session_id` is the public identifier exposed
-- by /auth/sessions/list (the raw token never leaves the client). A session
-- expires 30 days after its last request (last_active_at + TTL, unix seconds).
-- Existing databases: infra/shared/migrations/004_client_sessions.sql.
CREATE TABLE IF NOT EXISTS sessions (
    token          TEXT PRIMARY KEY,
    -- Public id (16 hex). UNIQUE, but nullable for rows created before 004.
    session_id     TEXT UNIQUE,
    ds_id          TEXT,
    tg_id          TEXT,
    mc_nickname    TEXT NOT NULL,
    hwid           TEXT,
    -- 'web' | 'launcher' | 'mobile'
    client_type    TEXT NOT NULL DEFAULT 'web',
    -- Browser fingerprint / launcher HWID (NULL for pre-004 sessions).
    device_id      TEXT,
    -- Unix seconds of the last request made with this token.
    last_active_at INTEGER,
    -- Truncated SHA-256 of the client IP: useful for abuse investigation, not
    -- personal data.
    ip_hash        TEXT,
    created_at     INTEGER NOT NULL DEFAULT (strftime('%s','now')),
    expires_at     INTEGER NOT NULL,
    is_valid       INTEGER NOT NULL DEFAULT 1,
    FOREIGN KEY (mc_nickname) REFERENCES players(mc_nickname) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_sessions_nickname ON sessions(mc_nickname);
CREATE INDEX IF NOT EXISTS idx_sessions_ds_id ON sessions(ds_id);
CREATE INDEX IF NOT EXISTS idx_sessions_tg_id ON sessions(tg_id);
CREATE INDEX IF NOT EXISTS idx_sessions_active
    ON sessions(mc_nickname, is_valid, expires_at);

CREATE TABLE IF NOT EXISTS otp_codes (
    mc_nickname TEXT PRIMARY KEY,
    code        TEXT NOT NULL,
    expires_at  INTEGER NOT NULL,
    confirmed   INTEGER DEFAULT 0,
    attempts    INTEGER DEFAULT 0,
    FOREIGN KEY (mc_nickname) REFERENCES players(mc_nickname) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS rate_limits (
    key         TEXT PRIMARY KEY,
    count       INTEGER DEFAULT 1,
    window_end  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS message_map_ds_to_tg (
    discord_message_id  TEXT PRIMARY KEY,
    telegram_message_id TEXT NOT NULL,
    created_at          INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS message_map_tg_to_ds (
    telegram_message_id TEXT PRIMARY KEY,
    discord_message_id  TEXT NOT NULL,
    created_at          INTEGER NOT NULL,
    -- Заполняется только для комментариев новостей: позволяет вложенным
    -- ответам Telegram попадать в тот же тред Discord.
    -- Существующая база: infra/news-sync/migrations/002_news_threads.sql.
    discord_thread_id   TEXT
);

-- News Sync: лента сайта + комментарии Discord/Telegram.
-- Полная схема и одноразовая миграция старой таблицы `news`
-- (published_at / is_pinned): infra/news-sync/schema.sql и
-- infra/news-sync/migrations/001_legacy_news.sql. Держите в синхроне.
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

CREATE INDEX IF NOT EXISTS idx_news_feed ON news(pinned DESC, date DESC);
CREATE INDEX IF NOT EXISTS idx_news_source ON news(source);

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

CREATE INDEX IF NOT EXISTS idx_news_comments_news ON news_comments(news_id, date ASC);
CREATE INDEX IF NOT EXISTS idx_news_comments_thread ON news_comments(thread_id);

-- News Sync: тред обсуждения новости (Discord) + её пост в Telegram.
-- Существующая база: infra/news-sync/migrations/002_news_threads.sql.
CREATE TABLE IF NOT EXISTS news_threads (
    news_id                  TEXT PRIMARY KEY,
    discord_thread_id        TEXT NOT NULL UNIQUE,
    discord_post_message_id  TEXT NOT NULL UNIQUE,
    telegram_post_message_id TEXT NOT NULL UNIQUE,
    title                    TEXT NOT NULL,
    created_at               INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_nt_thread ON news_threads(discord_thread_id);
CREATE INDEX IF NOT EXISTS idx_nt_tg ON news_threads(telegram_post_message_id);
CREATE INDEX IF NOT EXISTS idx_nt_ds_post ON news_threads(discord_post_message_id);

-- News Sync: копия поста канала в привязанной группе обсуждения.
-- У копии свой message_id, а reply_to_message_id относится к чату группы,
-- поэтому приветствие и комментарии отвечают на копию, а не на пост канала.
-- Заполняется обработчиком is_automatic_forward в /telegram/webhook.
-- Миграция для существующей базы: infra/news-sync/migrations/003_news_auto_forwards.sql.
CREATE TABLE IF NOT EXISTS news_auto_forwards (
    channel_message_id    TEXT PRIMARY KEY,
    discussion_message_id TEXT NOT NULL UNIQUE,
    created_at            INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_naf_discussion ON news_auto_forwards(discussion_message_id);
