# DSH Datasets

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的网页采集插件。用同一组字段名为多个网站分别生成采集规则，按来源检查样本质量，保存为可更新的数据集。支持跨页验证、历史快照回放、变更追踪和 CSV / SQLite 导出。

## 安装

需要 DSH `0.3.0-rc.1`，推荐使用 Node.js `24.22.3`。从源码安装时，先按下方[开发](#开发)步骤生成 `.tgz` 安装包。然后在安装包所在目录运行：

```sh
dsh plugin --profile web add "file:$PWD/dsh-datasets-0.2.0-rc.4.tgz"
dsh web
```

使用 Headless 时，将第一条命令中的 `web` 换成 `headless`。采集动态网页时，可用环境变量 `DSH_DATASETS_CHROMIUM` 指定 Chrome、Edge 或 Chromium 的可执行文件路径。

在 DSH Web 的 **设置 → 网页采集** 中调整列表页和详情页上限、每批任务数、重试次数、读取条数和浏览器超时。点击「保存」后对当前配置生效。详见[插件设置](docs/usage.md#插件设置)。

## 快速开始

在 DSH 中打开本地工作区，发送：

> 从 https://books.toscrape.com/ 采集书名、价格和详情链接，用详情链接作为唯一标识。先展示 3 条样本，等我确认后再采集前两页，保存为“图书目录”并导出 CSV。

之后在同一工作区更新数据：

> 更新“图书目录”的前两页，列出价格变化的书，附上新旧价格和原文链接。

数据和导出文件保存在工作区的 `.dsh-datasets/` 目录。

## 开发

```sh
npm ci
npm test
npm pack
```

[工具与采集规则](docs/usage.md) · [静态页面示例](examples/node.json) · [动态页面示例](examples/quotes.json)
