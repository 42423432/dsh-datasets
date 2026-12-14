# DSH Datasets 测试报告

2026-12-14 · Linux · DSH 0.3.0-rc.1 · Node.js 24.22.3 · Chromium 156.0.8078.79

## 结论

原版 v0.1.1 可完成三站采集，在负数与小数排序、草稿样例修改、CSV 重名列三个场景存在问题。候选版 v0.1.2-rc.1 在隔离目录中修复了这些问题。两个版本的安装包和源码包分开提供，原始工作目录未改动。

| 检查项 | v0.1.1 | v0.1.2-rc.1 |
| --- | ---: | ---: |
| 干净目录 npm ci 与 TypeScript 编译 | 通过 | 通过 |
| 安装包内 11 个文件与构建结果逐字节比较 | 一致 | 一致 |
| 原套件，含两项 Chromium 测试 | 17/17 | 17/17 |
| 新增边界测试 | 2/8 | 8/8 |
| 总计 | 19/25 | 25/25 |
| DSH Web 与 Headless 隔离安装 | 通过 | 通过 |
| Headless 在线运行 | 3 站各两轮 | 3 站各两轮 |

## 新增测试与修复

| 测试 | 原版结果 | 候选版结果 |
| --- | --- | --- |
| 负数升序 | -2 排在 -10 前面 | -10、-2、12 |
| 小数升序与降序 | 字符串排序使部分小数错序 | 按数值比较 |
| 草稿中把同一位置的 100 修正为 -10 | 旧样例仍让复验失败 | 新值替换旧值 |
| 同时有行数、其他行的约束 | 原错误样例无法纠正 | 修改单个字段保留其余约束 |
| 业务列 status | 与系统状态同名 | 业务列改用 field.status |
| 业务列 code_url | 与证据地址同名 | 业务列改用 field.code_url |
| 翻页中途刷新 | 游标仍读取原轮次 | 通过 |
| 调换行序、增删、重现和字段变化 | 正确区分 | 通过 |

候选版只更新当前草稿样例，保留历史版本。相同位置在一次请求中只能给一个预期值。CSV 仅给与系统或证据列冲突的值列添加 field. 前缀，调用方按列名取值时要留意这一变化。

## 在线验证

两个版本分别用新建的 Headless profile 与独立工作区，均执行预览、复验、发布、采集两次、查询和 CSV 导出。下表为每个版本各自的实测结果，按站点计数，不重复合并两轮。

| 网站 | 采集范围 | 首轮 | 次轮 | 次轮变化 | 两轮状态 | 导出核对字段数 |
| --- | --- | ---: | ---: | ---: | --- | ---: |
| [Node.js](https://nodejs.org/en/about/previous-releases) | 静态版本表 | 25 | 25 | 0 | completed | 100 |
| [Quotes to Scrape](https://quotes.toscrape.com/js/) | Chromium 渲染第一页 | 10 | 10 | 0 | completed | 20 |
| [Books to Scrape](https://books.toscrape.com/) | 图书目录前两页 | 40 | 40 | 0 | partial，page_budget | 80 |

每版 75 条记录，站内业务键均唯一。核对了导出值、质量标记、证据值、来源网址和快照网址，200 个字段一致，三个 SQLite 数据库的完整性检查均为 ok。这验证了数据流的一致性，未独立人工核实网站内容的事实准确性。图书目录还有后续页面，达到测试设定的两页上限，因此按预期报告部分完成。

## 复现

1. 解压候选版源码包，进入 dsh-datasets 目录，执行 npm ci 后执行 npm test。浏览器测试需要 Chromium，可将 DSH_DATASETS_CHROMIUM 指向浏览器可执行文件。
2. 若要在原版复现失败，将候选包的 test/acceptance.test.mjs 放入原版源码副本的 test 目录，执行 npm ci 和 npm test。只运行新增测试可以在 npm run build 后执行 node --test test/acceptance.test.mjs。
3. 在线示例使用源码包 examples 下的 node.json 和 quotes.json。按 examples/验证记录.md 调整隔离测试 profile 的 web-fetch-http.maxBodyChars 至 500000，避免 Node.js 页面超出默认 10 万字符上限。图书目录使用 article.product_pod 作为行，取 h3 a 的 href 为主键、title 为书名，以 li.next a 翻页，max_pages 设为 2。

## 验证边界

云端未配置 DeepSeek API 密钥。模型端使用预设工具调用的本地模拟响应，真实 DSH、网络、浏览器、存储和 CSV 导出参与测试。不能据此判断模型自主提取规则的成功率。Web profile 只验证安装。没有在用户的 Windows 本机操作，也未做长期运行测试。两次安装均有 pnpm 对等依赖警告，Headless 实测六个工具均成功调用。

## 安装包 SHA-256

- v0.1.1 `1e498ff7037e21c90e2c97bab5117a86498f646d523a07b08cd461a7cf7a1c03`
- v0.1.2-rc.1 `125a26e546f16b3751c32abcdd1c050ac662c22cc55baccdbf6fb8aa1de2460b`
