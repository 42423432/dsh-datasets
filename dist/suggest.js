import { load } from 'cheerio';
import { check, configSpec, extract, normalize, pageCounter, validate, } from './rules.js';
const identifier = /^[a-zA-Z_][\w-]{0,60}$/;
const tokens = (s) => s
    .toLowerCase()
    .split(/[\s._-]+/)
    .filter(Boolean);
const classes = (n) => (n.attr('class') ?? '').split(/\s+/).filter((c) => identifier.test(c));
const aliases = {
    title: ['标题', '书名', '名称', '新闻标题', '文章标题', 'title', 'name', 'headline'],
    url: ['链接', '网址', '详情链接', '原文链接', '文章链接', 'url', 'href', 'link'],
    price: ['价格', '价格原文', '售价', 'price', 'cost'],
    author: ['作者', 'author', 'writer'],
    quote: ['引文', '名言', '语录', 'quote', 'text', '正文'],
    id: ['编号', 'id', 'code', 'sku', '编码'],
    date: ['日期', '日期时间', '发布时间', '发布日期', '时间', 'date', 'datetime'],
    category: ['栏目', '分类', '频道', 'category', 'channel'],
    status: ['状态', 'status', 'stage'],
};
function intent(label, index) {
    const alias = Object.keys(aliases).find((k) => aliases[k].includes(label.toLowerCase()));
    const id = alias ??
        (/^[A-Za-z]\w{0,63}$/.test(label) && !(label in Object.prototype) ? label : 'field_' + (index + 1));
    return { id, label, terms: new Set([label.toLowerCase(), ...(alias ? aliases[alias] : [])]) };
}
// Only compose selectors from a bounded subset of the observed DOM.
function options($, row) {
    const found = [];
    const headers = row.closest('table').find('thead tr').last().children('th,td');
    for (const el of [row[0], ...row.find('*').slice(0, 160).toArray()]) {
        if (!el)
            continue;
        const n = $(el);
        if (n.closest('script,style,template,form,noscript,svg,nav,button,[hidden]').length)
            continue;
        const tag = el.name;
        if (!identifier.test(tag))
            continue;
        const parent = n.parent().prop('tagName')?.toLowerCase() ?? '';
        const cell = n.closest('td,th');
        const column = cell.length ? cell.index() : -1;
        const label = cell.attr('data-label') ?? (column >= 0 ? headers.eq(column).text().trim() : '');
        const cls = classes(n);
        const heading = /^h[1-6]$/.test(parent);
        const names = [...cls.flatMap(tokens), ...cls, label, n.attr('itemprop') ?? '', tag].map((x) => x.toLowerCase());
        if ((heading && tag === 'a') || /^h[1-6]$/.test(tag))
            names.push('title');
        const paths = cls.map((c) => tag + '.' + c);
        if (tag === 'a') {
            const parentClasses = classes(n.parent());
            const terms = parentClasses.flatMap(tokens);
            if (terms.some((term) => ['bt', 'title', 'headline'].includes(term)))
                names.push('title');
            if (terms.some((term) => ['lm', 'category', 'channel'].includes(term)))
                names.push('category');
            for (const c of parentClasses)
                paths.push('.' + c + ' > a');
        }
        if (heading)
            paths.push(parent + ' > ' + tag);
        if (tag === 'span' && parent === 'span')
            for (const c of classes(n.parent()))
                paths.push('span.' + c + ' > span');
        if (column >= 0) {
            const attr = cell.attr('data-label');
            const prefix = attr && /^[\p{L}\p{N} _.-]{1,64}$/u.test(attr)
                ? '[data-label="' + attr + '"]'
                : cell.prop('tagName')?.toLowerCase() + ':nth-child(' + (column + 1) + ')';
            paths.push(prefix + (cell[0] === el ? '' : ' ' + tag));
        }
        paths.push(tag);
        const selector = el === row[0]
            ? ':self'
            : paths.find((path) => {
                const hit = row.find(path);
                return hit.length === 1 && hit[0] === el;
            });
        if (!selector)
            continue;
        if (!n.children().length &&
            /^\d{1,4}[-/.]\d{1,2}(?:[-/.]\d{1,2})?(?:\s+\d\d?:\d\d(?::\d\d)?)?$/.test(n.text().trim()) &&
            (names.includes('time') || tag === 'span'))
            names.push('date');
        const add = (attr, extra = []) => {
            const value = (attr ? n.attr(attr) : n.text())?.replace(/\s+/g, ' ').trim();
            if (value && value.length <= 2000)
                found.push({ selector, attr, names: [...names, ...extra], value });
        };
        if (el === row[0]) {
            for (const attr of ['data-id', 'data-sku', 'data-code'])
                add(attr, tokens(attr));
            continue;
        }
        if (tag === 'a') {
            add('href', ['url']);
            add('title', names.includes('title') ? [] : ['title', 'tooltip']);
        }
        if (tag === 'time')
            add('datetime', ['date']);
        if (!n.children().length || ['td', 'th', 'a', 'time'].includes(tag))
            add();
    }
    return found;
}
function score(o, field) {
    if ((field.id === 'url') !== (o.attr === 'href'))
        return 0;
    if (!o.names.some((n) => field.terms.has(n)))
        return 0;
    if (field.id === 'title' && o.names.includes('tooltip'))
        return 0.5;
    return (1 +
        Number(o.names.includes(field.label.toLowerCase())) * 3 +
        (o.attr === 'datetime' || o.attr === 'title' || o.attr?.startsWith('data-') ? 3 : 0) +
        (o.names.includes('title') && field.id === 'url' ? 2 : 0));
}
function mapping(o) {
    return {
        selector: o.selector,
        page: 'list',
        ...(o.attr ? { attr: o.attr } : { read: 'text' }),
    };
}
function layouts($) {
    const selectors = new Map();
    for (const el of $('tbody > tr, article, li, [data-id], div[class], section[class], [role=listitem]')
        .slice(0, 2500)
        .toArray()) {
        const node = $(el);
        if (node.closest('nav,header,footer,aside,form,[hidden]').length)
            continue;
        const tag = el.name;
        if (!identifier.test(tag))
            continue;
        const paths = classes(node)
            .slice(0, 3)
            .map((c) => tag + '.' + c);
        if (tag === 'tr')
            paths.unshift('tbody > tr');
        if (tag === 'li') {
            const parent = node.parent();
            const id = parent.attr('id');
            const listTag = parent[0]?.name;
            if (listTag === 'ul' || listTag === 'ol') {
                const suffix = ' > li:not(:empty)';
                if (id && identifier.test(id))
                    paths.push('#' + id + suffix);
                for (const c of classes(parent).slice(0, 2))
                    paths.push(listTag + '.' + c + suffix);
                for (const c of classes(parent.parent()).slice(0, 2))
                    paths.push('.' + c + ' > ' + listTag + suffix);
            }
        }
        if (tag === 'article' || tag === 'li')
            paths.push(tag);
        if (node.attr('data-id'))
            paths.unshift(tag + '[data-id]');
        if (node.attr('role') === 'listitem')
            paths.unshift('[role=listitem]');
        for (const path of paths)
            selectors.set(path, (selectors.get(path) ?? 0) + 1);
    }
    return [...selectors]
        .filter(([, count]) => count >= 2)
        .sort((a, b) => Number(/^(tbody|article)/.test(b[0])) - Number(/^(tbody|article)/.test(a[0])) ||
        Number(a[0] === 'li') - Number(b[0] === 'li') ||
        b[1] - a[1])
        .slice(0, 16);
}
export function discoverSources(sources, samples, labels, renders) {
    function infer(source) {
        const sample = samples.find((s) => s.source_id === source.source_id && s.role === 'list');
        if (!sample)
            return { reason: 'missing_list_sample' };
        try {
            return discover(sample, source, labels, renders[source.source_id]);
        }
        catch {
            return { reason: 'unsupported_layout' };
        }
    }
    if (sources.length === 1)
        return infer(sources[0]);
    const configs = [];
    const by_source = sources.map((source) => {
        const { candidate_config, ...report } = infer(source);
        if (candidate_config)
            configs.push(candidate_config);
        return { source_id: source.source_id, ...report };
    });
    if (configs.length !== sources.length)
        return { reason: 'incomplete_sources', by_source };
    // All rules use the same ordered intents, but the DOM can imply different types.
    const fields = configs[0].fields;
    const field_conflicts = fields.flatMap((field, index) => {
        if (configs.every((c) => c.fields[index].type === field.type))
            return [];
        const types = configs.map((c) => ({
            source_id: c.sources[0].source_id,
            type: c.fields[index].type,
        }));
        return [{ field: field.id, types }];
    });
    if (field_conflicts.length)
        return { reason: 'field_type_conflict', by_source, field_conflicts };
    const candidate_config = {
        schema_version: 1,
        fields,
        sources: configs.flatMap((c) => c.sources),
    };
    validate(candidate_config);
    return { candidate_config, by_source };
}
function pagination($) {
    const enabled = ':not(.disabled):not([disabled]):not([aria-disabled="true"])';
    const next = [
        'a[rel~="next"]' + enabled,
        'li.next' + enabled + ' a' + enabled,
        'a.next' + enabled,
        '.pager a:last-child:contains("下一页")',
        '.pager a:last-child:contains(">")',
        '.pagebox > span + a',
    ].find((sel) => {
        const link = $(sel);
        if (link.length !== 1 ||
            !link.attr('href') ||
            link.closest('.disabled,[disabled],[aria-disabled="true"]').length)
            return false;
        if (sel.startsWith('.pagebox'))
            return (/^\d+$/.test(link.prev().text().trim()) && Number(link.text()) === Number(link.prev().text()) + 1);
        if (sel.startsWith('.pager'))
            return /^(下一页|>)$/.test(link.text().trim());
        return true;
    });
    if (!next)
        return { mode: 'single' };
    const counter = ['.pager .current', '.pagination .current', '.pagination .page-count'].find((sel) => $(sel).length === 1 && pageCounter($(sel).text()));
    const end = next.startsWith('.pagebox')
        ? '.pagebox > span:last-child:not(:first-child)'
        : next.startsWith('.pager')
            ? '.pager > .current:last-child:not(:first-child)'
            : next.startsWith('li.next')
                ? 'li.next.disabled,li.next[aria-disabled="true"],li.next a.disabled,li.next a[aria-disabled="true"]'
                : next.startsWith('a.next')
                    ? 'a.next.disabled,a.next[aria-disabled="true"],span.next.disabled'
                    : 'a[rel~="next"].disabled,a[rel~="next"][aria-disabled="true"],li.next.disabled';
    return { mode: 'next', next_selector: next, end_selector: end, end_counter_selector: counter };
}
export function discover(snap, source, labels, render) {
    const $ = load(snap.html);
    const intents = labels.map(intent);
    if (new Set(intents.map((i) => i.id)).size !== labels.length)
        return { reason: 'overlapping_field_intents' };
    let best = { reason: 'no_repeated_rows' };
    let bestScore = -1;
    const body = $('body');
    for (const [path] of layouts($)) {
        const rows = body.find(path);
        if (rows.length < 2 || rows.length > 2500 || rows.first().parents(path).length)
            continue;
        const choices = options($, rows.first());
        const fields = [], map = {};
        const unmatched = [], ambiguous = [];
        for (const i of intents) {
            const ordered = choices
                .map((o) => ({ o, rank: score(o, i) }))
                .filter((c) => c.rank)
                .sort((a, b) => b.rank - a.rank);
            if (!ordered.length) {
                unmatched.push(i.label);
                continue;
            }
            const { o, rank } = ordered[0];
            if (ordered.slice(1).some((c) => c.rank === rank && (c.o.value !== o.value || o.attr === 'datetime'))) {
                ambiguous.push(i.label);
                continue;
            }
            const type = i.id === 'url'
                ? 'url'
                : o.attr === 'datetime' || (i.id === 'date' && /^\d{4}-\d\d-\d\d(?:$|T)/.test(o.value))
                    ? 'date'
                    : 'string';
            fields.push({ id: i.id, label: i.label, type, required: true });
            map[i.id] = mapping(o);
        }
        if (fields.length > bestScore) {
            bestScore = fields.length;
            best = { reason: 'unresolved_fields', unmatched, ambiguous };
        }
        if (fields.length !== labels.length)
            continue;
        const interaction = render?.mode === 'browser' && render.advance !== 'none';
        const src = {
            ...source,
            render,
            key_fields: [fields[0].id],
            mapping: map,
            list: {
                container_selector: 'body',
                row_selector: path,
                pagination: interaction ? { mode: 'interaction' } : pagination($),
            },
        };
        const parsed = extract(snap, src, fields);
        const unique = fields
            .map((f) => f.id)
            .filter((id) => {
            const values = parsed.rows.map((r) => r.cells[id].value);
            return !values.includes(null) && new Set(values).size === values.length;
        });
        const key = [
            'id',
            'url',
            'title',
            'quote',
            ...unique.filter((id) => !['price', 'status', 'date', 'author'].includes(id)),
        ].find((id) => unique.includes(id));
        if (!key) {
            best = { reason: 'no_unique_key', sampled_rows: rows.length };
            continue;
        }
        src.key_fields = [key];
        const config = configSpec.parse({ schema_version: 1, fields, sources: [src] });
        validate(config);
        return {
            candidate_config: config,
            sampled_rows: rows.length,
            key_basis: key === 'url' || key === 'id' ? key : 'unique_sample',
        };
    }
    return best;
}
// A repair may extend a missing selector only when an explicit correction
// identifies one element. The regular revision gate still checks every sample.
export function proposeRepair(base, repair, samples, examples) {
    const config = structuredClone(base);
    const src = config.sources.find((s) => s.source_id === repair.source_id);
    const affected = repair.affected_fields ?? {};
    const ids = new Set(Object.values(affected).flat());
    check(ids.size && !src.variants?.length, 'Supply candidate_config for layout or variant changes');
    for (const id of ids) {
        const field = config.fields.find((f) => f.id === id);
        const previous = src.mapping[id];
        check(!src.key_fields.includes(id) && previous.selector !== ':self', 'Review key changes manually');
        const example = examples.find((e) => e.field === id && e.expected != null && affected[e.snapshot_id]?.includes(id));
        check(example, 'Supply an expected value from an affected snapshot for ' + id);
        const snap = samples.find((s) => s.id === example.snapshot_id);
        check(snap && snap.role === previous.page, 'Use a sample from the affected page');
        const $ = load(snap.html);
        const rows = snap.role === 'list'
            ? $(src.list.container_selector).find(src.list.row_selector)
            : $(src.detail.container_selector);
        const index = Number(example.locator ?? '0');
        check(Number.isInteger(index) && index >= 0 && index < rows.length, 'Invalid repair row');
        const row = rows.eq(index);
        check(!row.find(previous.selector).length, 'Only missing selectors can be extended automatically');
        const matches = options($, row).filter((o) => {
            if (o.selector === ':self' || o.attr !== previous.attr)
                return false;
            try {
                return normalize(o.value, field, snap.url) === example.expected;
            }
            catch {
                return false;
            }
        });
        check(matches.length === 1, 'Expected one matching element for ' +
            id +
            ', found ' +
            matches.length +
            '. Supply candidate_config.', 'REPAIR_UNCERTAIN');
        previous.selector += ', ' + matches[0].selector;
    }
    return configSpec.parse(config);
}
export function quality(rows, samples, config) {
    const listIds = new Set(samples.filter((s) => s.role === 'list').map((s) => s.id));
    const list = rows.filter((r) => listIds.has(r.snapshot_id));
    const details = new Map();
    for (const s of samples) {
        if (s.role !== 'detail')
            continue;
        const row = rows.find((r) => r.snapshot_id === s.id);
        if (row)
            details.set(JSON.stringify([s.source_id, s.url]), row);
    }
    const observed = list.length ? list : rows;
    const fields = Object.fromEntries(config.fields.map((f) => {
        const counts = {};
        for (const row of observed) {
            const related = row.detail ? details.get(JSON.stringify([row.source_id, row.detail])) : undefined;
            const cell = related?.cells[f.id] ?? row.cells[f.id];
            if (!cell)
                continue;
            const state = cell.quality === 'verified' && cell.value === null ? 'explicit_empty' : cell.quality;
            counts[state] = (counts[state] ?? 0) + 1;
        }
        return [f.id, counts];
    }));
    return {
        sample_rows: observed.length,
        missing_keys: list.filter((r) => !r.key).length,
        unique_keys: new Set(list.filter((r) => r.key).map((r) => JSON.stringify([r.source_id, r.key])))
            .size,
        fields,
    };
}
