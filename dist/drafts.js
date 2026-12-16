import { z } from 'zod';
import { check, Problem, id, configSpec, validate, extract, summarize, renderSpec, urlOf, } from './rules.js';
import { discoverSources, proposeRepair, quality } from './suggest.js';
import { replayHistory, selectHistory } from './replay.js';
export const previewInput = (timeoutSeconds) => z.object({
    name: z.string().trim().min(1).max(120).optional(),
    entry_urls: z.array(z.url()).min(1).max(20).optional(),
    field_intents: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
    dataset_id: z.string().optional(),
    draft_id: z.string().optional(),
    source_id: z.string().optional(),
    link_id: z.string().optional(),
    role: z.enum(['list', 'detail']).optional(),
    repair_id: z.string().optional(),
    render: renderSpec
        .extend({
        timeout_ms: renderSpec.shape.timeout_ms.removeDefault().default(timeoutSeconds * 1000),
    })
        .optional(),
    sample_next: z.boolean().optional(),
    from_version_id: z.string().optional(),
});
const exampleSpec = z
    .object({
    snapshot_id: z.string(),
    locator: z.string().optional(),
    field: z.string().optional(),
    expected: z.union([z.string(), z.number(), z.null()]).optional(),
    count: z.int().min(0).optional(),
})
    .strict();
