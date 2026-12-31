# 个人工作看板 · 协作操作版

在 Orca 侧栏按工作区查看 Markdown 待办，更新进展和处理人，核对草稿后交给本机 Bot。支持关单补录和撤销任务修改。撤销操作不会收回已发送的消息。

**仅限 macOS · 须配对本地 Node.js 服务 · trusted-worker 以当前用户权限运行。** 请先阅读[权限说明](#环境与安全边界)，再按[配置与安装](#配置与安装)使用。首次启用市场版时，仅从随插件校验通过的发行制品推进本地初始化与连接（不后台拉取源码、不执行任意 shell，不新增宿主权限）；如本机缺少受信任 Node 20+ 或需要人工确认，面板会明确说明原因并提供一键初始化或手动命令。

[下载 v0.3.12 完整源码](https://github.com/ContenWorks/orca-personal-workboard-plugin/archive/refs/tags/v0.3.12.zip) · [MIT](LICENSE) · 发布者 [ContenWorks](https://github.com/ContenWorks) · [问题与建议](#一起把个人工作看板做得更好)

![个人工作看板，展示工作区筛选与分页接口回归任务](images/cover.png)

## 安装来源与旧版迁移

本仓库的 GitHub 账号由 `46542338` 更名为 `ContenWorks`，MIT 许可保留原版权声明。插件名与短 ID `workboard-live` 不变。按 [Orca 作者指南](https://github.com/stablyai/orca/blob/main/docs/reference/plugin-authoring.md)，自 v0.3.9 起移除已弃用的 `publisher` 字段。最低宿主版本仍为 1.4.326。

v0.3.10 修复干净 Git 安装首次配置与核验链路：同时支持标准 `Node` 启动模式与可选原生应用（`app`）身份模式，兼容官方 macOS 安装包 Node（`/usr/local/bin/node`，`root` 只读所有权及通用二进制体积）、软链接 Node 及 `node src/server.mjs` / `npm start` 启动方式；在面板内提供分因诊断（未配对、服务未启动、指纹不匹配、端口占用、目录/Node/参数不符、任务目录缺失等）、可复制的最短可执行配对命令与一键重试，并在 `pair.mjs` 新增 `--init-sample`（仅空库或未建库时写入示例「本人」任务，绝不覆盖旧配置或既有待办）与 `--status`（只读核验）。

v0.3.12 候选变更摘要：
- **标记完成回执自动收起与操作历史**：仅「标记完成」成功且收到写回确认的回执默认约 10 秒后自动收起（焦点在回执内时暂停收起，不抢占其他控件焦点）；任务完成立即生效；失败、部分失败（207 / `PARTIAL_UNDO_FAILED`）、自动回退与待对账（`unknown_receipt`）提示绝不自动隐藏。刷新或重开面板不会把已自动收起的回执弹回，右上角「操作历史」保留全部近期写回记录及可撤销/补写入口，支持键盘 `Tab` 焦点循环与 `Esc` 收起/返回焦点。
- **市场版首次启用本地初始化与示例引导**：首次启用默认仅从随插件校验过 SHA-256 指纹的发行制品（`local-board-backend/`）部署到 `~/.workboard-live/backend`、复用 `pair.mjs` 配对并启动回环服务（`shell: false`、不后台拉源码、不擅增权限）；老用户升级完整保留既有 `~/.workboard-live/pair.json`、目录、任务与既有提醒，兼容旧版 `v0.3.7–v0.3.11` 已配对后端；仅首次启用且任务目录为空时创建 1 条醒目的「本人」示例任务及对应 1 条 Mac 提醒（重复打开、并发双开、失败重试与升级均不重复）。未授权 Mac 提醒事项时仍可正常使用看板并在顶部提供系统授权入口（系统授权弹窗由安装者批准）。面板内直接展示实际任务位置（`~/...`）及「+ 新建任务」入口，可配合示例体验新建、编辑与完成。

首次安装推荐从 Orca 插件市场或 Git URL 安装 `https://github.com/ContenWorks/orca-personal-workboard-plugin#v0.3.12`。不要同时从 Git 和文件夹安装，也不要直接在 Orca 管理的插件目录内运行后端。

| 安装来源 | 预期身份与处理 |
|---|---|
| 新 Git 地址首次安装 | `contenworks.workboard-live`，核对来源后独立审批 |
| 新文件夹首次安装 | `local.workboard-live`。已有该身份时不要覆盖，先查清其来源 |
| 原文件夹原路径重装 | Orca 1.4.327 会优先查找同路径的既有发布者。仅当预览身份与旧版一致时再继续 |
| 旧 Git 地址或旧版显式发布者 | 可能为 `46542338.workboard-live`。改用新地址会改变来源，不能依赖 GitHub 重定向自动迁移 |

**先禁用，保留旧安装。** `orca plugin uninstall` 会删除宿主保存的数据和审批。若需要保留历史且不能确认恢复方式，可继续使用原版。

1. **核对并备份。** 运行 `orca plugin list`，记录完整插件身份、来源、版本及配对目录。先核实未决发送的实际会话和回执，暂停操作，禁用旧版，停止后端并退出 Orca。将当前用户的 Orca 数据目录中 `plugins-data/<旧插件身份>/`、原安装源、后端 `.run/`、`~/.workboard-live/pair.json`、任务库（含提醒映射）与自定义配置备份到私有位置。保留权限并核对副本可读、文件数量与摘要。不要上传备份。
2. **选择一种安装方式。** 从 v0.3.7 / v0.3.8 / v0.3.9 / v0.3.10 升级时后端 `src/server.mjs` 指纹与 `~/.workboard-live/pair.json` 格式均未改变，可继续使用原后端目录、原配对与现有 `app`/`node` 启动方式，保留操作历史、防重台账与既有任务库。若移动目录，停服后将备份的 `.run/` 恢复到空的新后端目录，核对配置后重跑 `node pair.mjs`（勿使用会覆盖数据的操作；`--init-sample` 也不会覆盖已有文件）。保留原目录。按上表确认身份，使用新 Git 地址单独安装或从原路径重装，按提示复核指纹与权限。若身份或覆盖对象不符，请取消。
3. **验证与恢复。** 只启用一个实例。先在隔离环境用示例库查看任务、测试更新和撤销、预览草稿后取消。切回原库后核对任务数、提醒关联、历史和防重记录。新身份不保证继承宿主存储或审批，不要跨身份复制数据或授权。回执不全时先查原会话，不要重发。
4. **回退。** 禁用新版，退出 Orca 并停服，另存切换后的变化。恢复原后端、配对和原安装来源，确认原身份后再启用。原数据完好时无需覆盖；若已丢失，在宿主关闭且原身份一致时从备份恢复对应数据目录，重新核对授权。不要用旧快照覆盖新增任务或投递记录。未实际验证跨身份自动迁移、设备恢复或真实 Bot 投递。

## 操作示例

以分页接口回归为例，先查看今日待办和等待条件，确认目标会话与草稿，再把测试进展写回任务页。以下图片由插件面板加载合成数据渲染，未实际发送消息。

| [任务总览](images/overview.png) | [发送前确认](images/dispatch.png) | [更新任务](images/update.png) |
|---|---|---|
| ![查看任务状态与下一步](images/overview.png) | ![核对本机助手与任务正文](images/dispatch.png) | ![记录进展和等待条件](images/update.png) |

v0.3.10 聚焦首次安装配置、Node/App 双身份核验与面板分因引导，主看板操作界面沿用 v0.3.8 图示。解压或克隆到持久目录后可直接使用发布根，无需自行构建。

## 环境与安全边界

- macOS，Node.js 20 以上（建议 22），npm，无需安装 npm 依赖。Orca CLI 须在 PATH 内。插件要求 Orca ≥ 1.4.326、Manifest v2、Plugin API 1 和 trusted-worker。目标机仍需独立验收。
- 安装前检查四项能力 `workspace:read`、`workspace:write`、`agent:read`、`storage:own`。受信 worker 还使用 Node、lsof 和 ps 核验本地进程。服务可读取本机 Orca 会话及已配对环境的信息，写入任务、同步提醒和发送草稿会产生真实影响。仅在可信机器运行，不映射端口。
- 插件固定连接 `127.0.0.1:4318`，绝不自动启动未确认程序。已有同名插件或服务时请在独立测试机安装，避免替换。工作目录和 Node 经内核真实路径核验：后端入口 `src/server.mjs` 须归当前用户所有、不可由组或其他用户写入、小于 160 MiB 且 SHA-256 严格匹配内置指纹；Node 二进制须以 `/bin/node` 结尾、归当前用户或 `root`（适配官方 `/usr/local/bin/node` 安装包）所有、不可由组或其他用户写入、小于 512 MiB 且 SHA-256 匹配配对记录；启动命令严格拒绝附加未授权参数（如 `-r`、`--import`、`-e`、`--inspect`）。
- 安装后单独配对。`pair.mjs` 将本机 Node 真实路径、摘要和后端目录原子写入 `~/.workboard-live/pair.json`（目录 `0700`、文件 `0600`、拒绝软链接），重跑会替换当前用户唯一配对且不改动既有任务库。移动后端或更换 Node 需重新配对，删除此文件可解除配对。未配对、停机、版本指纹不符或端口被非受信任进程占用时连接严格阻断，面板会按具体原因给出排查与重试引导（且不向面板暴露本机真实路径）。worker 固定校验 `server.mjs` 摘要，未覆盖其全部依赖。同一用户的进程可改配对文件，仅在可信本机使用。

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

### 市场版首次启用与手动回退

从 Orca 插件市场或 Git URL 安装并打开「个人工作看板」后：

1. **首次启用自动初始化（macOS + 本机 Node 20+）**：若尚未配对且随包发行制品通过固定 SHA-256 指纹校验，插件会自动将校验通过的后端白名单文件部署到 `~/.workboard-live/backend`（`0700`）、写入 `~/.workboard-live/pair.json`（`0600`）并启动本地回环服务；仅在首次启用且任务目录为空时创建 1 条醒目的「本人」示例任务及 1 条对应 Mac 提醒（未授权提醒时先放行看板并在顶部显示「授权 Mac 提醒事项」入口，授权后自动补同步一次且不重复）。若环境不满足自动启动条件（如缺少 Node 20+、非 macOS 或端口冲突），面板会给出明确原因与「一键初始化并连接」/手动回退命令。
2. **手动克隆/启动回退（可选）**——在终端确认并执行（`--init-sample` 仅在 `~/work/WorkboardVault/tasks` 不存在或为空时写入 1 条示例「本人」任务，绝不覆盖已有任务页或旧配置）：

```sh
git clone --depth 1 --branch v0.3.12 https://github.com/ContenWorks/orca-personal-workboard-plugin.git ~/work/workboard-backend
cd ~/work/workboard-backend/local-board-backend && node pair.mjs --init-sample && node src/server.mjs
```

3. **已有本地后端目录或已有任务库**——老用户升级完整保留原有 `pair.json`、目录、任务与提醒；如需手动启动自定义任务库，前置 `BOARD_VAULT_DIR=/你的目录`：

```sh
cd local-board-backend && node pair.mjs && node src/server.mjs
```

4. 面板顶部会展示实际任务目录（如 `~/work/WorkboardVault/tasks`）、「打开目录 ↗」、「+ 新建任务」与「操作历史」入口，可直接体验新建、编辑与标记完成。

> 可随时在另一个终端运行 `node pair.mjs --status` 只读检查配对、指纹与任务目录状态，或用 `curl -fsS http://127.0.0.1:4318/api/health` 检查服务健康。按 `Ctrl+C` 停止服务；停机后面板会明确区分「服务未启动」与「指纹/身份不符」，再次运行 `node src/server.mjs` 后点「重新检测并连接」即可恢复，无需重新配对。

### 详细配置与进阶项

1. **任务库格式与自定义路径**：默认库为 `~/work/WorkboardVault`，首次运行 `node pair.mjs --init-sample` 会在空白库自动建立 `tasks/demo-a.md`（若已有 `.md` 任务页则保持原样不覆盖）：

```markdown
# 示例甲
## 待办
- [ ] 验证本地看板
  - 当前处理人：本人
  - 在等什么：示例输入
  - 达到条件后的下一步：检查显示
```

   项目和可写文件由后端 `src/config.mjs` 的两张映射表限定，定制时同步调整。本人使用「本人」标记，示例项目名可替换。可选镜像与知识状态目录用 `BOARD_PIPELINE_MIRROR_DIR` 和 `PROJECT_MEMORY_STATE_DIR` 指定。可预览助手草稿后取消，避免真实发送。

2. **持久目录与受控写回**：始终从完整发布根的独立、持久副本启动服务（不要在 Orca 插件安装目录直接运行）。工作区目录由 Orca 管理，在 Orca 中添加本机项目及其工作树，仓库显示名和任务项目名一致有助于推荐。后端从 CLI 读取工作树路径，推荐排除已归档、Bots 和文件夹工作区。任务库路径与工作树可以不同，插件按工作区 ID 定位，关联会话有时只能打开工作区。示例默认上海时区，草稿来源固定显示 WorkboardVault，改库名时注意核对。

   受控全字段写回默认关闭，确认写入范围后可在启动前设置 `BOARD_CONTROLLED_UPDATE=1`（例如 `BOARD_CONTROLLED_UPDATE=1 node src/server.mjs`）。该开关不禁止所有写操作。

```sh
cd local-board-backend
export BOARD_VAULT_DIR="$HOME/work/WorkboardVault"
node pair.mjs
BOARD_CONTROLLED_UPDATE=1 node src/server.mjs
```

3. 如果已从 Git URL 安装，请跳过本步。选择本地安装时，在完整发布根执行 `orca plugin install "$PWD"`，核对来源、权限和本次指纹后按 CLI 提示批准。安装插件不会自动运行后端。打开「个人工作看板」，按面板提示核对示例卡和服务状态。
4. 在 Orca 本地创建或选择有权读取示例库的 Bot，配置自己的模型并创建一个开放的 Home Chat。投递要求本机名称为 `mac 助手` 的可用 Bot 及唯一 Home Chat。发送前核对目标和草稿，超时先查回执。可选的 `mini 助手` 用于读取配对环境。已回复的会话再次核验时偶尔仅显示「已送达」，请核对会话原文。复制标题和失焦提交可能需要前台焦点。
5. 提醒集成依赖 macOS EventKit 和提醒事项完整访问授权。普通 Node 模式可调用 osascript/JXA，未授权时提醒读取或联动写入可能失败。可选原生应用需要 macOS 14 以上和 Swift 工具链。在后端目录运行 `bash scripts/build-app.sh` 会编译、临时签名并注册本地应用。准备独立的 `Workboard Tasks` 清单。如需应用身份，先停 Node，在同一目录、同一环境先执行 `NODE_BIN="$(node -p 'require("node:fs").realpathSync(process.execPath)')"`，再运行 `BOARD_NODE_BIN="$NODE_BIN" BOARD_WORK_DIR="$PWD" "app/个人工作看板.app/Contents/MacOS/个人工作看板" --run-server`。授权前核对应用身份和清单，仅用合成提醒验证双端回读与撤销。自动启动时需另行核对环境变量和目录，仓库未附个人启动配置。

运行台账位于后端 .run/，插件另有宿主存储。请勿提交数据、凭据、日志、审批指纹、应用包或本机配置。Orca、Node 和 Apple 框架由目标机提供，仓库不分发这些组件。

## 一起把个人工作看板做得更好

如果你在使用过程中遇到问题，或者有更好的想法，欢迎联系我。每一条建议都有机会成为下一个版本的功能。

- 邮箱：[hello.contenworks@gmail.com](mailto:hello.contenworks@gmail.com)
- GitHub Issues：[ContenWorks/orca-personal-workboard-plugin/issues](https://github.com/ContenWorks/orca-personal-workboard-plugin/issues)
