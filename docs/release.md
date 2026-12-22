# 发布到 DSH 客户端

DSH 从默认分支根目录的 [index.json](../index.json) 读取版本列表。索引中的每个版本指向同一仓库 `dsh-releases` 分支历史中的完整 40 位提交。该分支根目录包含编译后的插件，安装时无需编译 TypeScript。Git 标签指向源码，供查阅和回溯。

## 兼容性和更新入口

DSH「已安装」页只对通过 npm 包名安装的第三方插件批量查询版本，默认推荐正式版。GitHub 安装由「发现」页读取本索引。发布 Git 标签、上传压缩包或单独发布 npm 包，都不会改变已有安装的来源。

开发依赖中的 `dsh-agent`、`dsh-llm`、`dsh-tools` 和 `dsh-plugin-market-index` 固定到同一版 SDK。用目标客户端验证安装、升级和插件加载。扩展兼容范围时，同步修改 `engines.dsh`、`@deepseek-ai/dsh-tools` 和 `@deepseek-ai/dsh-llm` 的 peer 范围与兼容性测试。DSH 优先检查 `engines.dsh`，发布脚本用它生成新版本索引，保留旧版的兼容声明。

## 构建 GitHub 和 npm 共用的安装文件

从最新的 `main` 开始，确认本地能读取 `origin/dsh-releases` 的历史。修改版本号时同步提交 `package.json` 和 `package-lock.json`。例如，发布下一个候选版本可以运行以下命令。

```sh
git fetch origin main dsh-releases
npm ci --ignore-scripts
npm version prerelease --preid=rc --no-git-tag-version
git add package.json package-lock.json
git commit -m "Bump plugin version"
npm run release:prepare
```

`release:prepare` 读取已提交的 HEAD，在临时目录中安装依赖并重新编译，检查提交的 `dist/` 与构建结果一致后打包。它移除仅用于开发的依赖和脚本，检查运行入口，用 DSH 官方解析器校验索引，最后创建本地安装提交并更新 `index.json`。已发布版本不会被覆盖。若本地发布分支与索引不一致，先核对并快进分支，保留尚未推送的发布。

检查索引中版本、DSH 兼容范围和安装提交。确认后把索引和安装分支一起推送。以下命令假设当前分支可快进远端 `main`。

```sh
git diff -- index.json
git log -1 --stat dsh-releases
git add index.json
git commit -m "Update DSH plugin index"
git push --atomic origin HEAD:main dsh-releases
```

## 发布到 npm

在含有 `dsh-releases` 历史的仓库中运行。脚本从索引指向的 Git 提交生成 `.tgz`，校验包名、版本、DSH 兼容性与入口。首次发布前，确认有权使用包名并使用启用双重验证的 npm 账号。不要提交凭据。

```sh
npm run release:npm
npm login --registry=https://registry.npmjs.org/
npm run release:npm -- --publish
npm view dsh-datasets dist-tags --registry=https://registry.npmjs.org/
```

第一条只打包并预演。带 `--publish` 时会先核对远端安装提交，再发布到公共 npm。正式版使用 `latest`，候选版使用 `next`。不要将候选版标记为正式版。发布后用 `npm view dsh-datasets@<版本> dist.integrity` 核对脚本输出的完整性摘要。若 npm 发布失败，保留已发布的 Git 提交，解决授权问题后重试 npm 步骤。

npm 接受发布后可能需要几分钟处理。首次发布期间可能短暂显示 `0.0.0-stage`，请等待目标版本可见再下载，避免缓存旧的 404 响应。可用 `npm pack dsh-datasets@<版本> --ignore-scripts` 在空目录下载并对照本地安装包。

在独立 DSH 配置中按包名安装，确认来源是 npm，刷新「已安装」检查更新。测试升级时使用低于目标版本的旧版，确认更新后插件保持启用并能打开设置。

## 验证 GitHub 更新

1. 在隔离的 DSH profile 中启用「自定义插件索引」，将本仓库地址添加到「发现」。通过条目详情的版本列表安装上一版，或使用脚本打印的上一版完整 Git 安装地址。
2. 刷新「发现」，核对目标版本，确认更新。检查「已安装」的当前版本、启用状态和「设置 → 网页采集」。如果 DSH 提示重启，重启该 profile。
3. 再次刷新，确认没有重复提示。Git 更新要求来源仓库和包目录一致，版本严格递增。DSH 默认推荐兼容的最新正式版。

## 其他安装方式

无法使用 Git 索引时，可在「添加索引源」中输入 `https://raw.githubusercontent.com/42423432/dsh-datasets/main/index.json`。安装程序仍需访问 GitHub。Headless 可用 `dsh plugin --profile headless add "git+https://github.com/42423432/dsh-datasets.git#<完整安装提交>"`，替换为索引中 `source.commit` 的值。不同 profile 独立管理插件。
