CREATE TABLE IF NOT EXISTS {{prefix}}jobs (
    id            BIGSERIAL PRIMARY KEY,
    queue         VARCHAR(100) NOT NULL DEFAULT 'default',
    name          VARCHAR(150) NOT NULL,
    payload       TEXT NOT NULL,
    status        VARCHAR(20) NOT NULL DEFAULT 'pending',
    attempts      INTEGER NOT NULL DEFAULT 0,
    max_attempts  INTEGER NOT NULL DEFAULT 3,
    available_at  TIMESTAMPTZ NOT NULL,
    locked_until  TIMESTAMPTZ NULL,
    locked_by     VARCHAR(100) NULL,
    lock_token    VARCHAR(36) NULL,
    last_error    TEXT NULL,
    created_at    TIMESTAMPTZ NOT NULL,
    updated_at    TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS {{prefix}}jobs_idx_claim ON {{prefix}}jobs (queue, status, available_at, id);
CREATE INDEX IF NOT EXISTS {{prefix}}jobs_idx_recover ON {{prefix}}jobs (status, locked_until);