export const reviseInput = z.object({
    draft_id: z.string(),
    expected_revision: z.int(),
    candidate_config: configSpec.optional(),
    use_suggestion: z.boolean().optional(),
    examples: z.array(exampleSpec).default([]),
    repair_id: z.string().optional(),
});
export const publishInput = z.object({
    draft_id: z.string(),
    expected_revision: z.int(),
    base_version_id: z.string().nullable(),
    confirm_repair: z.boolean().optional(),
});
export async function preview(db, input, fetch, signal) {
    const prior = input.draft_id ? db.get('draft', input.draft_id) : undefined;
    const existing = prior?.dataset_id ?? input.dataset_id;
    let ds;
    if (existing)
        ds = db.get('dataset', existing);
    else {
        check(input.name && input.entry_urls, 'Provide name and entry_urls or dataset_id');
        check(!db.all('dataset').some((d) => d.name === input.name), 'Name exists. Use dataset_id.', 'REVISION_CONFLICT');
        ds = {
            id: id(),
            name: input.name,
            active_version_id: null,
            sources: input.entry_urls.map((url) => ({ source_id: id(), entry_url: urlOf(url) })),
        };
    }
    const active = ds.active_version_id ? db.get('version', ds.active_version_id, ds.id) : undefined;
    const base = input.from_version_id ? db.get('version', input.from_version_id, ds.id) : active;
    const draft = prior ?? {
        id: id(),
        dataset_id: ds.id,
        base_version_id: ds.active_version_id,
        revision: 0,
        config: base?.config,
        examples: active?.examples ?? [],
        samples: [],
        publishable: false,
        repair_id: input.repair_id,
    };
    const start = draft.revision;
    if (input.sample_next)
        check(!prior && !input.repair_id && !input.link_id && input.role !== 'detail' && ds.sources.length === 1, 'sample_next requires a fresh single-source list preview');
    if (input.field_intents)
        draft.intents = input.field_intents;
    const snaps = [];
    const diagnostics = [];
    const multi = ds.sources.length > 1;
    const renders = (draft.previewRenders ??= {});
    if (!multi && draft.previewRender)
        renders[ds.sources[0].source_id] ??= draft.previewRender;
    const issues = (draft.sourceIssues ??= {});
    let refresh = !!input.field_intents;
    if (input.repair_id) {
        const r = db.get('repair', input.repair_id, ds.id);
        check(!r.published && r.version_id === ds.active_version_id && !prior, 'Start repair on the current version only', 'REVISION_CONFLICT');
        draft.samples = [...r.samples];
    }
    let saved = draft.samples.map((k) => db.get('snapshot', k, ds.id));
    if (!input.repair_id && (!prior || input.link_id || input.source_id || input.render)) {
        check(!prior || !input.render || input.source_id || input.link_id || ds.sources.length === 1, 'Specify source_id when switching render mode for multiple sources');
        let link;
        let sourceId = input.source_id;
        if (input.link_id) {
            const snapshotId = input.link_id.split(':')[0];
            check(draft.samples.includes(snapshotId), 'Unknown preview link');
            const parent = db.get('snapshot', snapshotId, ds.id);
            sourceId = parent.source_id;
            link = summarize(parent).candidate_links.find((l) => l.id === input.link_id)?.url;
            check(link, 'Unknown preview link');
        }
        const targets = ds.sources.filter((s) => !sourceId || s.source_id === sourceId);
        check(targets.length, 'Unknown source');
        for (const target of targets) {
            signal?.throwIfAborted();
            const { source_id } = target;
            const src = draft.config?.sources.find((s) => s.source_id === target.source_id);
            const role = input.role ?? (link ? 'detail' : 'list');
            const url = link ?? target.entry_url;
            const entry = role === 'list' && !link && !draft.repair_id;
            const samples = saved.filter((s) => s.source_id === source_id);
            // A retried entry invalidates its redirected page, browser frames and dependent links.
            const replaceSource = multi && entry;
            check(replaceSource || new Set([...samples.map((s) => s.url), url]).size <= 3, 'Preview limit: three pages per source');
            const render = input.render ?? (role === 'list' ? (renders[source_id] ?? src?.render) : src?.detail?.render);
            if (entry && render)
                renders[source_id] = render;
            refresh = true;
            if (!draft.repair_id) {
                saved = saved.filter((s) => s.source_id !== source_id || (!replaceSource && (s.role !== role || s.url !== url)));
            }
            let result;
            try {
                result = await fetch({ url, role, source_id, render, list: role === 'list' ? src?.list : undefined }, signal);
                signal?.throwIfAborted();
                check(result.frames.length, 'No usable sample', result.issue ?? 'WEB_UNAVAILABLE');
            }
            catch (error) {
                signal?.throwIfAborted();
                if (!replaceSource || (error instanceof Error && error.name === 'AbortError'))
                    throw error;
                issues[source_id] = error instanceof Problem ? error.code : 'WEB_UNAVAILABLE';
                continue;
            }
            if (result.issue)
                diagnostics.push(result.issue);
            if (replaceSource) {
                if (result.issue)
                    issues[source_id] = result.issue;
                else
                    delete issues[source_id];
            }
            snaps.push(...result.frames);
            saved.push(...result.frames);
        }
    }
    if (refresh) {
        draft.suggestion = undefined;
        if (draft.intents?.length && (!draft.config || draft.inferred) && !draft.repair_id) {
            draft.suggestion = input.link_id
                ? { reason: 'manual_mapping_required' }
                : discoverSources(ds.sources, saved, draft.intents, renders);
        }
    }
    // Infer the rule on the entry page only. Keep page two as independent evidence.
    if (input.sample_next) {
        const candidate = draft.config ?? draft.suggestion?.candidate_config;
        const src = candidate?.sources[0];
        const first = snaps[0];
        if (!candidate || !src || !first || src.list.pagination.mode !== 'next')
            diagnostics.push('next_not_available');
        else {
            const parsed = extract(first, src, candidate.fields);
            if (parsed.issue || !parsed.next)
                diagnostics.push(parsed.issue ?? 'next_not_available');
            else if (parsed.next === first.url || parsed.next === src.entry_url)
                diagnostics.push('pagination_cycle');
            else {
                const result = await fetch({
                    url: parsed.next,
                    source_id: src.source_id,
                    role: 'list',
                    render: input.render ?? src.render,
                    list: src.list,
                }, signal);
                check(!result.issue && result.frames.length, 'No usable next-page sample', result.issue ?? 'WEB_UNAVAILABLE');
                for (const frame of result.frames) {
                    check(frame.url !== first.url && frame.url !== src.entry_url, 'Next page redirected to the entry page', 'PAGINATION_CYCLE');
                    saved.push(frame);
                    snaps.push(frame);
                }
            }
        }
    }
    signal?.throwIfAborted();
    draft.samples = saved.map((s) => s.id);
    db.tx(() => {
        if (!existing) {
            check(!db.all('dataset').some((d) => d.name === ds.name), 'Name already exists', 'REVISION_CONFLICT');
            db.put('dataset', ds.id, ds.id, ds);
        }
        if (prior)
            check(db.get('draft', draft.id).revision === start, 'Draft changed', 'REVISION_CONFLICT');
        if (refresh) {
            draft.publishable = false;
            draft.replay = undefined;
            draft.revision++;
        }
        for (const snap of snaps)
            db.put('snapshot', snap.id, ds.id, snap);
        db.put('draft', draft.id, ds.id, draft);
    });
    const repair = draft.repair_id ? db.get('repair', draft.repair_id, ds.id) : undefined;
    const original = repair ? db.get('version', repair.version_id, ds.id) : undefined;
    const broken = original?.config.sources.find((s) => s.source_id === repair?.source_id);
    const oldSamples = original && broken
        ? selectHistory(db, draft, original, broken, repair).flatMap((ref) => {
            const snap = db.find('snapshot', ref.snapshot_id, ds.id);
            return snap ? [summarize(snap)] : [];
        })
        : undefined;
    return {
        dataset_id: ds.id,
        draft_id: draft.id,
        revision: draft.revision,
        base_version_id: draft.base_version_id,
        sources: ds.sources,
        source_issues: Object.entries(issues).map(([source_id, issue]) => ({ source_id, issue })),
        field_intents: draft.intents,
        suggestion: draft.suggestion,
        config: draft.config,
        examples: draft.examples,
        samples: (multi
            ? balanced(saved.slice().reverse(), Math.max(5, ds.sources.length)).reverse()
            : saved.slice(-5)).map(summarize),
        previous_samples: oldSamples,
        affected_fields: repair?.affected_fields,
        sample_count: saved.length,
        diagnostics,
        frame_ids: draft.samples,
    };
}
function revision(db, key, expected) {
    const d = db.get('draft', key);
    check(d.revision === expected, 'Current draft revision: ' + d.revision, 'REVISION_CONFLICT');
    return d;
}
function trial(config, snap) {
    const src = config.sources.find((s) => s.source_id === snap.source_id);
    check(src, 'Unknown source');
    return extract(snap, src, config.fields);
}
function assertion(config, snap, e) {
    const { rows, issue } = trial(config, snap);
    if (issue && issue !== 'unknown_end')
        return false;
    if (e.count !== undefined && e.count !== rows.length)
        return false;
    if (!e.field)
        return e.count !== undefined;
    const cell = rows.find((r) => r.locator === (e.locator ?? '0'))?.cells[e.field];
    return cell?.quality === 'verified' && cell.value === e.expected;
}
function balanced(items, limit) {
    if (items.length <= limit)
        return items;
    const groups = new Map();
    for (const item of items) {
        const group = groups.get(item.source_id) ?? [];
        if (group.length < limit)
            group.push(item);
        groups.set(item.source_id, group);
    }
    const selected = [];
    for (let i = 0; selected.length < limit; i++) {
        for (const group of groups.values()) {
            if (group[i])
                selected.push(group[i]);
            if (selected.length === limit)
                break;
        }
    }
    return selected;
}
function compact(rows, samples) {
    const details = new Map();
    for (const snap of samples) {
        if (snap.role !== 'detail')
            continue;
        const row = rows.find((r) => r.snapshot_id === snap.id);
        if (row)
            details.set(JSON.stringify([snap.source_id, snap.url]), row);
    }
    return balanced(rows, 8).map((r) => {
        const linked = details.get(JSON.stringify([r.source_id, r.detail]));
        return {
            source_id: r.source_id,
            snapshot_id: r.snapshot_id,
            detail_snapshot_id: linked?.snapshot_id,
            locator: r.locator,
            key: r.key,
            fields: { ...r.cells, ...linked?.cells },
        };
    });
}
export function revise(db, input) {
    const draft = revision(db, input.draft_id, input.expected_revision);
    const ds = db.get('dataset', draft.dataset_id);
    const samples = draft.samples.map((k) => db.get('snapshot', k, ds.id));
    const repair = draft.repair_id ? db.get('repair', draft.repair_id, ds.id) : undefined;
    check(!!input.candidate_config !== !!input.use_suggestion, 'Choose candidate_config or use_suggestion');
    const config = input.candidate_config ??
        (repair
            ? proposeRepair(db.get('version', repair.version_id, ds.id).config, repair, samples, input.examples)
            : draft.suggestion?.candidate_config);
    check(config, 'No candidate available. Supply candidate_config.', 'NO_SUGGESTION');
    validate(config);
    check(ds.sources.length === config.sources.length &&
        ds.sources.every((s) => config.sources.some((c) => c.source_id === s.source_id && urlOf(c.entry_url) === s.entry_url)), 'Keep previewed source IDs and entry URLs');
    if (input.repair_id)
        check(input.repair_id === draft.repair_id, 'Unknown repair');
    const problems = [];
    const sample_checks = [];
    const edges = new Map();
    const rows = [], before = [];
    if (repair) {
        const current = db.get('version', repair.version_id, ds.id).config;
        check(JSON.stringify(current.sources.filter((s) => s.source_id !== repair.source_id)) ===
            JSON.stringify(config.sources.filter((s) => s.source_id !== repair.source_id)), 'Only repair the affected source');
    }
    for (const snap of samples) {
        const parsed = trial(config, snap);
        sample_checks.push({
            source_id: snap.source_id,
            snapshot_id: snap.id,
            role: snap.role,
            rows: parsed.rows.length,
            issue: parsed.issue,
            invalid_rows: parsed.rows.filter((row) => Object.values(row.cells).some((c) => !['verified', 'pending'].includes(c.quality))).length,
        });
        if (parsed.next) {
            const key = (url) => JSON.stringify([snap.source_id, url]);
            edges.set(key(snap.url), key(parsed.next));
            let cursor = key(snap.url);
            const visited = new Set();
            while (cursor && !visited.has(cursor)) {
                visited.add(cursor);
                cursor = edges.get(cursor);
            }
            if (cursor)
                problems.push(snap.id + ': pagination_cycle');
        }
        if (parsed.issue)
            problems.push(snap.id + ': ' + parsed.issue);
        rows.push(...parsed.rows);
        if (draft.config)
            try {
                before.push(...trial(draft.config, snap).rows);
            }
            catch {
                /* incompatible old layout */
            }
    }
    for (const src of ds.sources) {
        if (!samples.some((s) => s.source_id === src.source_id && s.role === 'list') && !draft.repair_id)
            problems.push('Missing source sample ' + src.source_id);
    }
    const seen = new Map();
    const collisions = [];
    const linkedSources = new Set(samples
        .filter((s) => s.role === 'detail' && rows.some((r) => r.source_id === s.source_id && r.detail === s.url))
        .map((s) => s.source_id));
    for (const row of rows) {
        const snap = samples.find((s) => s.id === row.snapshot_id);
        if (snap.role === 'list' && row.key) {
            const key = JSON.stringify([snap.id, row.key]);
            if (seen.has(key))
                collisions.push(key);
            seen.set(key, row);
        }
        for (const f of config.fields) {
            const cell = row.cells[f.id];
            if (!cell)
                continue;
            if (cell.quality === 'pending' && linkedSources.has(row.source_id))
                continue;
            if (cell.quality !== 'verified' && (f.required || cell.quality !== 'missing'))
                problems.push(row.locator + ': ' + f.id + ' ' + cell.quality);
        }
    }
    const binding = (e) => JSON.stringify([e.snapshot_id, e.field ?? null, e.field ? (e.locator ?? '0') : null]);
    const inherited = draft.base_version_id ? db.get('version', draft.base_version_id, ds.id).examples : [];
    const locked = new Set(inherited.map(binding));
    const replacements = new Map();
    for (const e of input.examples) {
        check(draft.samples.includes(e.snapshot_id), 'Use an inspected sample');
        const key = binding(e);
        check(!replacements.has(key), 'Specify one example per binding');
        check(!locked.has(key), 'Cannot overwrite a published example');
        replacements.set(key, e);
    }
    // Keep independent checks, including any row-count assertion on a corrected field.
    draft.examples = draft.examples.filter((old) => {
        const next = replacements.get(binding(old));
        if (!next)
            return true;
        if (old.count !== undefined && next.count === undefined)
            next.count = old.count;
        return false;
    });
    draft.examples.push(...replacements.values());
    const failed = draft.examples.filter((e) => !assertion(config, db.get('snapshot', e.snapshot_id, ds.id), e));
    if (repair) {
        check(repair.attempts < 2, 'Automatic repair budget reached. Create a fresh manual draft.');
        const active = db.get('version', repair.version_id, ds.id).config;
        const prev = active.sources.find((s) => s.source_id === repair.source_id);
        const after = config.sources.find((s) => s.source_id === repair.source_id);
        check(JSON.stringify(prev.key_fields) === JSON.stringify(after.key_fields) &&
            JSON.stringify(config.fields) === JSON.stringify(active.fields) &&
            JSON.stringify([prev.render, prev.list.pagination]) ===
                JSON.stringify([after.render, after.list.pagination]), 'Change identity, scope or meaning through a manual draft');
        const affected = repair.affected_fields ?? {};
        const fields = new Set(Object.values(affected).flat());
        for (const field of fields) {
            if (!draft.examples.some((e) => e.field === field && affected[e.snapshot_id]?.includes(field)))
                problems.push('Confirm an example for the affected field: ' + field);
        }
        if (!fields.size && !draft.examples.some((e) => repair.samples.includes(e.snapshot_id) && e.field))
            problems.push('Confirm an example from the changed layout');
    }
    const replay = replayHistory(db, draft, config, repair);
    draft.replay = replay;
    const previous = draft.config;
    if (input.candidate_config)
        draft.suggestion = undefined;
    draft.inferred = !!input.use_suggestion && !repair;
    draft.revision++;
    draft.config = config;
    draft.publishable =
        !problems.length && !collisions.length && !failed.length && replay.status !== 'blocked';
    if (repair) {
        repair.attempts++;
        repair.history.push({ config, problems, failed, collisions, replay });
        db.put('repair', repair.id, ds.id, repair);
    }
    db.put('draft', draft.id, ds.id, draft);
    return {
        draft_id: draft.id,
        revision: draft.revision,
        base_version_id: draft.base_version_id,
        publishable: draft.publishable,
        replay,
        quality: quality(rows, samples, config),
        source_quality: config.sources.map(({ source_id }) => ({
            source_id,
            ...quality(rows.filter((r) => r.source_id === source_id), samples.filter((s) => s.source_id === source_id), config),
        })),
        sample_checks,
        rows: compact(rows, samples),
        before: compact(before, samples),
        collisions,
        missing_fields: problems.slice(0, 25),
        failed_cases: failed,
        validation_summary: { total: draft.examples.length, passed: draft.examples.length - failed.length },
        rule_diff: repair ? { previous, current: config } : undefined,
    };
}
export function publish(db, input) {
    const draft = revision(db, input.draft_id, input.expected_revision);
    const ds = db.get('dataset', draft.dataset_id);
    check(ds.active_version_id === input.base_version_id && draft.base_version_id === ds.active_version_id, 'Active version changed', 'REVISION_CONFLICT');
    check(draft.publishable && draft.config, 'Revise and pass validation first');
    const version = id();
    if (draft.repair_id) {
        check(draft.replay?.status === 'passed' && draft.replay.revision === draft.revision, 'Repeat historical validation before publishing a repair');
        check(input.confirm_repair, 'Show the repair to the user before confirming');
        const r = db.get('repair', draft.repair_id, ds.id);
        r.published = version;
        db.put('repair', r.id, ds.id, r);
    }
    const samples = draft.samples.map((snapshot_id) => {
        const { source_id, role } = db.get('snapshot', snapshot_id, ds.id);
        return { snapshot_id, source_id, role };
    });
    if (draft.repair_id && draft.base_version_id) {
        const base = db.get('version', draft.base_version_id, ds.id);
        const untouched = base.samples?.filter((s) => !samples.some((t) => s.source_id === t.source_id && s.role === t.role));
        samples.push(...(untouched ?? []));
    }
    db.put('version', version, ds.id, {
        id: version,
        parent: ds.active_version_id,
        config: draft.config,
        examples: draft.examples,
        replay: draft.replay,
        samples,
    });
    ds.active_version_id = version;
    db.put('dataset', ds.id, ds.id, ds);
    return { dataset_id: ds.id, version_id: version };
}
