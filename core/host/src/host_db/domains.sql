CREATE TABLE domain_ping_kv (
    project_id TEXT NOT NULL,
    item_key TEXT NOT NULL,
    item_value TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 1),
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (project_id, item_key)
) STRICT;
CREATE TABLE domain_bookmark_revisions (
    project_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 4294967295)
) STRICT;
CREATE TABLE domain_bookmarks (
    project_id TEXT NOT NULL,
    bookmark_id TEXT NOT NULL,
    file_path TEXT NOT NULL,
    line_number INTEGER,
    label TEXT NOT NULL,
    note TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    PRIMARY KEY (project_id, bookmark_id)
) STRICT;
