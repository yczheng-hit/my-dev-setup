# Repository maintenance

For setup or updates, read `docs/maintenance.md`, then run `./bootstrap.sh` through the agent's shell tool. It validates temporarily and updates installed files directly, even while Pi is running. Keep the current session running; the user uses the new runtime on their next normal start. There is no candidate queue, startup hook or maintenance/version lock. Run maintenance sequentially.

At the start of a maintenance session, run `node scripts/maintain.mjs check` once. Inspection-only requests stay read-only.

`pi/settings.json` is the package list; `maintenance.json` classifies sources. Update ordinary remote packages to current releases. Repository-owned, adapter and patched packages use this checkout and pinned owner-tool commits; preserve local edits and do not merge or replace them from third-party upstream. Preserve Pi's original installer and Node prefix.

Preserve local `defaultProvider`, `defaultModel`, `defaultThinkingLevel` and `externalEditor`. Existing machine permission files stay local and untouched; local agents handle any policy/schema changes explicitly. Never copy machine-specific rules into this repository.

When `./bootstrap.sh` is blocked by a `PATCH_MISMATCH` or candidate test failure, do not bypass validation or hand-edit `~/.pi/agent/npm/node_modules/`. Fix the corresponding patch script or compatibility code (or place a machine-local override in `~/.pi/agent/state/my-dev-setup/local-patches/<name>.mjs` when not pushing to this repo), verify with `./bootstrap.sh`, and report it. On future updates, `scripts/run-npm-patches.mjs` tests official patches first and auto-retires obsolete local overrides; for local uncommitted repo fixes, fetch and drop redundant ones once upstream covers them, or rebase and re-verify.

Report installed versions, validation results and whether a new Pi start is needed. Do not claim the current process was hot-upgraded. Direct updates can affect lazy-loaded plugins/shared data in old sessions; do not reload automatically. Keep basic backups and custom-file ownership protection. Never commit credentials, sessions, machine-specific paths or downloaded dependencies. Commit/push only when requested. Search with ripgrep.

<!-- project-env:begin -->

## 项目目标

维护个人 Herdr + Pi 环境配置的总仓库，包含配置、主题、本地魔改及开源插件与自动维护入口。

## 环境使用说明

### 项目配置与知识来源

- 项目配置入口：`.agents-env.yaml`（包含项目标识及知识/记忆配置）。
- 已登记知识来源：
  - `README.md` — 项目总览、主要功能与部署前注意事项
  - `docs/maintenance.md` — 自动维护流程、安装渠道和异常处理
  - `docs/deployment-safety.md` — 部署安全相关说明
  - `docs/pi-ux-roadmap.md` — Pi UX 路线图

### 项目规则（触发条件 + 文件路径）

- 当 修改 tools/pi-btw-split 子会话创建、Provider 绑定或排查与第三方原生 Provider（如 @buyong/pi-devin）的并发/状态冲突 时，阅读 `.pi/rules/pi-btw-native-provider-isolation.md`

<!-- project-env:end -->
