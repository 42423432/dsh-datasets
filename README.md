# DSH Datasets

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的网页采集插件。告诉 Agent 你需要哪些字段，先预览样本，再把多个网站的数据保存到本地。后续采集可以比较历史快照、回查字段原文，并导出 CSV 或 SQLite。

## 安装

适用于 DSH `0.3.0` RC 系列（从 RC.1 起，已适配 RC.4）。打开 **插件 → 添加插件**，输入 npm 包名 [`dsh-datasets`](https://www.npmjs.com/package/dsh-datasets)，安装后点击 **立即启用**。

在 **设置 → 网页采集** 调整页数、重试和浏览器超时。在 **插件 → 已安装** 刷新检查更新。通过 GitHub 安装的用户请在 **插件 → 发现** 更新，详见[安装与迁移](https://github.com/42423432/dsh-datasets/blob/main/docs/installation.md)。

## 快速开始

在 DSH 标准模式里打开本地工作区，直接描述需要的结果。默认开启的「自动识别采集需求」会向 Agent 推荐合适的工具，无需输入插件名。

> 把 https://books.toscrape.com/ 前两页的书名、价格和详情链接整理成表，叫“图书目录”。先给我看 3 条，等我确认后再导出 CSV。

之后在同一工作区更新数据。

> 更新“图书目录”，看看哪些书降价了，附上新旧价格和原文链接。

数据、网页快照和导出文件保存在工作区的 `.dsh-datasets/` 目录。

[使用指南](https://github.com/42423432/dsh-datasets/blob/main/docs/usage.md) · [采集示例](https://github.com/42423432/dsh-datasets/tree/main/examples) · [跨页检查与历史复验](https://github.com/42423432/dsh-datasets/blob/main/docs/automatic-replay.md) · [开发与发布](https://github.com/42423432/dsh-datasets/blob/main/docs/development.md)
