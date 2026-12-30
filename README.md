# 个人工作看板 · 协作操作版

在 Orca 侧栏按工作区查看 Markdown 待办，更新进展和处理人，核对草稿后交给本机 Bot。支持关单补录和撤销任务修改。撤销操作不会收回已发送的消息。

**仅限 macOS · 须配对本地 Node.js 服务 · trusted-worker 以当前用户权限运行。** 请先阅读[权限说明](#环境与安全边界)，再按[配置与安装](#配置与安装)启动后端。单独安装插件不会启动服务。

[下载 v0.3.8 完整源码](https://github.com/46542338/orca-personal-workboard-plugin/archive/refs/tags/v0.3.8.zip) · [MIT](LICENSE) · Copyright (c) 2026 46542338

![个人工作看板，展示工作区筛选与分页接口回归任务](images/cover.png)

## 操作示例

以分页接口回归为例，先查看今日待办和等待条件，确认目标会话与草稿，再把测试进展写回任务页。以下图片由插件面板加载合成数据渲染，未实际发送消息。

| [任务总览](images/overview.png) | [发送前确认](images/dispatch.png) | [更新任务](images/update.png) |
|---|---|---|
| ![查看任务状态与下一步](images/overview.png) | ![核对本机助手与任务正文](images/dispatch.png) | ![记录进展和等待条件](images/update.png) |

v0.3.8 更新了目录介绍、封面和操作截图，功能与权限保持不变。解压到持久目录后可直接使用发布根，无需自行构建。

## 环境与安全边界

- macOS，Node.js 20 以上（建议 22），npm，无需安装 npm 依赖。Orca CLI 须在 PATH 内。插件要求 Orca ≥ 1.4.326、Manifest v2、Plugin API 1 和 trusted-worker。目标机仍需独立验收。
- 安装前检查四项能力 `workspace:read`、`workspace:write`、`agent:read`、`storage:own`。受信 worker 还使用 Node、lsof 和 ps 核验本地进程。服务可读取本机 Orca 会话及已配对环境的信息，写入任务、同步提醒和发送草稿会产生真实影响。仅在可信机器运行，不映射端口。
- 插件固定连接 127.0.0.1:4318。已有同名插件或服务时请在独立测试机安装，避免替换。工作目录和 Node 应为真实路径，服务入口及 Node 二进制须归当前用户所有、不可由组或其他用户写入、单文件小于 160 MiB，Node 路径以 /bin/node 结尾。
- 安装后单独配对。pair.mjs 将本机 Node 真实路径、摘要和后端目录保存在 ~/.workboard-live/pair.json（目录 0700、文件 0600），重跑会替换当前用户唯一配对。移动后端或更换 Node 需重新配对，删除此文件可解除配对。未配对或身份不符时连接失败。worker 固定校验 server.mjs 摘要，未覆盖其全部依赖。同一用户的进程可改配对文件，仅在可信本机使用。

- trusted-worker 具有当前用户的本机完整访问能力，四项声明仅限制宿主 API。后端通过 Orca CLI 读取工作区、会话与配对环境，投递正文会进入目标 Bot，可能由其模型服务处理。仅使用获准的任务和模型。插件和后端应从同一版本取得。不要直接在 Orca 管理的安装目录里运行后端或写入数据。

## 构建与合成测试

在仓库根目录执行。测试使用临时任务和模拟接口，不要求运行正式服务。

```sh
node release.mjs ../workboard-release
cd ../workboard-release
(cd local-board-backend && npm run build)
node --test plugin/tests/*.test.mjs
orca plugin validate "$PWD"
orca plugin check "$PWD"
orca plugin test "$PWD"
```

保留配对联调、宿主模拟契约、投递回读与防重、会话打开、写入撤销、关单和 HTTP 安全测试。合成测试不覆盖真实宿主、提醒授权或实际消息投递。plugin/build.mjs 会清空输出目录，请使用默认输出。release.mjs 要求全新目录，按白名单复制源码并在发布根构建主入口、lib 和面板。已有完整发布根可跳过构建。合成测试需使用满足上述权限的 Node。

## 配置与安装

1. 在空白测试库建立 `tasks/demo-a.md`，示例如下。默认库为 `~/work/WorkboardVault`。项目和可写文件由后端 `src/config.mjs` 的两张映射表限定，定制时同步调整。本人使用「本人」标记，示例项目名可替换。可选镜像与知识状态目录用 `BOARD_PIPELINE_MIRROR_DIR` 和 `PROJECT_MEMORY_STATE_DIR` 指定。

```markdown
# 示例甲
## 待办
- [ ] 验证本地看板
  - 当前处理人：本人
  - 在等什么：示例输入
  - 达到条件后的下一步：检查显示
```

   合成示例中，搜索「验证本地看板」应显示等待「示例输入」，下一步为「检查显示」。可预览助手草稿后取消，避免真实发送。

2. 从完整发布根的独立、持久副本启动服务。工作区目录由 Orca 管理，在 Orca 中添加本机项目及其工作树，仓库显示名和任务项目名一致有助于推荐。后端从 CLI 读取工作树路径，推荐排除已归档、Bots 和文件夹工作区。任务库路径与工作树可以不同，插件按工作区 ID 定位，关联会话有时只能打开工作区。示例默认上海时区，草稿来源固定显示 WorkboardVault，改库名时注意核对。

   先配对再启动服务，保持终端运行。另一个终端可用 `curl -fsS http://127.0.0.1:4318/api/health` 检查。按 Ctrl+C 停止。受控更新默认关闭，确认写入范围后可在启动前设置 `BOARD_CONTROLLED_UPDATE=1`。该开关不禁止所有写操作。

```sh
cd local-board-backend
export BOARD_VAULT_DIR="$HOME/work/WorkboardVault"
NODE_BIN="$(node -p 'process.execPath')"
"$NODE_BIN" pair.mjs
"$NODE_BIN" "$PWD/src/server.mjs"
```

3. 在完整发布根执行 `orca plugin install "$PWD"`，核对来源、权限和本次指纹后按 CLI 提示批准。安装插件不会自动运行后端。打开「个人工作看板」，核对示例卡和服务状态。
4. 在 Orca 本地创建或选择有权读取示例库的 Bot，配置自己的模型并创建一个开放的 Home Chat。投递要求本机名称为 `mac 助手` 的可用 Bot 及唯一 Home Chat。发送前核对目标和草稿，超时先查回执。可选的 `mini 助手` 用于读取配对环境。已回复的会话再次核验时偶尔仅显示「已送达」，请核对会话原文。复制标题和失焦提交可能需要前台焦点。
5. 提醒集成依赖 macOS EventKit 和提醒事项完整访问授权。普通 Node 模式可调用 osascript/JXA，未授权时提醒读取或联动写入可能失败。可选原生应用需要 macOS 14 以上和 Swift 工具链。在后端目录运行 `bash scripts/build-app.sh` 会编译、临时签名并注册本地应用。准备独立的 `Workboard Tasks` 清单。如需应用身份，先停 Node，在同一目录、同一环境运行 `BOARD_NODE_BIN="$NODE_BIN" BOARD_WORK_DIR="$PWD" "app/个人工作看板.app/Contents/MacOS/个人工作看板" --run-server`。授权前核对应用身份和清单，仅用合成提醒验证双端回读与撤销。自动启动时需另行核对环境变量和目录，仓库未附个人启动配置。

运行台账位于后端 .run/，插件另有宿主存储。请勿提交数据、凭据、日志、审批指纹、应用包或本机配置。Orca、Node 和 Apple 框架由目标机提供，仓库不分发这些组件。
