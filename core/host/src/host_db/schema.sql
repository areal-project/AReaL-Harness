PRAGMA application_id=0x41524C48;
PRAGMA user_version=1;
CREATE TABLE cutover_state(completed INTEGER PRIMARY KEY CHECK(completed=1), recovered INTEGER NOT NULL);
CREATE TABLE projects(name TEXT PRIMARY KEY,payload BLOB NOT NULL,modified INTEGER NOT NULL) STRICT;
CREATE TABLE host_journal(
  kind TEXT NOT NULL,name TEXT NOT NULL,payload BLOB NOT NULL,modified INTEGER NOT NULL,
  principal_id TEXT,command_id TEXT,payload_digest TEXT,
  PRIMARY KEY(kind,name), UNIQUE(principal_id,command_id)
) STRICT;
CREATE TABLE task_ledger(project BLOB NOT NULL, digest TEXT NOT NULL, payload BLOB NOT NULL, created INTEGER DEFAULT(unixepoch()),
 PRIMARY KEY(project,digest)) WITHOUT ROWID;
CREATE TABLE degraded(domain TEXT PRIMARY KEY, reason TEXT NOT NULL) STRICT;
