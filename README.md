# DSH Datasets

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的网页采集插件。用同一组字段名为多个网站分别生成采集规则，按来源检查样本质量，保存为可更新的数据集。支持跨页验证、历史快照回放、变更追踪和 CSV / SQLite 导出。

## 安装与更新

适用于 DSH `0.3.0-rc.1` 和 `0.3.0-rc.2`。同一份配置只选一种安装方式。

### npm（推荐）

打开 **插件 → 添加插件**，输入包名 [`dsh-datasets`](https://www.npmjs.com/package/dsh-datasets)，安装后点击 **立即启用**。以后在 **插件 → 已安装** 刷新，打开插件详情即可查看和安装更新。

从 GitHub 或本地安装包切换到 npm 时，保留工作区的 `.dsh-datasets/` 并记下自定义设置。确认 npm 已能查到兼容版本后，卸载旧插件，再按包名安装一次。

### GitHub 索引

在客户端打开 **插件 → 实验性插件**，启用 **自定义插件索引**。

1. 打开 **插件 → 发现 → 添加索引源**。
2. 粘贴 `https://github.com/42423432/dsh-datasets`，文件路径和 Git 引用留空。
3. 选择 **DSH Datasets 网页采集**，点击 **安装** 并启用。

GitHub 安装的插件在 **插件 → 发现** 中更新。选择此索引并刷新，点击 **更新**。如果旧版来源没有固定的提交号，可能只显示「有新版本」。点击它打开旧版详情，卸载后从本索引重新安装一次，或切换到 npm。

## 设置

在 **设置 → 网页采集** 调整采集参数。动态网页可通过 `DSH_DATASETS_CHROMIUM` 指定浏览器路径。参见[插件设置](docs/usage.md#插件设置)。

## 快速开始

在 DSH 中打开本地工作区，发送：

> 从 https://books.toscrape.com/ 采集书名、价格和详情链接，用详情链接作为唯一标识。先展示 3 条样本，等我确认后再采集前两页，保存为“图书目录”并导出 CSV。

之后在同一工作区更新数据：

> 更新“图书目录”的前两页，列出价格变化的书，附上新旧价格和原文链接。

数据和导出文件保存在工作区的 `.dsh-datasets/` 目录。

## 开发

使用 Node.js `24.22.3`。本地打包用于开发测试和离线安装。

```sh
npm ci
npm test
npm pack
```

[发布新版本](docs/release.md) · [工具与采集规则](docs/usage.md) · [静态页面示例](examples/node.json) · [动态页面示例](examples/quotes.json)
