# 开发与测试

使用 Node.js `24.22.3`。在仓库根目录执行以下命令。依赖安装时可以禁用生命周期脚本。

```sh
npm ci --ignore-scripts
npm test
```

`npm test` 先编译 TypeScript，再运行 `test/*.test.mjs`。浏览器测试会查找 `DSH_DATASETS_CHROMIUM`、Playwright 对应的 Chromium 或 `/usr/bin/chromium`。如果都不可用，相关用例会跳过。检查测试摘要中的 `skipped` 数量。

直接从 GitHub 安装时，DSH 使用仓库里的 `dist/`。修改 `src/` 后运行 `npm test`，将生成的 JavaScript 和源码一起提交。如果删除或重命名源文件，同步移除旧的编译文件。

## 目录与入口

| 位置 | 用途 |
| --- | --- |
| [src/index.ts](../src/index.ts) · [cordis.patch.yml](../cordis.patch.yml) | 注册六个工具并加载 DSH 组合包 |
| [src/intent.ts](../src/intent.ts) · [test/intent.test.mjs](../test/intent.test.mjs) | 当前请求的意图识别、工具可见性和后续操作测试 |
| [client.js](../client.js) · [src/settings.ts](../src/settings.ts) | 客户端设置页、参数校验和默认值 |
| [src/](../src/) | 抓取、规则推断、草稿、回放、任务执行、变更对比和本地存储 |
| [test/](../test/) | 按功能组织的测试，公共页面样本和调用封装在 [fixtures.mjs](../test/fixtures.mjs) |
| [examples/](../examples/README.md) | 可交给 Agent 使用的静态和动态页面配置 |
| [scripts/](../scripts/) · [index.json](../index.json) | 准备 GitHub 安装分支与 npm 包，维护客户端索引 |

## 只运行相关测试

修改 TypeScript 后先重新编译。下面只检查规则推断和历史复验。

```sh
npm run build
node --test test/suggest.test.mjs test/replay.test.mjs
```

`test/examples.test.mjs` 在本地检查示例的入口、渲染参数和字段映射。网站改版后还需按[示例说明](../examples/README.md)重新预览，核对实际内容。

## 打包与发布

源码没有自动构建钩子。手动打包前先运行 `npm run build`，再用 `npm pack --ignore-scripts --dry-run` 检查文件清单。正式发布请按[发布流程](release.md)生成经过验证的 GitHub 和 npm 安装文件。保持根目录的 `index.json` 和 `dsh-releases` 分支可访问，已安装的客户端会用它们检查更新。

## 版本验证记录

以下报告记录对应版本和当时的测试环境。当前版本的行为以[使用指南](usage.md)和本次测试结果为准。

- [0.3.0 · 自动识别、构建一致性与两页图书采集](validation/0.3.0.md)
- [0.2.0-rc.1 与 rc.2 · 规则推断、跨页检查与历史复验](validation/0.2.0-rc.1-2.md)
- [0.1.2-rc.1 · 排序、样例修订和 CSV 导出回归测试](validation/0.1.2-rc.1.md)
- [0.1.1 · 静态与动态页面验证](validation/0.1.1.md)
