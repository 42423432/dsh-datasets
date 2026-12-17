import { extract, id, hash } from './rules.js';
export function identity(s, config) {
    return hash(s.key_fields.map((k) => [
        k,
        config.fields.find((f) => f.id === k)?.type,
        s.mapping[k],
        s.variants?.filter((v) => v.mapping[k]).map((v) => [v.when, v.mapping[k]]) ?? [],
    ]));
}
function scope(s) {
    return hash([s.entry_url, s.list.container_selector, s.list.row_selector, s.list.pagination, s.render]);
}
function fingerprint(row) {
    return hash(Object.entries(row.cells).map(([k, v]) => [k, v.value, v.quality]));
}
function rowsFor(db, run, config, source, coverage) {
    const groups = new Map();
    const details = new Map();
    const samples = new Set();
    const affected = new Map();
    const jobs = run.jobs.filter((j) => j.source_id === source.source_id);
    const required = config.fields.filter((f) => f.required).map((f) => f.id);
    const issue = (reason) => {
        if (!coverage.issues.includes(reason))
            coverage.issues.push(reason);
    };
    for (const job of jobs) {
        if (job.issue)
            issue(job.issue);
        if (job.state !== 'done' || job.issue) {
            if (job.role === 'list')
                coverage.complete = false;
            else
                coverage.detail_failures++;
        }
        if (job.state === 'todo' || job.issue === 'checkpoint_changed')
            continue;
        const inspectLayout = !job.issue ||
            [
                'missing_key',
                'unexpected_empty',
                'container_mismatch',
                'layout_ambiguous',
                'unknown_end',
            ].includes(job.issue);
        for (const key of job.frames) {
            const snap = db.get('snapshot', key, run.dataset_id);
            const parsed = extract(snap, source, config.fields);
            if (parsed.issue) {
                issue(parsed.issue);
                if (job.role === 'list')
                    coverage.complete = false;
                if (inspectLayout &&
                    ['container_mismatch', 'unexpected_empty', 'layout_ambiguous'].includes(parsed.issue))
                    samples.add(key);
            }
            for (const row of parsed.rows) {
                db.evidence(run, row, snap, run.version_id);
                const broken = required.filter((field) => ['missing', 'ambiguous', 'invalid'].includes(row.cells[field]?.quality));
                if (broken.length) {
                    if (inspectLayout) {
                        samples.add(key);
                        const fields = affected.get(key) ?? new Set();
                        for (const field of broken)
                            fields.add(field);
                        affected.set(key, fields);
                    }
                    issue('unverified_fields');
                }
                if (job.role === 'detail') {
                    details.set(job.url, row);
                    continue;
                }
                if (!row.key) {
                    run.conflicts.push(row);
                    continue;
                }
                const group = groups.get(row.key) ?? [];
                group.push(row);
                groups.set(row.key, group);
            }
        }
    }
    const valid = new Map();
    for (const [key, rows] of groups) {
        for (const row of rows) {
            const detail = row.detail && details.get(row.detail);
            if (detail)
                Object.assign(row.cells, detail.cells);
            for (const c of Object.values(row.cells))
                if (c.quality === 'pending')
                    c.quality = 'unverified';
        }
        const fields = { ...rows[0].cells };
        if (new Set(rows.map(fingerprint)).size > 1) {
            run.conflicts.push(...rows);
            for (const [k, c] of Object.entries(fields)) {
                if (rows.some((r) => r.cells[k]?.value !== c.value || r.cells[k]?.quality !== c.quality))
                    fields[k] = { quality: 'conflict', value: null };
            }
            issue('conflict');
        }
        if (required.some((k) => fields[k]?.quality !== 'verified'))
            issue('unverified_fields');
        valid.set(key, { source_id: source.source_id, record_key: JSON.parse(key), fields, status: 'seen' });
    }
    if (samples.size) {
        const repair = id();
        db.put('repair', repair, run.dataset_id, {
            id: repair,
            run_id: run.id,
            source_id: source.source_id,
            version_id: run.version_id,
            reason: coverage.issues.join(',') || 'layout_changed',
            attempts: 0,
            history: [],
            samples: [...samples].slice(0, 3),
            affected_fields: Object.fromEntries([...samples].slice(0, 3).map((k) => [k, [...(affected.get(k) ?? [])]])),
        });
        run.repairs.push(repair);
    }
    return valid;
}
function replay(db, run, source, config, old, field, key) {
    if (!old.evidence_id)
        return;
    const ev = db.get('evidence', old.evidence_id, run.dataset_id);
    const oldConfig = db.get('version', ev.version_id, run.dataset_id).config;
    const rule = oldConfig.sources.find((s) => s.source_id === source.source_id);
    const previous = oldConfig.fields.find((f) => f.id === field);
    if (!previous || previous.type !== config.fields.find((f) => f.id === field)?.type)
        return;
    if (hash(rule) === hash(source))
        return old;
    const snap = db.get('snapshot', ev.snapshot_id, run.dataset_id);
    const parsed = extract(snap, source, config.fields);
    if (parsed.issue)
        return;
    const matches = parsed.rows.filter((row) => snap.role === 'detail' || row.key === key);
    if (matches.length !== 1 || matches[0].cells[field]?.quality !== 'verified')
        return;
    db.evidence(run, matches[0], snap, run.version_id);
    return matches[0].cells[field];
}
export function finalize(db, run, config) {
    const last = db.latest(run.dataset_id);
    const oldConfig = last && db.get('version', last.version_id, run.dataset_id).config;
    let any = false;
    for (const src of config.sources) {
        const sid = src.source_id;
        const coverage = { source_id: sid, complete: true, issues: [], detail_failures: 0 };
        run.coverage.push(coverage);
        const current = rowsFor(db, run, config, src, coverage);
        if (coverage.complete || current.size)
            any = true;
        const previous = oldConfig?.sources.find((s) => s.source_id === sid);
        const reset = previous && oldConfig && identity(previous, oldConfig) !== identity(src, config);
        const currentScope = scope(src);
        const past = new Map(last?.records.filter((r) => r.source_id === sid).map((r) => [JSON.stringify(r.record_key), r]));
        if (reset) {
            run.changes.push({ source_id: sid, record_key: [], kind: 'not_comparable' });
            past.clear();
        }
        for (const [key, row] of current) {
            row.last_seen_scope = currentScope;
            const prior = past.get(key);
            const target = { source_id: sid, record_key: row.record_key };
            if (!prior && last && !reset)
                run.changes.push({ ...target, kind: 'first_seen' });
            if (prior?.status === 'not_seen')
                run.changes.push({ ...target, kind: 'reappeared' });
            for (const [field, c] of Object.entries(row.fields)) {
                const old = prior?.fields[field];
                const ref = { ...target, field_id: field };
                if (c.quality !== 'verified') {
                    if (old?.evidence_id)
                        row.fields[field] = { ...old, quality: c.quality };
                    if (prior)
                        run.changes.push({
                            ...ref,
                            kind: c.quality === 'conflict' ? 'conflict' : 'unverified',
                            before: old,
                        });
                    continue;
                }
                if (!old?.evidence_id)
                    continue;
                const original = db.get('evidence', old.evidence_id, run.dataset_id).cell;
                if (original.quality !== 'verified')
                    continue;
                const baseline = replay(db, run, src, config, original, field, key);
                if (!baseline) {
                    run.changes.push({ ...ref, kind: 'not_comparable', before: original, after: c });
                    continue;
                }
                if (baseline.value !== original.value)
                    run.changes.push({ ...ref, kind: 'rule_corrected', before: original, after: baseline });
                if (baseline.value !== c.value)
                    run.changes.push({ ...ref, kind: 'source_changed', before: baseline, after: c });
            }
            run.records.push(row);
            past.delete(key);
        }
        for (const row of past.values()) {
            const last_seen_scope = row.last_seen_scope ?? (previous && scope(previous));
            const status = coverage.complete && last_seen_scope === currentScope ? 'not_seen' : 'unverified';
            if (status !== row.status)
                run.changes.push({ source_id: sid, record_key: row.record_key, kind: status });
            run.records.push({ ...row, status, last_seen_scope });
        }
    }
    run.status = !any
        ? 'failed'
        : run.coverage.some((c) => !c.complete || c.issues.length)
            ? 'partial'
            : 'completed';
    if (any)
        run.seq = (last?.seq ?? 0) + 1;
    else {
        run.records = [];
        run.changes = [];
    }
}
