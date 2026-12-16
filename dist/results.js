import { z } from 'zod';
import { DatabaseSync } from 'node:sqlite';
import { renameSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { check, id, hash } from './rules.js';
import { summary } from './runner.js';
export const readInput = z.object({
    view: z.enum([
        'datasets',
        'tasks',
        'runs',
        'records',
        'changes',
        'evidence',
        'repairs',
        'conflicts',
        'replay',
    ]),
    draft_id: z.string().optional(),
    version_id: z.string().optional(),
    dataset_id: z.string().optional(),
    name: z.string().optional(),
    run_id: z.string().optional(),
    as_of_run_id: z.string().optional(),
    evidence_id: z.string().optional(),
    status: z.string().optional(),
    source_id: z.string().optional(),
    kind: z.string().optional(),
    field_id: z.string().optional(),
    filter: z
        .object({
        field: z.string(),
        op: z.enum(['eq', 'lt', 'gt', 'contains']),
        value: z.union([z.string(), z.number()]),
    })
        .optional(),
    sort: z.string().optional(),
    descending: z.boolean().optional(),
    limit: z.int().min(1).max(100).optional(),
    cursor: z.string().optional(),
});
export const exportInput = z.object({
    dataset_id: z.string(),
    as_of_run_id: z.string().optional(),
    format: z.enum(['csv', 'sqlite']),
    fields: z.array(z.string()).optional(),
});
function published(db, dataset, runId) {
    const r = runId ? db.get('run', runId, dataset) : db.latest(dataset);
    check(r?.seq, 'No published results', 'NOT_FOUND');
    return r;
}
export function read(db, a, defaultLimit) {
    const [offsetToken, runToken, filterToken] = a.cursor?.split(':') ?? ['0'];
    const signature = hash({ ...a, cursor: undefined, limit: undefined });
    check(!a.cursor || signature === filterToken, 'Cursor belongs to another query');
    const offset = Number(offsetToken);
    check(Number.isSafeInteger(offset) && offset >= 0, 'Invalid cursor');
    const datasets = db
        .all('dataset')
        .filter((ds) => (!a.name || ds.name === a.name) && (!a.dataset_id || a.dataset_id === ds.id));
    let items, asOf;
    let latestAttempt;
    if (a.view === 'replay') {
        check(!a.draft_id || !a.version_id, 'Choose draft_id or version_id');
        const ds = a.dataset_id ?? (a.name ? datasets[0]?.id : undefined);
        check(ds, 'Provide dataset_id or dataset name', 'NOT_FOUND');
        const version_id = a.draft_id ? undefined : (a.version_id ?? db.get('dataset', ds).active_version_id);
        const target = a.draft_id ? db.get('draft', a.draft_id, ds) : db.get('version', version_id ?? '', ds);
        check(target.replay, 'No replay report. Revise the draft first.', 'NOT_FOUND');
        return { dataset_id: ds, draft_id: a.draft_id, version_id, items: [target.replay], total: 1 };
    }
    if (a.view === 'datasets')
        items = datasets;
    else if (a.view === 'tasks') {
        items = datasets
            .filter((ds) => ds.active_version_id)
            .map((ds) => {
            const run = db.latestAttempt(ds.id);
            return {
                name: ds.name,
                latest_published_run_id: db.latest(ds.id)?.id,
                ...(run ? summary(run) : { dataset_id: ds.id, status: 'idle', updated_at: '' }),
            };
        })
            .filter((t) => !a.status || t.status === a.status)
            .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    }
    else if (a.view === 'evidence') {
        const ev = db.get('evidence', a.evidence_id ?? '', a.dataset_id);
        const snap = db.get('snapshot', ev.snapshot_id);
        return { items: [{ ...ev, observed_at: snap.at, step: snap.step }] };
    }
    else {
        const ds = a.dataset_id ??
            (a.name ? datasets[0]?.id : undefined) ??
            (a.run_id ? db.get('run', a.run_id).dataset_id : undefined);
        check(ds, 'Provide dataset_id or dataset name', 'NOT_FOUND');
        if (a.view === 'runs')
            items = db
                .all('run', ds)
                .filter((r) => (!a.status || a.status === r.status) && (!a.run_id || r.id === a.run_id))
                .map(summary);
        else if (a.view === 'repairs')
            items = db.all('repair', ds).filter((r) => !a.run_id || r.run_id === a.run_id);
        else {
            const requested = a.as_of_run_id ?? a.run_id;
            check(!runToken || !requested || runToken === requested, 'Cursor belongs to another run');
            const run = published(db, ds, runToken || requested);
            asOf = run.id;
            const attempt = db.latestAttempt(ds);
            if (attempt && (attempt.id !== asOf || attempt.status !== 'completed'))
                latestAttempt = summary(attempt);
            if (a.view === 'changes')
                items = run.changes.filter((c) => (!a.source_id || a.source_id === c.source_id) &&
                    (!a.kind || a.kind === c.kind) &&
                    (!a.field_id || a.field_id === c.field_id));
            else if (a.view === 'conflicts')
                items = run.conflicts;
            else {
                let rows = run.records.filter((r) => (!a.source_id || a.source_id === r.source_id) && (!a.status || a.status === r.status));
                const f = a.filter;
                if (f)
                    rows = rows.filter((r) => {
                        const cell = r.fields[f.field];
                        if (cell?.quality !== 'verified' || cell.value === null || r.status !== 'seen')
                            return false;
                        switch (f.op) {
                            case 'eq':
                                return cell.value === f.value;
                            case 'gt':
                                return cell.value > f.value;
                            case 'lt':
                                return cell.value < f.value;
                            case 'contains':
                                return String(cell.value).includes(String(f.value));
                        }
                    });
                if (a.sort) {
                    const value = (r) => r.fields[a.sort]?.value ?? '';
                    const collator = new Intl.Collator(undefined, { numeric: true });
                    rows.sort((x, y) => {
                        const left = value(x), right = value(y);
                        const order = typeof left === 'number' && typeof right === 'number'
                            ? left - right
                            : collator.compare(String(left), String(right));
                        return order * (a.descending ? -1 : 1);
                    });
                }
                items = rows;
            }
        }
    }
    const end = offset + (a.limit ?? defaultLimit);
    return {
        items: items.slice(offset, end),
        total: items.length,
        as_of_run_id: asOf,
        latest_attempt: latestAttempt,
        next_cursor: end < items.length ? end + ':' + (asOf ?? '') + ':' + signature : null,
    };
}
function csv(v) {
    let s = String(v ?? '');
    if (typeof v === 'string' && /^[\s]*[=+@-]/.test(s))
        s = "'" + s;
    return '"' + s.replaceAll('"', '""') + '"';
}
function sqliteExport(db, path, run, fields) {
    const out = new DatabaseSync(path);
    try {
        out.exec('BEGIN; CREATE TABLE records(source_id,record_key,status,fields_json); CREATE TABLE history(kind,id,data,PRIMARY KEY(kind,id))');
        const insert = out.prepare('INSERT INTO records VALUES(?,?,?,?)');
        for (const row of run.records)
            insert.run(row.source_id, JSON.stringify(row.record_key), row.status, JSON.stringify(Object.fromEntries(fields.map((k) => [k, row.fields[k]]))));
        const append = out.prepare('INSERT OR IGNORE INTO history VALUES(?,?,?)');
        const snapIds = new Set();
        const included = new Set();
        for (const past of db.all('run', run.dataset_id)) {
            if (!past.seq || past.seq > run.seq)
                continue;
            included.add(past.id);
            const version = db.get('version', past.version_id);
            append.run('version', version.id, JSON.stringify(version));
            append.run('run', past.id, JSON.stringify(past));
            for (const j of past.jobs)
                for (const frame of j.frames)
                    snapIds.add(frame);
            for (const example of version.examples)
                snapIds.add(example.snapshot_id);
            for (const sample of version.samples ?? [])
                snapIds.add(sample.snapshot_id);
            for (const sample of version.replay?.samples ?? []) {
                if (db.find('snapshot', sample.snapshot_id, run.dataset_id))
                    snapIds.add(sample.snapshot_id);
            }
        }
        for (const ev of db.all('evidence', run.dataset_id))
            if (included.has(ev.run_id)) {
                append.run('evidence', ev.id, JSON.stringify(ev));
                snapIds.add(ev.snapshot_id);
            }
        for (const sid of snapIds)
            append.run('snapshot', sid, JSON.stringify(db.get('snapshot', sid, run.dataset_id)));
        out.exec('COMMIT');
    }
    finally {
        out.close();
    }
}
export function exportResults(db, a) {
    const r = published(db, a.dataset_id, a.as_of_run_id);
    const available = db.get('version', r.version_id).config.fields.map((f) => f.id);
    const fields = a.fields ?? available;
    check(fields.length && fields.every((k) => available.includes(k)), 'Unknown field selection');
    check(new Set(fields).size === fields.length, 'Duplicate field selection');
    const filename = r.id + '-' + id().slice(0, 8) + '.' + a.format;
    const path = join(db.dir, filename);
    const tmp = path + '.tmp';
    try {
        if (a.format === 'sqlite')
            sqliteExport(db, tmp, r, fields);
        else {
            const metadata = ['source_id', 'record_key', 'status'];
            const attributes = (k) => [k + '_quality', k + '_url', k + '_observed_at'];
            // Dots are not allowed in field IDs. Keep names stable across exports of a subset.
            const reserved = new Set([...metadata, ...available.flatMap(attributes)]);
            const header = [
                ...metadata,
                ...fields.flatMap((k) => [reserved.has(k) ? 'field.' + k : k, ...attributes(k)]),
            ];
            const data = r.records.map((row) => [
                row.source_id,
                JSON.stringify(row.record_key),
                row.status,
                ...fields.flatMap((k) => {
                    const cell = row.fields[k];
                    const url = cell?.evidence_id ? db.get('evidence', cell.evidence_id, r.dataset_id).url : '';
                    return [cell?.value ?? null, cell?.quality ?? 'missing', url, cell?.observed_at ?? ''];
                }),
            ]);
            writeFileSync(tmp, '\uFEFF' + [header, ...data].map((row) => row.map(csv).join(',')).join('\r\n') + '\r\n', { flag: 'wx' });
        }
        renameSync(tmp, path);
    }
    finally {
        rmSync(tmp, { force: true });
    }
    return { path: '.dsh-datasets/' + filename, rows: r.records.length, as_of_run_id: r.id };
}
