# RocketSolver MCP

用自然语言在本机 Windows 上操作 RocketSolver 原版窗口。这个私有项目提供 MCP 工具、Codex 安装入口和原版 GUI 的控制代码。每台电脑使用自己的 RocketSolver 安装、用户数据和任务目录。仓库不包含 RocketSolver、求解模块二进制、用户牌局或激活凭据。

## 在另一台电脑安装

需要 Windows x64、有桌面的交互式登录会话、PowerShell 7（`pwsh`）、Git、Node.js 22 或更新的 x64 版本（已验证 24.x，附带 npm）、可用的 Codex CLI，以及该电脑上已合法安装并可正常使用的受支持 RocketSolver。私有仓库需要先用有读取权限的 GitHub 账号登录 Git。当前确认过的是 **1.15.0 的一个具体构建**；程序版本号相同也可能有不同的安装包。安装脚本会验证文件指纹，遇到尚未适配的构建会停止。

在希望保留源码的数据盘目录运行以下命令。例如，先用 `Set-Location E:\` 切换到 E 盘，再克隆仓库。

```powershell
git clone https://github.com/ggcareking/rocketsolver-mcp.git
cd rocketsolver-mcp
pwsh -NoProfile -File .\scripts\install.ps1
```

如果无法自动定位，把下面三个示例路径换成这台电脑的实际目录。 `AppDir` 是含 RocketSolver.exe 的安装目录，`UserDataDir` 指向原版已在使用的用户数据目录。`WorkspaceDir` 保存运行时、输入副本、检查点和求解结果。新安装优先使用 E 盘；也可以指定其他本地数据盘。保存前会检查实际磁盘，防止通过目录联接写回 C 盘。原版 Jobs 的作业暂存目录和结果目录也遵守这条规则。C 盘上的历史 RSL 可继续作为输入。

```powershell
pwsh -NoProfile -File .\scripts\install.ps1 -AppDir 'E:\RocketSolver\App' -UserDataDir 'E:\RocketSolverData\UserData' -WorkspaceDir 'E:\RocketSolverData'
```

本机设置由 setup 生成，默认保存在克隆目录内的 `rocketsolver.local.json`，Git 会忽略它。默认安装方式将项目依赖和 npm 下载缓存放在克隆目录内，显式设置的 npm 缓存目录优先。可通过 `ROCKETSOLVER_MCP_CONFIG` 指向另一份绝对路径配置。新开 Codex 会话后，可以说：“检查 RocketSolver 是否就绪”“打开这个 RSL，告诉我节点数和迭代数”“用 16 线程计算，再把结果另存”。首次试用可先选择一份已有的 RSL 做只读检查。

### 通过 Codex 插件管理器安装

只需用自然语言调用时，上面的安装脚本即可完成注册。若希望在 Codex 的插件列表里管理本项目，可选择下面的安装方式。同一台电脑选择一种注册方式即可，以免同一组工具出现两次。

在克隆目录中安装依赖，并用本机实际路径运行 `node setup.cjs`。生成的目录包含匹配本机配置的启动设置，供这台电脑的 Codex 使用。

```powershell
npm ci --ignore-scripts --cache .\.npm-cache
node setup.cjs --app-dir 'E:\RocketSolver\App' --user-data-dir 'E:\RocketSolverData\UserData' --workspace-dir 'E:\RocketSolverData'
pwsh -NoProfile -File .\scripts\build-plugin.ps1 -Destination 'E:\RocketSolverData\PluginMarketplace'
codex plugin marketplace add 'E:\RocketSolverData\PluginMarketplace'
codex plugin add rocketsolver-mcp@rocketsolver-local
```

## 更新与卸载

通过安装脚本注册时，在自己的 Git 克隆目录中运行 `pwsh -NoProfile -File .\scripts\update.ps1` 获取 GitHub 更新。查看安装状态可运行 `npm run doctor` 或 `codex mcp get rocketsolver`。用 `pwsh -NoProfile -File .\scripts\uninstall.ps1` 撤销本项目创建的 MCP 注册。版本基线可以在 [GitHub Releases](https://github.com/ggcareking/rocketsolver-mcp/releases) 查看。

使用 Codex 插件管理器注册时，在克隆目录运行 `git pull --ff-only`。为新版重新运行上面的 `build-plugin.ps1`，将 `-Destination` 指向新目录。然后在 PowerShell 中用下面的命令切换版本，替换示例中的新版目录。Codex 会将这种安装方式的插件依赖复制到自己的插件缓存中。

```powershell
codex plugin remove rocketsolver-mcp@rocketsolver-local
codex plugin marketplace remove rocketsolver-local
codex plugin marketplace add 'E:\RocketSolverData\PluginMarketplace-new'
codex plugin add rocketsolver-mcp@rocketsolver-local
```

## 使用方式

| 任务 | 行为 |
| --- | --- |
| 检查安装、读取接口清单 | 在启动求解前核对本机配置、运行时与版本。 |
| 开始、查看和停止任务 | MCP 返回任务编号；长任务可以单独查状态、请求停止和读结果。计算默认固定 16 线程。 |
| 原版 GUI 实时求解 | 在原版窗口打开、计算、暂停和保存。窗口状态和结果文件分别核验。需要 Windows 桌面可用。 |
| 高级步骤与批处理 | 支持建树、范围、策略查询、节点锁、子树和 Jobs。建树与锁修改按阶段展示保存的真实 RSL。不同操作的可视化边界见 [GUI 工作流](docs/gui.md)。 |

MCP 提供 7 个工具。用 `rocketsolver_doctor` 检查环境，`rocketsolver_catalog` 查看当前构建可调用的方法。用 `rocketsolver_start` 提交任务，再用返回的编号调用 `rocketsolver_status` 和 `rocketsolver_result`。长时间求解与批处理可通过 `rocketsolver_stop` 请求正常停止。`rocketsolver_queue` 调整显式选择独立原生批处理时的待运行队列。每次更换构建或机器都应先做诊断。

MCP 使用本机标准输入输出（stdio）。终端测试可运行 `npm test`。其他 MCP 客户端可配置 `command` 为本机 Node 可执行文件，`args` 为克隆目录中 `bin/rocketsolver-mcp.cjs` 的绝对路径，按需在环境中指定 `ROCKETSOLVER_MCP_CONFIG`。不要把 shell 命令、许可证密钥或登录凭据作为任务参数。

安装与更新脚本面向包含 package-lock.json 的 Git 克隆。开发时使用 `npm ci --ignore-scripts` 安装锁定依赖。模拟协议测试不需要 RocketSolver；真实 GUI 测试需要受支持的本机安装。
