// DSH loads this entry in the browser. Use the host's React and form controls.
window.__ModuleLoader__.load({
  id: 'dsh-datasets',
  factory(require) {
    const { createElement: h } = require('react')
    const {
      SettingsFormModel,
      settingsNumberField,
      SettingsForm,
      SettingsValueField,
    } = require('@deepseek-ai/dsh-client-ui-primitives/client')
    const id = 'dsh-datasets'
    const ns = 'settings.datasets'
    const fields = [
      ['maxPages', 1, 500],
      ['maxDetailPages', 0, 500],
      ['batchSize', 1, 50],
      ['retries', 0, 5],
      ['readLimit', 1, 100],
      ['browserTimeoutSeconds', 1, 45],
    ]
    const zh = {
      title: '网页采集',
      autoDetect: '自动识别采集需求',
      autoDetectHint: '根据当前请求向 Agent 推荐合适的采集工具。关闭后仍可手动指定工具。',
      description: 'DSH Datasets 的默认设置。单次调用中指定的参数优先。',
      maxPages: '每个来源的页数上限',
      maxPagesHint: '与详情页共用或仅限制列表页。',
      maxDetailPages: '详情页上限（每个来源）',
      maxDetailPagesHint: '填 0 共用上限，填正数单独计数。',
      batchSize: '每批任务数',
      batchSizeHint: '每次开始或继续采集时处理的任务数。',
      retries: '失败重试次数',
      retriesHint: '仅重试临时网络错误。填 0 关闭。',
      readLimit: '每次读取的条数',
      readLimitHint: '只影响读取，不限制导出。',
      browserTimeoutSeconds: '浏览器超时（秒）',
      browserTimeoutSecondsHint: '用于新的浏览器预览，保留已有规则。',
      overridden: '已自定义',
      reset: '恢复默认',
      invalid: '请输入范围内的整数',
      save: '保存',
      saving: '保存中…',
      saveFailed: '保存失败，请检查设置后重试。',
      unavailable: '插件未加载，暂时无法配置。',
      readOnly: '当前设置为只读。',
    }
    const en = {
      title: 'Web datasets',
      autoDetect: 'Detect collection requests',
      autoDetectHint:
        'Suggest tools to the agent for matching requests. Tools remain available when off.',
      description: 'Defaults for DSH Datasets. Explicit tool arguments take precedence.',
      maxPages: 'Pages per source',
      maxPagesHint: 'Includes detail pages unless a separate allowance is set.',
      maxDetailPages: 'Additional detail pages per source',
      maxDetailPagesHint:
        'Enter 0 to share the page limit or a positive number for a separate page limit.',
      batchSize: 'Tasks per batch',
      batchSizeHint: 'Maximum page tasks per start or resume call.',
      retries: 'Retries per page',
      retriesHint: 'New runs retry temporary network errors. Enter 0 to disable.',
      readLimit: 'Results per read',
      readLimitHint: 'Limits results sent to the agent. Exports include all rows.',
      browserTimeoutSeconds: 'Browser timeout (seconds)',
      browserTimeoutSecondsHint:
        'Applies to new browser previews. Saved rules keep their timeouts.',
      overridden: 'Customized',
      reset: 'Reset to default',
      invalid: 'Enter an integer in this range',
      save: 'Save',
      saving: 'Saving…',
      saveFailed: 'Could not save. Check your settings and retry.',
      unavailable: 'Load the plugin to edit settings.',
      readOnly: 'These settings are read-only.',
    }

    function icon({ size }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          'aria-hidden': true,
        },
        h('ellipse', { cx: 12, cy: 5, rx: 8.5, ry: 3 }),
        h('path', { d: 'M3.5 5v14a8.5 3 0 0 0 17 0V5M3.5 12a8.5 3 0 0 0 17 0' }),
      )
    }

    function page({ t, useDatasets, edit, resetField, save, discard }) {
      const state = useDatasets((snapshot) => snapshot)
      const labels = Object.fromEntries(
        ['save', 'saving', 'saveFailed', 'readOnly', 'unavailable'].map((k) => [k, t(k)]),
      )
      return h(
        'section',
        { style: { maxWidth: 680, margin: '0 auto', padding: '16px 0 32px' } },
        h('h2', { style: { fontSize: 18, margin: '0 0 6px' } }, t('title')),
        h(
          'p',
          {
            style: {
              fontSize: 13,
              lineHeight: 1.6,
              color: 'var(--dsw-alias-label-secondary)',
              margin: '0 0 12px',
            },
          },
          t('description'),
        ),
        h(
          SettingsForm,
          { labels, state, onSave: save, onDiscard: discard },
          h(
            'label',
            { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 12 } },
            h('input', {
              id: id + '-autoDetect',
              type: 'checkbox',
              checked: state.autoDetect.text === 'true',
              disabled: !state.writable || state.saving,
              onChange: (event) => edit('autoDetect', String(event.target.checked)),
            }),
            t('autoDetect'),
          ),
          h(
            'p',
            { style: { fontSize: 13, color: 'var(--dsw-alias-label-secondary)' } },
            t('autoDetectHint'),
          ),
          h(
            'div',
            {
              style: {
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(min(240px, 100%), 1fr))',
                columnGap: 24,
              },
            },
            fields.map(([field, min, max]) =>
              h(
                'div',
                {
                  key: field,
                  style: { minWidth: 0, borderBottom: '1px solid var(--dsw-alias-border-l2)' },
                },
                h(SettingsValueField, {
                  id: id + '-' + field,
                  label: t(field),
                  numeric: true,
                  hint: t(field + 'Hint') + ' (' + min + '–' + max + ')',
                  invalidLabel: t('invalid') + ' (' + min + '–' + max + ')',
                  resetLabel: t('reset'),
                  overriddenLabel: t('overridden'),
                  ...state[field],
                  disabled: !state.writable || state.saving,
                  onEdit: (text) => edit(field, text),
                  onReset: () => resetField(field),
                }),
              ),
            ),
          ),
        ),
      )
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(ns, { zh, en }), 'datasets: translations')
      const t = ctx.locale.bind(ns)
      const specs = fields.map(([field, min, max]) => {
        const spec = settingsNumberField(field)
        return {
          ...spec,
          parse(text) {
            const op = spec.parse(text)
            if (op?.kind === 'clear') return op
            if (op && Number.isInteger(op.value) && op.value >= min && op.value <= max) return op
          },
        }
      })
      specs.push({
        field: 'autoDetect',
        format: (value) => String(value !== false),
        parse: (text) => ({ kind: 'set', value: text === 'true' }),
      })
      const form = new SettingsFormModel(ctx.configForms.get(id), specs)
      const datasets = form.bind(() => ({
        ...form.shell(),
        autoDetect: form.field('autoDetect'),
        ...Object.fromEntries(fields.map(([field]) => [field, form.field(field)])),
      }))
      ctx.effect(() => () => form.dispose(), 'datasets: form')
      ctx.slots.inject('settings.section.icon', () =>
        ctx.slots.register({ name: 'settings.section.icon', id }, icon),
      )
      ctx.effect(
        () =>
          ctx.configForms.whileServed([id], () =>
            ctx.slots.inject('settings.section', () =>
              ctx.slots.register(
                {
                  name: 'settings.section',
                  id,
                  order: 60,
                  locale: ns,
                  label: () => t('title'),
                  inject: () => ({ hooks: { datasets }, ...form.actions() }),
                },
                page,
              ),
            ),
          ),
        'datasets: settings',
      )
    }
    return { inject: ['slots', 'locale', 'configForms'], apply }
  },
})
