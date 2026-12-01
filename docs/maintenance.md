# 配置与更新

让 Pi agent 按仓库说明更新即可。agent 运行 `./bootstrap.sh`：

1. 检查原安装渠道，查询 Pi 和普通远程插件的最新稳定版。
2. 在临时目录验证宿主补丁、扩展加载和合成回归。
3. 备份后直接更新磁盘安装及配置，清理临时目录。

**不保存候选、不排队、不安装启动钩子，也不使用维护锁或仓库版本锁文件。** 每次更新重新查询版本；同一次操作使用刚验证的精确版本，实际版本写入本机 settings 和备份收据。不要同时运行多次维护。

当前 Pi 不会被 kill、重启或自动 `/reload`；新版核心在下次正常启动时使用。直接更新不是运行中进程的隔离：旧会话可能延迟加载新版插件或访问新版共享数据，尤其是 hashline 的 undo/snapshot 存储。此方案接受这些风险来保持流程简单；更新后避免 `/reload`，不承诺当前会话完全不受磁盘变更影响。

## 入口

```sh
./bootstrap.sh                         # 临时验证后直接安装、配置
./bootstrap.sh --check                 # 只读检查，不下载或修改
./bootstrap.sh --prepare               # 仅临时验证，不安装配置
node scripts/maintain.mjs status        # 最近一次本机维护收据
```

`--dry-run` 等于 `--check`。验证可初始化缺失的自有工具 checkout、安装缺失运行依赖；npm 禁 lifecycle scripts，只对声明可修复的原生 addon 定点编译。依赖修复会影响 checkout，agent 应明确报告。

需要 macOS/Linux、git、Node >=22.19/npm、Herdr；monitor 还需 Python >=3.11。沿用原 npm/fnm/nvm、pnpm、Bun、官方 installer 或 Homebrew 渠道，不自动换 Node、sudo 或另装第二份 Pi。Nix/custom/归属不明、Homebrew 缺 SDK 或目标版本时停止并报告。

## 来源策略

`pi/settings.json` 是唯一加载清单，`maintenance.json` 记录分类与自有工具 commit：

- **远程 npm/git**：查询最新稳定版／配置 ref，验证后更新；Git 有本地修改则保留并报告，不 reset/clean。
- **本地补丁、自有扩展和适配器**：使用本 checkout，不查询、merge 或替换原第三方上游。
- **BTW、monitor**：缺失时按自有仓库固定 commit 初始化；工作区干净且当前 `HEAD` 为固定 commit 祖先时自动 fast-forward 到新 pin；有本地修改或分叉时停止自动处理，保留现场。

不调用宽泛的 `pi update --extensions`，避免触及本地维护包或重置 Git 工作区。npm 自己的 `package-lock.json` 属包管理器产物，不是额外的仓库维护锁。

更新保留本机 `defaultProvider`、`defaultModel`、`defaultThinkingLevel`、`externalEditor`；缺失时才采用仓库默认，不引入强制模型思考级别覆盖。权限配置只在缺失时初始化，已有文件保持原样；特殊规则和 schema 调整交给各机器上的 AI 按需处理，不复制进仓库。

## 验证与备份

验证覆盖 npm 版本/完整性、Git SHA、宿主 SDK/bundled patch、完整 factory/shutdown 和合成 SDK/UI 回归；不调用真实模型，不证明 provider、OAuth 或完整 UI 可用，也不承诺完整间接依赖复现。

安装前的 Pi、npm 和 hashline 备份及维护收据保存在 `<agent-dir>/state/my-dev-setup/backup-*/`；配置备份位于 `~/.my-dev-setup-backups/`。失败直接报告部分变更和备份，不自动重试或在未来启动时接续。保留自定义文件与哈希冲突检查，不承诺全机器原子回滚。恢复方法见 [部署安全](deployment-safety.md)。

从旧版延迟更新机制迁移时，更新入口会恢复原启动器，并将旧候选与旧锁标记归档；不再自动激活。

## AI 部署自愈与下次更新收敛

所有第三方 npm 包的后置补丁统一由 `scripts/run-npm-patches.mjs` 驱动，并在 `./bootstrap.sh` 的临时目录验证阶段前置执行（Fail-Closed）：

1. **发现与自愈（禁止手改 `node_modules`）**
   - 当上游新版本改变打包结构或 Pi 宿主 API 变动导致 `./bootstrap.sh` 被 `PATCH_MISMATCH` 或回归测试拦截时，**不要绕过验证强装，也不要直接手改 `~/.pi/agent/npm/node_modules/`**（下次更新会被清空）。
   - 根据 stderr 输出的 `PATCH_MISMATCH`、`EXCERPT`、`INVARIANT` 定位改动：
     - **可推送环境**：直接修复仓库内对应脚本（如 `scripts/devin-enterprise-rest.mjs`）或本地包兼容代码并补单测，重跑 `./bootstrap.sh` 通过后按需提交推送。
     - **只读／暂不推送环境**：将适配好的同名补丁写入本机非托管目录 `~/.pi/agent/state/my-dev-setup/local-patches/<name>.mjs`（不脏仓库工作区，避免下次 `git pull` 冲突），再重跑 `./bootstrap.sh`。
2. **下次更新自动收敛（避免历史残留与冲突）**
   - 每次执行 `./bootstrap.sh` 时，`scripts/run-npm-patches.mjs` **始终优先试用仓库官方补丁**：
     - 若官方补丁已通过，应用阶段（`setup.sh` 的 `--retire-obsolete`）会自动将过期的 `local-patches/<name>.mjs` 归档到 `local-patches/retired/` 并报告；
     - 若官方补丁仍失败但本地覆盖存在，则回退使用本地覆盖并在输出中标明 `local-patch`。
   - 若上一次自愈修改了仓库内已跟踪文件（如适配新版 Pi SDK）：下次更新拉取前先 `git fetch origin`；若远端 `origin/main` 已包含等价修复且验证通过，清理冗余本地修改后 fast-forward；否则在 `origin/main` 上 rebase 本地修复并重跑 `./bootstrap.sh`。
