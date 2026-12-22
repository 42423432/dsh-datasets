# DSH Datasets

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的网页采集插件。用自然语言告诉 Agent 要采集哪些字段，把多页网页整理成可更新的本地数据集。支持对比历史记录、查看字段原文，导出 CSV 或 SQLite。

## 使用示例

在 DSH 标准模式下打开本地工作区，直接描述需求，无需指定插件或工具名。

> 把 https://books.toscrape.com/ 前两页的书名、价格和详情链接整理成“图书目录”。先给我看 3 条，确认后再导出 CSV。

以下是[实测采集](https://github.com/42423432/dsh-datasets/blob/main/docs/validation/0.3.0.md)的前三条记录。点击书名可查看详情。

| 书名 | 价格 |
| --- | ---: |
| [A Light in the Attic](https://books.toscrape.com/catalogue/a-light-in-the-attic_1000/index.html) | £51.77 |
| [Tipping the Velvet](https://books.toscrape.com/catalogue/tipping-the-velvet_999/index.html) | £53.74 |
| [Soumission](https://books.toscrape.com/catalogue/soumission_998/index.html) | £50.10 |

下次在同一工作区按名称更新，复用已保存的采集规则。

> 更新“图书目录”，列出比上次便宜的书，附上新旧价格和原文链接。

## 安装与更新

适用于 DSH `0.3.0-rc.1` 至 `0.3.0-rc.4`。推荐通过 GitHub 索引安装，无需运行安装脚本。

1. 在 **插件 → 实验性插件** 开启 **自定义插件索引**。
2. 打开 **插件 → 发现 → 添加索引源**，粘贴 `https://github.com/42423432/dsh-datasets`。
3. 选择 **DSH Datasets 网页采集**，安装并启用。后续在 **发现** 刷新该索引即可检查更新。

[npm 版](https://www.npmjs.com/package/dsh-datasets) `0.2.1` 不含自动识别功能。如需此功能，请通过上述索引安装 `0.3.0`。详见[安装与迁移指南](https://github.com/42423432/dsh-datasets/blob/main/docs/installation.md)。

## 设置与数据

在 **设置 → 网页采集** 中调整自动识别、页数上限和重试次数。自动识别默认开启，插件会向 Agent 推荐工具，由模型决定是否调用。

数据集、网页快照和导出文件保存在当前工作区的 `.dsh-datasets/` 目录。

[使用指南](https://github.com/42423432/dsh-datasets/blob/main/docs/usage.md) · [采集示例](https://github.com/42423432/dsh-datasets/tree/main/examples) · [跨页检查与历史复验](https://github.com/42423432/dsh-datasets/blob/main/docs/automatic-replay.md) · [开发与测试](https://github.com/42423432/dsh-datasets/blob/main/docs/development.md)
