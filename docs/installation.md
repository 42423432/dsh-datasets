# 安装与更新

适用于 DSH `0.3.0` RC 系列（从 RC.1 起，已适配 RC.4）。同一个 DSH profile 选择一种安装来源。Web 和 Headless 各自管理插件与设置。

npm 包、GitHub 索引和当前 `main` 分支都包含预编译文件，无需运行安装脚本。自动识别采集需求从插件 `0.3.0` 开始提供。安装前检查来源和版本，如果 npm 的 `latest` 仍为 `0.2.1`，请用 GitHub 索引获取新版。

## GitHub 索引

在客户端打开 **插件 → 实验性插件**，启用 **自定义插件索引**。

1. 打开 **插件 → 发现 → 添加索引源**。
2. 粘贴 `https://github.com/42423432/dsh-datasets`，文件路径和 Git 引用留空。
3. 选择 **DSH Datasets 网页采集**，点击 **安装** 并启用。

如果客户端要求索引文件的完整地址，填写 `https://raw.githubusercontent.com/42423432/dsh-datasets/main/index.json`。安装时也需要能访问 GitHub。

GitHub 安装的插件在 **插件 → 发现** 中更新。选择此索引并刷新，点击 **更新**。如果旧版来源没有固定的提交号，可能只显示「有新版本」。点击它打开旧版详情，卸载后从本索引重新安装一次，或切换到 npm。

直接用 `github:42423432/dsh-datasets` 安装会跟随默认分支，社区面板不会按 npm 包检查更新。需要客户端更新时，优先选上面的索引。

## npm

打开 **插件 → 添加插件**，输入包名 [`dsh-datasets`](https://www.npmjs.com/package/dsh-datasets)，安装后点击 **立即启用**。以后在 **插件 → 已安装** 刷新，打开插件详情即可查看和安装更新。

从 GitHub 或本地安装包切换到 npm 时，保留工作区的 `.dsh-datasets/` 并记下自定义设置。确认 npm 已能查到兼容版本后，卸载旧插件，再按包名安装一次。

## 启用时提示找不到 dist/index.js

旧的 GitHub 默认分支提交和源码标签 `v0.2.1` 缺少编译文件。即使版本号显示为 `0.2.1`，客户端也可能继续使用旧提交。

1. 记下自定义设置，保留工作区的 `.dsh-datasets/`。
2. 在当前 DSH 客户端的 **插件 → 已安装** 中卸载 `dsh-datasets`。
3. 从上面的 GitHub 索引重新安装并启用。确认插件显示「运行中」，再核对版本和自定义设置。

Headless 用户可退出对应的 DSH 进程，在命令行安装索引中的 `0.3.0` 固定提交。此命令只影响 `headless` profile。

```sh
dsh plugin --profile headless add "git+https://github.com/42423432/dsh-datasets.git#99d72232b783e61da22430aea1cb9e19426b36fb" --ignore-scripts
```

## 版本兼容性

插件 `0.2.0` 只声明了 DSH RC.1 和 RC.2。升级到 DSH RC.3 后，如果旧插件显示「不兼容」，按原安装来源更新到 `0.2.1` 或更新的兼容版本，无需添加版本豁免。安装后在[设置 → 网页采集](usage.md#插件设置)核对参数。
