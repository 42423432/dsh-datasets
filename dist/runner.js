import { z } from 'zod';
import { check, extract, hash, id, Problem } from './rules.js';
import { finalize } from './compare.js';
export const runInput = z.object({
    mode: z.enum(['start', 'pause', 'resume', 'cancel']).default('start'),
    dataset_id: z.string().optional(),
    run_id: z.string().optional(),
    request_id: z.string().min(1).max(150),
    max_pages: z.int().min(1).max(500).optional(),
    max_detail_pages: z.int().min(0).max(500).optional(),
    batch_size: z.int().min(1).max(50).optional(),
});
const active = ['running', 'queued', 'paused'];
const controllers = new Map();
const leaseTime = 90000;
function job(source_id, url, role) {
    return { source_id, url, role, state: 'todo', frames: [], actions: 0, attempts: 0 };
}
export function summary(r) {
    return {
        run_id: r.id,
        dataset_id: r.dataset_id,
        version_id: r.version_id,
        max_pages: r.budget,
        max_detail_pages: r.detailBudget ?? 0,
        retries: r.retries ?? 2,
        status: r.status,
        created_at: r.created_at,
        updated_at: r.updated_at,
        counts: {
            discovered: r.jobs.length,
            processed: r.jobs.filter((j) => j.state !== 'todo' && j.attempts > 0).length,
            failed: r.jobs.filter((j) => j.state === 'failed' && j.attempts > 0).length,
            skipped: r.jobs.filter((j) => j.issue === 'page_budget' || j.issue === 'detail_page_budget')
                .length,
            records: r.records.length,
            changes: r.changes.length,
            requests: r.jobs.reduce((n, j) => n + j.attempts, 0),
        },
        can_resume: r.status === 'paused' ||
            r.status === 'queued' ||
            (r.status === 'running' && r.lease <= Date.now()),
        stop_reasons: [...new Set(r.jobs.flatMap((j) => (j.issue ? [j.issue] : [])))],
        coverage: r.coverage,
        pages: r.jobs
            .filter((j) => j.issue)
            .slice(0, 20)
            .map(({ url, source_id, role, issue, attempts }) => ({ url, source_id, role, issue, attempts })),
        repair_suggested: r.repairs,
        error: r.error,
        pause_requested: r.pause,
    };
}
function release(db, r) {
    db.db.prepare('DELETE FROM claims WHERE owner=?').run(r.id);
}
function schedule(db, r, config) {
    const now = Date.now();
    const others = db
        .all('run')
        .filter((item) => item.id !== r.id && item.status === 'running' && item.lease > now);
    const resources = new Set();
    for (const src of config.sources) {
        resources.add(new URL(src.entry_url).origin);
        if (src.render?.mode === 'browser' || src.detail?.render?.mode === 'browser')
            resources.add('browser');
    }
    db.db.prepare('DELETE FROM claims WHERE expires<=?').run(now);
    const conflict = db.db.prepare('SELECT 1 FROM claims WHERE resource=? AND owner<>?');
    if (others.length >= 2 || [...resources].some((k) => conflict.get(k, r.id))) {
        r.status = 'queued';
        db.saveRun(r);
        return false;
    }
    r.lease = now + leaseTime;
    r.generation++;
    r.status = 'running';
    r.pause = false;
    r.error = undefined;
    for (const k of resources)
        db.db.prepare('INSERT OR REPLACE INTO claims VALUES(?,?,?)').run(k, r.id, r.lease);
    db.saveRun(r);
    return true;
}
function owned(db, r) {
    const current = db.get('run', r.id);
    check(current.generation === r.generation && current.status === 'running' && current.lease > Date.now(), 'Execution lease revoked', 'LEASE_LOST');
    r.pause = current.pause;
    r.lease = Date.now() + leaseTime;
    db.db.prepare('UPDATE claims SET expires=? WHERE owner=?').run(r.lease, r.id);
}
function discover(r, j, s, config) {
    const src = config.sources.find((c) => c.source_id === j.source_id);
    const parsed = extract(s, src, config.fields);
    if (parsed.issue)
        j.issue = parsed.issue;
    function enqueue(url, role) {
        const exists = r.jobs.some((a) => a.url === url && a.role === role && a.source_id === j.source_id);
        if (!exists)
            r.jobs.push(job(j.source_id, url, role));
        else if (role === 'list')
            j.issue = 'pagination_cycle';
    }
    if (parsed.next)
        enqueue(parsed.next, 'list');
    for (const row of parsed.rows)
        if (row.detail && row.key)
            enqueue(row.detail, 'detail');
}
function nextJob(r) {
    // A shared cap includes both roles. Finish rows from the current list before
    // discovering more. A delayed retry still owns its page in the budget.
    const bucket = (j) => (r.detailBudget ? j.role + ':' + j.source_id : j.source_id);
    const processed = new Map();
    for (const page of r.jobs)
        if (page.attempts > 0)
            processed.set(bucket(page), (processed.get(bucket(page)) ?? 0) + 1);
    for (const role of ['detail', 'list']) {
        for (const task of r.jobs) {
            if (task.role !== role || task.state !== 'todo')
                continue;
            if (task.retryAt && task.retryAt > Date.now())
                continue;
            const separate = role === 'detail' && r.detailBudget;
            if (task.attempts || (processed.get(bucket(task)) ?? 0) < (separate || r.budget))
                return task;
            task.state = 'failed';
            task.issue = separate ? 'detail_page_budget' : 'page_budget';
        }
    }
}
async function processPage(db, r, j, config, fetch, signal) {
    const src = config.sources.find((s) => s.source_id === j.source_id);
    const render = j.role === 'detail' ? src.detail?.render : src.render;
    const frames = [];
    const spent = j.actions;
    const save = (s, actions) => {
        signal.throwIfAborted();
        const prior = j.frames[frames.length];
        if (prior) {
            const saved = db.get('snapshot', prior, r.dataset_id);
            const keys = (snap) => extract(snap, src, config.fields).rows.map((row) => [
                row.key,
                row.detail,
                Object.values(row.cells).map((c) => [c.quality, c.value]),
            ]);
            check(saved.url === s.url && hash(keys(saved)) === hash(keys(s)), 'Cannot match saved frame', 'checkpoint_changed');
            frames.push(saved);
        }
        else {
            db.tx(() => {
                owned(db, r);
                db.put('snapshot', s.id, r.dataset_id, s);
                j.frames.push(s.id);
                j.actions = spent + actions;
                db.saveRun(r);
            });
            frames.push(s);
        }
    };
    try {
        if (render)
            check(spent < render.max_actions, 'Render budget exhausted', 'action_limit');
        j.attempts++;
        const result = await fetch({
            url: j.url,
            source_id: j.source_id,
            role: j.role,
            list: j.role === 'list' ? src.list : undefined,
            render: render && { ...render, max_actions: render.max_actions - spent },
        }, signal, save);
        signal.throwIfAborted();
        if (!frames.length)
            for (const s of result.frames)
                save(s, result.actions);
        check(frames.length >= j.frames.length, 'Incomplete checkpoint', 'checkpoint_changed');
        j.issue = result.issue;
        j.actions = spent + result.actions;
        for (const frame of frames)
            discover(r, j, frame, config);
        j.state = j.issue ? 'failed' : 'done';
    }
    catch (err) {
        if (signal.aborted || (err instanceof Problem && err.code === 'LEASE_LOST'))
            throw err;
        const code = err instanceof Problem ? err.code : (err.code ?? 'FETCH_ERROR');
        if (j.attempts <= (r.retries ?? 2) &&
            /^(HTTP_429|HTTP_5|FETCH_ERROR|WEB_FETCH_TIMEOUT|ECONN|ETIMEDOUT)/.test(code)) {
            j.retryAt = Date.now() + 500 * 2 ** j.attempts;
        }
        else {
            j.issue = code;
            j.state = 'failed';
        }
    }
    db.tx(() => {
        owned(db, r);
        db.saveRun(r);
    });
}
export async function run(db, a, fetch, signal, settings) {
    const init = db.tx(() => {
        const dsid = a.mode === 'start' ? a.dataset_id : db.get('run', a.run_id ?? '').dataset_id;
        check(dsid, 'dataset_id required');
        const ds = db.get('dataset', dsid);
        const key = JSON.stringify([ds.id, a.request_id]);
        // Hash only the caller's arguments, so changing a preference never breaks a retry.
        const digest = 'v2:' + hash(a);
        const prior = db.find('request', key);
        if (prior) {
            const expected = prior.digest.startsWith('v2:')
                ? digest
                : hash({ ...a, max_pages: a.max_pages ?? 50, batch_size: a.batch_size ?? 8 });
            check(prior.digest === expected, 'Request ID already used for different input', 'REQUEST_CONFLICT');
            return { answer: prior.result ?? summary(db.get('run', prior.run_id)) };
        }
        let r;
        if (a.mode === 'start') {
            check(ds.active_version_id, 'Publish a validated version first');
            const busy = db.all('run', ds.id).find((v) => active.includes(v.status));
            if (busy)
                throw new Problem('RUN_BUSY', 'Resume or cancel ' + busy.id);
            const config = db.get('version', ds.active_version_id).config;
            const now = new Date().toISOString();
            r = {
                id: id(),
                dataset_id: ds.id,
                version_id: ds.active_version_id,
                status: 'queued',
                created_at: now,
                updated_at: now,
                coverage: [],
                records: [],
                changes: [],
                repairs: [],
                conflicts: [],
                generation: 0,
                lease: 0,
                budget: a.max_pages ?? settings.maxPages,
                detailBudget: a.max_detail_pages ?? settings.maxDetailPages,
                retries: settings.retries,
                jobs: config.sources.map((s) => job(s.source_id, s.entry_url, 'list')),
            };
        }
        else {
            r = db.get('run', a.run_id, ds.id);
            check(active.includes(r.status), 'Run has ended. Start a new run.', 'RUN_ENDED');
        }
        db.put('request', key, ds.id, { run_id: r.id, digest });
        if (a.mode === 'cancel' || a.mode === 'pause') {
            if (a.mode === 'cancel') {
                r.status = 'cancelled';
                r.generation++;
                controllers.get(r.id)?.abort();
                release(db, r);
            }
            else if (r.status === 'running' && r.lease > Date.now())
                r.pause = true;
            else {
                r.status = 'paused';
                release(db, r);
            }
            db.saveRun(r);
            const answer = summary(r);
            db.put('request', key, ds.id, { run_id: r.id, digest, result: answer });
            return { answer };
        }
        check(r.status !== 'running' || r.lease <= Date.now(), 'Already running ' + r.id, 'RUN_BUSY');
        const config = db.get('version', r.version_id).config;
        if (!schedule(db, r, config))
            return { answer: summary(r) };
        return { r, config, key, digest };
    });
    if (!init.r)
        return init.answer;
    const { r, config, key, digest } = init;
    const control = new AbortController();
    controllers.set(r.id, control);
    const stop = AbortSignal.any([control.signal, AbortSignal.timeout(55000), ...(signal ? [signal] : [])]);
    const start = Date.now();
    try {
        for (let n = 0; n < (a.batch_size ?? settings.batchSize) && Date.now() - start < 40000; n++) {
            stop.throwIfAborted();
            if (r.pause)
                break;
            const task = nextJob(r);
            if (!task)
                break;
            await processPage(db, r, task, config, fetch, stop);
        }
        return db.tx(() => {
            owned(db, r);
            nextJob(r);
            if (r.jobs.some((j) => j.state === 'todo'))
                r.status = 'paused';
            else
                finalize(db, r, config);
            release(db, r);
            db.saveRun(r);
            const queued = db
                .all('run')
                .reverse()
                .find((q) => q.status === 'queued');
            const result = {
                ...summary(r),
                next_run_id: queued?.id,
                retry_at: r.jobs.find((j) => j.state === 'todo' && j.retryAt)?.retryAt,
            };
            db.put('request', key, r.dataset_id, { run_id: r.id, digest, result });
            return result;
        });
    }
    catch (e) {
        const current = db.tx(() => {
            const actual = db.get('run', r.id);
            if (actual.status === 'running' && actual.generation === r.generation) {
                actual.status = stop.aborted ? 'paused' : 'failed';
                actual.error = String(e);
                release(db, actual);
                db.saveRun(actual);
            }
            return actual;
        });
        if (!stop.aborted)
            throw e;
        return summary(current);
    }
    finally {
        if (controllers.get(r.id) === control)
            controllers.delete(r.id);
    }
}
