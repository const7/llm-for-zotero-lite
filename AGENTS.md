# 本项目开发约定

## 依赖目录

项目位于 OneDrive，`node_modules` 必须软链接到 `~/.cache/project-deps/llm-for-zotero-lite/node_modules`，不能在项目内创建实体依赖目录。构建、测试前确认链接有效；安装或更新依赖在外部缓存目录执行，以项目的 `package.json` 和 `package-lock.json` 为准，更新后同步回项目。

## Lite 与上游的边界

以 `LITE_UPSTREAM` 记录的源码为基准。通过 `scripts/sync-upstream.mjs` 先检查增量，操作步骤见 [LITE.md](LITE.md)。除下表的行为和必要的兼容处理，沿用上游功能、模型配置、发送流程及界面。不要把个人设置、凭据或本地历史打进发行包。

| 需要维持的行为 | 目的与更新时的检查 |
| --- | --- |
| Lite 独立身份 | 保留 Lite 的版本号、README、扩展 ID、偏好前缀、更新地址和包名。发布时核对 `package.json`、锁文件根包、XPI manifest、Git 标签及更新清单的一致性。同步上游时只更新源码基线，不跟随上游改动 Lite 版本号。 |
| 插件 SQL 走私库 | 通过 `getPluginDb` 打开 Lite 的 `full.sqlite`，保留旧历史、全文索引隔离和升级检查。启动失败应停止，禁止回退到 `Zotero.DB`。文献读操作可查主库，用户明确执行的笔记、标签等文献操作仍走 Zotero。 |
| 附件可移动且可追溯 | Zotero 原件保存稳定的文库身份与**附件条目** Key。发送和重试时重新定位，有哈希就校验，原件缺失或变化须提示。插件自有截图、上传和生成文件按内容去重，路径相对 Lite 根目录。测试搬迁、历史重开、跨库同 Key、重试和共享文件清理。 |
| 三个默认快捷提示词 | `liteShortcutDefaults.ts` 提供「总结」「简单总结」「方法」。验证新配置可见，用户编辑仍优先。不要恢复旧模型选择或改动上游聊天模式。 |
| Codex 对话历史隔离 | `codexEphemeralThreads` 为设备偏好，默认开启。共用本机 Codex 登录、技能和 MCP 配置。只向确认临时存储的线程发送内容，由 Lite 保存消息，重启后沿用上游的历史注入逻辑。不要续接或复制旧的持久线程。验证重启续聊、重试、分支、开关切换与普通及归档列表。关闭时保留上游的持久会话行为。 |
| 插件同步全程不写主库 | 默认关闭，主动启用后复用 Zotero 的 WebDAV 配置和凭据管理。只访问配置基目录下的 `llm-for-zotero-lite/user-<ID>/`。凭据不落盘、不记录，不触发原生同步。失败应提示并停止，禁止退回文库附件。旧原生同步条目保持原样。 |
| 复用上游同步语义 | 保留分区、版本、逻辑包、合并、冲突与备份。传输集中在 `src/services/sync/webdav.ts`。附件只同步已验证的插件文件，MinerU 只同步解析产物。禁止直接传 `full.sqlite`、Zotero 原件或借用 `storage`。测试发布、拉取、断点重试、修复、清理、旧设置与禁用状态。 |

更新时逐项比较可观察行为、旧数据兼容性和验证结果。上游已等效满足目标时采用上游并删掉重复实现与过时测试，保留行为回归覆盖。部分满足时只保留缺口。未满足时继续维护相应差异，尽量把适配集中在 I/O 边界。不要仅凭同名功能或版本号删除保护。

## 验证

- 按 [LITE.md](LITE.md) 的检查顺序运行相关测试。依赖目录还包括 `packages/claude-bridge/node_modules`，应链接到同一外部缓存中的对应子目录。
- 上游新增 SQL、原生对象操作或偏好时，核对 `scripts/check-private-database.ts`、`scripts/check-pref-classification.ts` 和调用方。禁止为通过检查而豁免插件写入。同步测试须同时监控 SQL、原生 API 和同步调度。
- 用 `npm run test:sync` 在合成账户上验证多端往返，另用一次性 Zotero 配置和本机模拟 WebDAV 验证宿主集成。禁止把真实文库、WebDAV 凭据或个人聊天用于同步测试。正式 XPI 最后重新构建。
