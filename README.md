# dsh-skills-sync

DeepSeek Harness 技能同步插件：把自建技能归档到一个 git 仓库，并在多台电脑之间同步。

提供三件东西：

- **设置页面**：在 DSH 设置里配置仓库、token、私有/公开、存档目录与网络代理。
- **悬浮按钮**：右下角常驻，一键同步（拉取 → 提交 → 推送）/ 只拉取 / 只推送。
- **技能存档纪律**：向 Agent 注入固定指令，要求自建技能写入指定目录，不要散落在各工作区。
- **全局纪律跨机同步（v1.6+）**：当技能仓库中存在 `.global-rules/AGENTS.md` 时，推送前自动收割本机 `~/.dsh/AGENTS.md` 的改动，拉取后自动投送到本机 `~/.dsh/AGENTS.md`、`~/.agents/AGENTS.md` 及已安装的 `~/.claude/CLAUDE.md`、`~/.codex/AGENTS.md`。

---

## 安装

### 方式一：从本地目录安装（开发与自用）

```text
plugin_manager  action: install_bundle  target: <本仓库的绝对路径>
```

或使用 GUI：**Plugins > Add plugin** 选择本目录。

### 方式二：在其他电脑上安装

```powershell
# 1. 克隆仓库到你喜欢的位置
git clone https://github.com/crsm5192/dsh-skills-sync.git C:\dsh-plugins\dsh-skills-sync

# 2. 安装
#    在 DSH 中使用 plugin_manager，target 指向克隆到的目录
```

安装后**刷新 DSH 页面**，右下角出现悬浮按钮，设置里出现「技能同步」页面。

---

## 配置

打开 **设置 > 技能同步**。

| 字段 | 说明 |
|---|---|
| 技能存档目录 | 自建技能的统一存储位置。留空则使用 DSH 用户级技能目录（`~/.agents/skills`）。 |
| 仓库地址 | 形如 `https://github.com/<owner>/<repo>.git`。 |
| 分支 | 默认 `main`。 |
| 用户名 | GitHub / Gitee 用户名，用于 token 认证。 |
| 访问令牌 | `ghp_...` 或 Gitee 私人令牌。保存在 DSH 凭据库，不写入配置文件。 |
| 仓库设为私有 | 创建仓库时使用私有可见性。 |
| 允许自动创建 | 仓库不存在时允许「创建仓库」按钮调用 API 创建。 |
| 注入技能存档纪律 | 向 Agent 注入存档纪律说明。 |
| 代理模式 | `自动` / `自定义` / `跟随系统` / `不使用代理`，见下节。 |
| 代理地址 | 仅在「自定义」模式下生效，如 `http://127.0.0.1:7890`。 |

页面上的按钮：

- **保存**：写入配置；token 单独存进凭据库。
- **测试连接**：验证仓库地址与 token 是否可用，并报告仓库是否存在。
- **创建仓库**：在 GitHub / Gitee 上创建该仓库。
- **初始化本地仓库**：对存档目录执行 `git init`、设置 remote、首次提交并推送。
- **测试代理**：实测当前代理模式能否真的连到 `api.github.com:443`，并给出延迟。

## 网络代理（v1.4+）

GitHub 在部分网络下必须走代理。插件提供四种模式：

| 模式 | 行为 |
|---|---|
| `自动`（默认） | 先读环境变量 `HTTPS_PROXY` / `ALL_PROXY`，没有就探测本机常见端口（7890、7897、10809、10808、7891、1080、8889）。 |
| `自定义` | 只用你填的地址。支持 `http://127.0.0.1:7890`、`127.0.0.1:7890`、裸端口 `7890`、带用户名密码、`socks5://`（仅 git 可用）。 |
| `跟随系统` | 不干预，交给 git 自己的 `http.proxy` 配置。 |
| `不使用代理` | 用空值覆盖环境变量与 `.gitconfig`，强制直连。 |

生效范围：
- **git 操作**：每次调用都带 `-c http.proxy=<地址> -c https.proxy=<地址>`，优先级高于环境变量和 `.gitconfig`，且不会改写你的仓库配置。
- **仓库 API**：`测试连接`、`创建仓库` 走插件内置的 `proxy.js`（纯 `node:http/https/tls` 实现，零依赖），因此不依赖 Node 的全局 `fetch` 是否支持代理。

