# 工具与采集规则

## 工具和数据

| 调用 | 行为 |
|---|---|
| `dataset_preview` | 新建传 `name, entry_urls`。编辑传 `dataset_id`。按 `draft_id, link_id` 继续取详情样页。预览每来源最多 3 个不同网址。 |
| `dataset_revise` | 提交 `draft_id, expected_revision, candidate_config, examples`。在同一快照上重放规则，查看 `publishable`、碰撞、字段和断言错误。 |
| `dataset_publish` | 提交草稿 ID、最新修订号和预览返回的 `base_version_id`，首次为 null。发布版本固定后才可正式采集。 |
| `dataset_run` | `start` 使用数据集 ID，`pause / resume / cancel` 使用运行 ID。每次操作提供新的 `request_id`，重复发送同一操作时复用。默认每批 8 个页面任务，每来源上限 50 页，含详情。 |
| `dataset_read` | `datasets / tasks / runs / records / changes / evidence / conflicts / repairs`。历史查询指定 `as_of_run_id`，分页保留原筛选和排序并回传 `next_cursor`。 |
| `dataset_export` | `dataset_id, format`，可选 `as_of_run_id, fields`。CSV 包含核实状态与来源。SQLite 的 records 表支持选择字段，history 包含该数据集截至指定轮的完整历史和网页快照。 |

数据库与导出文件位于工作区的 `.dsh-datasets/`。SQLite 使用 `items` 保存版本化的 JSON 文档，`claims` 保存执行租约。备份时应先结束写入，或使用 SQLite 的备份功能。网页快照随运行累积。分享原始数据库或 SQLite 导出前需确认快照内容适合分享。

## 规则示例

`dataset_revise` 的 `candidate_config` 示例。把 `source_id` 替换为预览返回的值。示例将价格保留为带货币符号的字符串。末页缺少可验证标志时检查覆盖说明。

```json
{
  "schema_version": 1,
  "fields": [
    {"id": "url", "label": "详情链接", "type": "url"},
    {"id": "title", "label": "书名", "type": "string"},
    {"id": "price", "label": "价格原文", "type": "string"}
  ],
  "sources": [{
    "source_id": "<来自预览>",
    "entry_url": "https://books.toscrape.com/",
    "key_fields": ["url"],
    "list": {
      "container_selector": "section:has(article.product_pod)",
      "row_selector": "article.product_pod",
      "pagination": {"mode": "next", "next_selector": "li.next a"}
    },
    "mapping": {
      "url": {"selector": "h3 a", "attr": "href"},
      "title": {"selector": "h3 a", "attr": "title"},
      "price": {"selector": ".price_color", "read": "text"}
    }
  }]
}
```

`examples` 可传 `[{"snapshot_id":"<样本 ID>","locator":"0","field":"title","expected":"A Light in the Attic"}]`。历史样例只约束其对应快照。日期字段接受 `YYYY-MM-DD` 或带时区的 ISO 日期时间，按来源写出的年月日保存，保留原文证据。例如 `2026-12-15T00:05:00+08:00` 存为 `2026-12-15`。单页使用 `pagination.mode=single`，翻页使用 `next`，浏览器交互使用 `interaction`。

动态来源示例配置（放在单个来源的 `render` 中）：

```json
{
  "mode": "browser",
  "ready_selector": "main.events",
  "expand_selector": "button[aria-expanded=false]",
  "advance": "click_more",
  "more_selector": "button.load-more",
  "end_selector": ".feed-end",
  "max_steps": 10,
  "max_actions": 60,
  "timeout_ms": 30000
}
```

展开按钮应在展开后退出选择器匹配。`scroll` 用于滚动，`none` 用于只需渲染的单页。公开页面只跟进同源链接，浏览器限制同源 GET 资源，跨域脚本、登录页和依赖 POST 的交互可能无法完成。浏览器使用 Node.js 的 fetch 调度器，继承宿主已启用的代理设置。每份网络资源解压后最多 5 MB，DOM 最多 200 万字符。本地插件按域名解析结果检查公开地址，部署到共享主机时还应在网络出口限制访问范围。

## 使用提示

- 静态 HTML 没有记录时，用相同 `draft_id` 再调用 `dataset_preview`，传入 `render` 和目标 `source_id`。同一来源、角色、网址的旧预览会被替换，历史快照和样例仍保留。发布时记得在来源配置中保存 `render`。
- 在 https://quotes.toscrape.com/js/ 可使用 `{"mode":"browser","ready_selector":".quote","timeout_ms":30000}`。只采集第一页时，容器为 `body`，记录为 `.quote`，取 `.text` 和 `.author` 的文本，分页设为 `single`。修改规则时，已经采样的详情页会在对应列表行显示合并后的字段和 `detail_snapshot_id`。
- 读取记录或变化时，先看 `as_of_run_id`。如果结果中出现 `latest_attempt`，检查最近尝试的状态、运行 ID 和覆盖范围。上轮失败时仍可查到以往的数据。改变列表范围后，范围外的旧记录标记为 `unverified`。改变键的字段类型会中止跨版本对比。
- 修复预览的 `affected_fields` 按快照 ID 列出异常字段。每个异常字段都要提供对应异常快照的正确值。空容器等无法定位字段的情况，需要至少一个来自异常快照的字段样例。

## 更新、修复和任务

- 变化按来源和业务键对齐。`rule_corrected` 表示在同一旧快照上改规则引起的差异。`source_changed` 比较同一规则下的前后值。若证据不足则显示 `not_comparable`。`not_seen` 只表示在完整检查的范围内本次未出现。
- 改版时运行摘要返回 `repair_suggested`。让 Agent 使用 `dataset_preview(dataset_id,repair_id)` 检查异常和历史样本，提交修改后的规则及受影响字段的正确值。每条修复记录允许两次候选复验。用户核对后，Agent 使用 `confirm_repair=true` 发布。撤回可通过 `from_version_id` 派生旧配置并复验。语义判断和选择器生成由宿主模型负责。
- 同一数据集一次只允许一轮未结束。工作区同时最多两轮采集，浏览器名额一个，同源串行。任务随工具调用推进，排队或暂停时用 `resume` 继续。中断时按任务快照和租约恢复。若宿主把调用串行化，控制操作在批次之间生效。

## 排序、样例与导出列名

- 数值字段按数值升降序排列，覆盖负数和小数。
- 同一草稿、快照、行和字段再次提交示例会更新预期值。沿用未重填的行数约束，保留其他示例，已发布版本的样例保持不变。同一次提交中的每个位置只能指定一个预期。
- 当 CSV 用户字段与元数据列或字段证据列重名时，仅对冲突的用户值列加 `field.` 前缀。例如记录状态仍叫 `status`，网页里的状态值叫 `field.status`。重复请求相同导出字段会被拒绝。
