# 采集示例

把一个 JSON 文件放到 DSH 的本地工作区。每份文件包含预览参数 `preview` 和待验证的规则 `candidate_config`，两份示例都只采集一页。

| 文件 | 页面 | 采集内容 | 主键 |
| --- | --- | --- | --- |
| [node.json](node.json) | [Node.js 历史版本表](https://nodejs.org/en/about/previous-releases) | 主版本、首次发布时间、最后更新日期和状态 | 主版本 |
| [quotes.json](quotes.json) | [Quotes to Scrape](https://quotes.toscrape.com/js/) | 浏览器渲染后的引文和作者 | 引文原文 |

## 先验证，再采集

在同一工作区依次发送下面两条请求。试用动态页面时，把文件名换成 `quotes.json`。保留文件中的 `<source_id>` 占位符，让 Agent 根据预览结果替换。

> 读取 node.json，把 preview 交给 dataset_preview。用返回的 source_id 填入 candidate_config，再用 draft_id 和最新修订号调用 dataset_revise。展示前三条记录、主键和字段证据，先不要发布。

核对列名、字段含义和样本值。若网页已改版，先修订规则，通过复验后再继续。

> 确认样本。请发布规则，采集一页并导出 CSV。告诉我运行状态、记录数、异常字段和导出路径。

下次更新使用同一个数据集 ID。引文原文有变时，示例会把它识别为一条新记录。

## 运行条件

- 静态页面可能超过宿主抓取上限。如果提示页面被截断，检查 DSH 的 `web-fetch-http.maxBodyChars`，参见[历史测试中的配置示例](../docs/validation/0.1.1.md#复现条件)。
- 动态页面需要 Chromium、Chrome 或 Edge。浏览器未被识别时，设置 `DSH_DATASETS_CHROMIUM` 指向浏览器可执行文件并重新启动 DSH。

更多说明见[采集问题排查](../docs/usage.md#采集问题排查)。