> `NODE_USE_ENV_PROXY=1` 在 Node 24 上不会让 `fetch` 走代理（实测），只有启动参数 `--use-env-proxy` 才行；插件不依赖两者，所以任何机器上都能用。

代理设置**保存后立即生效**，不需要重启 DSH。

### 新机器自动引导（v1.1+）

新机器上**不需要手动创建目录或初始化 git**。只要配置里填了「仓库地址」，第一次点「拉取」或自动同步时插件会自动完成：

1. 创建存档目录（如 `C:\Users\<你>\.agents\skills`，不存在就建）
2. `git init`
3. `git remote add origin <仓库地址>`
4. `git fetch origin`
5. `git checkout -B <分支> origin/<分支>`（远端还没有提交时跳过，等首次推送）
6. 若仓库含 `.global-rules/AGENTS.md`，自动投送至本机 `~/.dsh/AGENTS.md`（覆盖不同旧文件前自动备份至 `~/.agents/.skill-repo-backup/`）并挂载 Git Hooks（v1.6+）

所以全新机器上填好「仓库地址」+「访问令牌」→ 点「拉取」即可，不会再出现
`fatal: not a git repository (or any of the parent directories): .git`。

> 私有仓库必须先填访问令牌，否则第 4 步会因无法认证而失败（报错显示 `could not read Username`）。

### 令牌权限

GitHub 细粒度令牌需要：

- `Repository access`：选择目标仓库
- `Contents`：Read and write
- `Administration`：Read and write（仅创建仓库时需要）

---

## 使用

### 日常同步

右下角浮动按钮点击展开，三个动作：

- **一键同步**：`fetch` → 暂存本地改动 → `rebase` 到远端 → 回填暂存 → 提交 → 推送。
  没有弹窗、没有确认，点一次走完全程。
- **只拉取**：`git fetch --all --prune` 后 `git pull --rebase --autostash`
- **只推送**：`git add -A`，有改动则自动提交，再推送

> 一键同步在**任何一步发现冲突都会立刻停下**，不会提交、不会推送。详见下方「冲突处理」。

状态圆点含义：

| 颜色 | 含义 |
|---|---|
| 🟢 绿 | 干净且与上游同步 |
| 🟡 黄 | 有未提交改动 |
| 🔵 蓝 | 正在同步，或本地有未推送提交 |
| 🟣 紫 | 上游有未拉取提交 |
| 🔴 红 | 停在冲突上，等你处理 |

### 冲突处理

一键同步**不会**自动合并冲突，也不会把半成品推上远端。

停下来时红色面板会列出冲突文件，两个出口：

- **继续**：你在编辑器里把 `<<<<<<<` / `=======` / `>>>>>>>` 清掉并存盘，再点「继续」，
  插件 `git add -A` 后 `git rebase --continue`。
  **仍有冲突标记时会拒绝继续**，不会把标记提交上去。
- **放弃本地改动**：执行 `rebase --abort`（如需要）+ `stash drop` + `git reset --hard` + `git clean -fd`，
  工作区回到远端版本。**这会丢弃未提交的本地改动**。

为什么必须这么做：`git pull --rebase --autostash` 在回填 autostash 冲突时**退出码是 0**，
但工作区已被写入冲突标记、并残留 `stash@{0}: autostash`。
紧接着的 `add -A && commit && push` 就会把 `<<<<<<<` 推上远端。
本插件因此不使用 `--autostash`，改成显式 `stash push` / `stash pop`，
并在提交前做三重检查（未完成 rebase、未合并索引、文件内冲突标记），任一命中就中止。

### 插件自身更新

设置页最下方有「插件更新」区块：

- 显示当前已安装版本、所在分支、落后远端多少个提交
- 点「检查并更新插件」→ 插件对自己的安装目录执行 `git fetch` + `git merge --ff-only`
- **有未提交改动时会拒绝更新**，避免覆盖本地修改
- 安装目录不是 git 检出（例如从 npm 装的包）时不提供更新按钮，只显示版本

> ⚠️ 更新完成后必须**重启 DSH**（或禁用再启用插件）**并刷新页面**，否则仍在运行旧代码。

### 技能存档纪律

启用后，每个新会话的系统提示都会带上这段规则，指向你配置的存档目录：

