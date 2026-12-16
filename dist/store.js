import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, lstatSync, realpathSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { check, Problem, id } from './rules.js';
// Store immutable snapshots separately. Mutable documents are replaced only inside short write transactions.
export class Store {
    db;
    dir;
    constructor(root) {
        check(isAbsolute(root), 'A local workspace is required', 'NO_WORKSPACE');
        this.dir = join(realpathSync(root), '.dsh-datasets');
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        check(lstatSync(this.dir).isDirectory(), 'Invalid data directory', 'NO_WORKSPACE');
        const file = join(this.dir, 'store.sqlite');
        check(!lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink(), 'Invalid database path', 'NO_WORKSPACE');
        this.db = new DatabaseSync(file);
        this.db.exec(`PRAGMA busy_timeout=4000;
  PRAGMA journal_mode=WAL;
  CREATE TABLE IF NOT EXISTS items(kind TEXT, id TEXT, dataset TEXT NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)), PRIMARY KEY(kind,id));
  CREATE INDEX IF NOT EXISTS by_dataset ON items(kind,dataset);
  CREATE UNIQUE INDEX IF NOT EXISTS dataset_name ON items(json_extract(data,'$.name')) WHERE kind='dataset';
  CREATE UNIQUE INDEX IF NOT EXISTS one_active ON items(dataset) WHERE kind='run' AND json_extract(data,'$.status') IN ('queued','running','paused');
  CREATE TABLE IF NOT EXISTS claims(resource TEXT PRIMARY KEY, owner TEXT, expires INTEGER);
  PRAGMA user_version=1;`);
    }
    tx(work) {
        this.db.exec('BEGIN IMMEDIATE');
        try {
            const result = work();
            this.db.exec('COMMIT');
            return result;
        }
        catch (e) {
            this.db.exec('ROLLBACK');
            throw e;
        }
    }
    put(kind, key, dataset, doc) {
        this.db
            .prepare('INSERT INTO items VALUES (?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data')
            .run(kind, key, dataset, JSON.stringify(doc));
    }
    find(kind, key, dataset) {
        const row = this.db.prepare('SELECT data,dataset FROM items WHERE kind=? AND id=?').get(kind, key);
        if (row && (!dataset || row.dataset === dataset))
            return JSON.parse(String(row.data));
    }
    get(kind, key, dataset) {
        const v = this.find(kind, key, dataset);
        if (!v)
            throw new Problem('NOT_FOUND', kind + ' not found: ' + key);
        return v;
    }
    all(kind, dataset) {
        const rows = dataset
            ? this.db
                .prepare('SELECT data FROM items WHERE kind=? AND dataset=? ORDER BY rowid DESC')
                .all(kind, dataset)
            : this.db.prepare('SELECT data FROM items WHERE kind=? ORDER BY rowid DESC').all(kind);
        return rows.map((row) => JSON.parse(String(row.data)));
    }
    latestAttempt(dataset) {
        const row = this.db
            .prepare("SELECT data FROM items WHERE kind='run' AND dataset=? ORDER BY rowid DESC LIMIT 1")
            .get(dataset);
        return row ? JSON.parse(String(row.data)) : undefined;
    }
    latest(dataset) {
        const row = this.db
            .prepare("SELECT data FROM items WHERE kind='run' AND dataset=? AND json_extract(data,'$.seq') IS NOT NULL ORDER BY rowid DESC LIMIT 1")
            .get(dataset);
        return row ? JSON.parse(String(row.data)) : undefined;
    }
    saveRun(run) {
        run.updated_at = new Date().toISOString();
        this.put('run', run.id, run.dataset_id, run);
    }
    evidence(run, row, snap, version) {
        for (const [field_id, cell] of Object.entries(row.cells)) {
            if (cell.quality === 'pending')
                continue;
            cell.evidence_id = id();
            this.put('evidence', cell.evidence_id, run.dataset_id, {
                id: cell.evidence_id,
                snapshot_id: snap.id,
                field_id,
                locator: row.locator,
                cell,
                version_id: version,
                run_id: run.id,
                url: snap.url,
            });
        }
    }
}