```text
## 技能存档纪律

自建技能（SKILL.md 及其 references/、scripts/、assets/）一律创建并保存在 <存档目录> 下，不要散落在各工作区。

规则：
- 新建技能时直接写入 <存档目录>\<kebab-case-name>\SKILL.md，frontmatter 必须含 name 与 description。
- 修改已有技能时编辑同一目录下的文件，不要复制到工作区另建副本。
- 若发现工作区内存在技能的游离副本（例如 <workspace>/skills/），提示用户迁入上述目录，不要就地继续修改。
- 需要跨机同步时由用户通过「技能同步」界面执行拉取或推送，不要自行改写 git 远程地址。
```

---

## HTTP 端点

插件在 Host 上注册以下路由，前缀由 `routePrefix` 配置（默认 `/api/skills-sync`）。

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/state` | 分支、未提交数、ahead/behind、最近提交、远程地址 |
| POST | `/sync` | 一键同步：拉取 → 提交 → 推送（冲突时停下，不推送） |
| POST | `/resolve` | 冲突后处理：`{action:"continue"}` 或 `{action:"abort"}` |
| POST | `/pull` | 拉取远程更新 |
| POST | `/push` | 提交并推送本地改动（含冲突标记检查） |
| GET | `/config` | 读取当前配置（不含 token 明文） |
| POST | `/config` | 保存配置；token 写入凭据库 |
| POST | `/test` | 测试仓库地址与 token |
| POST | `/create-repo` | 在托管平台创建仓库 |
| POST | `/init` | 初始化本地仓库并首次推送 |
| GET | `/proxy` | 读取当前代理模式、生效地址与来源 |
| POST | `/proxy` | 保存代理模式与地址（立即生效） |
| POST | `/proxy/test` | 实测代理连通性并返回延迟 |
| GET | `/update/status` | 检查插件自身是否有新版本（是否为 git 检出、落后几个提交） |
| POST | `/update` | 对插件自身执行 `fetch` + `merge --ff-only`（有未提交改动时拒绝） |

---

## 安全说明

- token 只写入 DSH 凭据库（记录键 `skills-sync/git-token`），不进入配置文件、不进入会话日志、不回显给界面。
- 推送时按需构造带凭据的远程 URL，仅在子进程环境内使用，不落盘。
- 所有 git 子进程以 `GIT_TERMINAL_PROMPT=0` 运行，避免卡在交互式口令输入。
- 本插件不读取、不解密、不打印任何口令文件内容。

---

## 已知限制

- 两台电脑同时改同一文件时，`pull --rebase` 会产生冲突，需要手动处理（`git rebase --continue` 或 `git rebase --abort`）。
- 自动创建仓库目前支持 GitHub 与 Gitee；其他托管平台需要手动建库。
- 修改配置后插件会重启，页面需要刷新才能看到新值；**代理设置例外**，保存后立即生效。
- **socks5 代理**只能用于 git（通过 `http.proxy=socks5://…`），插件内置的 API 请求（测试连接、创建仓库）需要 http/https 代理。
- 「初始化本地仓库」对已存在 `origin` 的目录会改写 remote URL。
- 引导流程对**已有内容但非 git 仓库**的目录会执行 `git init`；如果该目录里已有同名技能文件，`checkout -B` 可能因"untracked files would be overwritten"中止，此时先手工移走或提交这些文件再重试。
- **自更新**仅适用于通过克隆源码安装的插件（symlink 或 copy），不适用于从 npm 安装的包。更新后必须重启 DSH 或禁用再启用插件，新代码才会生效。
- **凭据注入历史问题**：v1.0–v1.2 版本在同步时会重复向远程 URL 添加 token，导致 URL 中出现多个 `@`（如 `user:tok@user:tok@host`），git 误判为端口号而失败。**v1.3+ 会自动检测并修复已损坏的 URL**，无需手动干预。

---

## 目录结构

```text
dsh-skills-sync/
├── package.json        插件清单（dsh.bundle.patch + dsh.client）
├── cordis.patch.yml    Loader 行（config 留空，由设置页面写入）
├── index.js            Host：git 操作、配置、凭据、系统提示
├── proxy.js            零依赖代理：CONNECT 隧道、proxyFetch、探测与测试
├── client.js           浏览器：悬浮按钮 + 设置页面
├── icon.svg            插件图标
├── locale/
│   ├── en.json
│   └── zh.json
└── docs/
    └── DETAIL.md       插件详情页
```

---

## 许可

本仓库未附许可文件。如需他人复用，请自行添加合适的许可证。
