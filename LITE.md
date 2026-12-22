# LLM for Zotero Lite

请从 [Lite 发行页](https://github.com/const7/llm-for-zotero-lite/releases/latest) 下载 `llm-for-zotero-lite.xpi`。Lite 使用独立的版本号、扩展 ID、设置前缀和更新地址。当前上游提交见 [LITE_UPSTREAM](LITE_UPSTREAM)。

## 先确认旧版数据位置

- **Lite 1.0 和 1.1 系列**将聊天写入 `zotero.sqlite`。升级前请完全退出 Zotero，备份整个 Zotero 数据目录并另存重要对话。2.0 不读取或清理这些旧表。下方脚本不能转换 Zotero 主库，请勿把主库传给它。
- **已经有 `full.sqlite`** 的 Lite 测试版无需转换。完全退出 Zotero 后备份整个 Lite 目录，再从插件管理器手动安装正式版。此前沿用上游版本号的 3.9.24 测试版也适用，安装后会显示 2.0.0。
- **只有 `history.sqlite`** 的 Lite 1.2 测试版请按下一节操作。

## 从 Lite 1.2 升级

若只找到 `history.sqlite`，新版会提示转换并停止启动，以免打开一份空历史。

1. 记下 Zotero 设置中实际使用的数据目录，在插件管理器停用 Lite 1.2，再完全退出 Zotero。为整个 Lite 目录保留一份离线备份。只复制 SQLite 文件会漏掉图片。不要移动或替换 `zotero.sqlite`。
2. 在本项目根目录运行以下命令。示例适用于 macOS 默认数据目录和 Python 3.10 及以上版本。备份目录已存在时命令会停止。

```sh
(
  set -eu
  data="$HOME/Zotero"
  lite="$data/llm-for-zotero-lite"
  backup="$data/llm-for-zotero-lite-1.2-backup"
  test -f "$lite/history.sqlite"
  test ! -e "$lite/full.sqlite"
  test ! -e "$backup"
  test ! -L "$backup"
  test -f scripts/import-lite-history.py
  python3 -c 'import sys; sys.exit(sys.version_info < (3, 10))'
  mv "$lite" "$backup"
  python3 scripts/import-lite-history.py "$backup" "$lite"
)
```

3. 核对工具输出的消息数和文件数。成功后再启动 Zotero，使用插件管理器从文件安装 Lite XPI，并启用新版。首次启动会补建上游的新表和索引。确认历史、截图和论文会话能打开后仍请保留离线备份。

脚本只读旧目录，在新目录中生成 `full.sqlite` 和附件副本。它检查数据库、附件哈希和引用，拒绝覆盖已有输出。旧截图保持文件形式。内嵌图片和大段附件文本会写入附件目录，预览图与原件内容不同时两份都会保留。请为副本预留磁盘空间。

若转换失败，先查报错，并在 Zotero 退出时把备份目录移回原名后再使用旧版。若新版已经产生新消息，回退前也要单独保留新版目录。两份历史不会自动合并。

也可以提前试转到其他新目录。附件路径相对 Lite 根目录保存，试转无需指定最终安装位置。旧参数 `--target-dir` 仅为命令兼容保留。试转副本不会跟随旧版后续的聊天变化。已经使用本次早期构建的 `full.sqlite` 时，启动会自动更新可识别的旧路径。

## 存储范围

- `<Zotero 数据目录>/llm-for-zotero-lite/full.sqlite` 存储插件的持久化 SQL 表，包括聊天、附件引用、Agent 运行记录、用量、会话恢复和同步元数据。
- **Zotero 文库附件**按个人账户、本地用户或群组的稳定身份和附件条目 Key 引用。原生 PDF 上传直接读取 Zotero 托管或链接的文件。发送、重试时重新定位；保存过 SHA-256 的原件会核验内容。文件缺失时请先在 Zotero 中恢复或下载原件，内容已更换时请重新选择文件。Lite 不会为文库原件另存副本、上传同步副本或删除原件。给模型发文献仍会按所选模型的输入方式传送内容。
- **Lite 附件**包括手动上传的本地文件、截图和托管的生成图。消息和索引中的路径相对 Lite 根目录，例如 `attachments/blobs/<SHA-256>/<文件名>`。内容相同的文件共用一份。清理会保留其他聊天仍引用的文件。远程图片链接和上游仅按路径使用的外部大文件仍留在原位置。
- 手动从文件系统选取的 PDF 即使和论文内容相同，也按手动文件处理。旧记录若仅有副本而没有可靠的文库身份和 Key，迁移会保留副本。移动数据时先退出 Zotero，复制完整 Lite 目录，并单独确保 Zotero 附件和链接文件在新位置可用。
- 附件提取的文本达到 64 KiB（UTF-8）时另存文件。Agent 事件和工具结果中以 Base64 数据 URL 表示的图片或 PDF，字符串达到 8192 个字符时也另存文件。短文本和聊天正文仍在私库中。
- 同目录的 `llm-for-zotero-index.sqlite` 是可重建的全文索引。请在 Zotero 完全退出后备份整个 `llm-for-zotero-lite` 目录。不要把目录、数据库或 SQLite 日志链接到其他路径。
- 偏好设置仍由 Zotero 的配置文件管理。技能、模型运行环境、输出文件及部分缓存沿用上游的文件布局。快捷提示词的三个默认值集中在 [liteShortcutDefaults.ts](src/modules/contextPanel/liteShortcutDefaults.ts)，用户修改优先。
- 阅读文献需要查询原生条目。保存笔记、修改标签等明确的文献操作仍由 Zotero 执行。插件同步独立使用 WebDAV，默认关闭。同步、重试、修复和清理均不修改 Zotero 集合、条目、附件或同步状态。
- 本版不会扫描、清理或导入原版写入 `zotero.sqlite` 的历史。转换工具只支持 Lite 1.2 数据。

## Codex 对话记录

Lite 设置的「Agent → Codex → 高级 → 仅在 Zotero 中保存 Codex 对话」默认开启。每台设备可单独设置。Lite 沿用所选 Codex CLI 和主目录，继续使用其中的登录状态、技能和 MCP 配置。开关不改变模型请求、工具权限或 Lite 的 WebDAV 同步设置。

- 开启后，新消息在 Codex 临时线程中处理，聊天保存在 Lite 私库中，不加入本机 Codex 的会话列表。Codex 未确认临时模式时，Lite 会停止发送并提示更新。
- 重启 Zotero 或 Codex 后，打开原来的 Lite 聊天即可继续。下一次发送时，Lite 使用上游的历史加载逻辑恢复可用的问答。长对话仍受上下文限制，进程中运行的任务、临时工具状态和原 PDF 的访问授权不会随消息一起恢复。
- 开启前已出现在 Codex 的记录会保留。开启后在 Lite 续聊或创建分支时，不会向原线程追加消息。关闭后继续聊天会使用上游的持久会话模式，之前在 Lite 中保存的消息也可能随上下文进入 Codex 历史。

## 跨设备同步

**默认关闭。** 关闭时 Lite 不会探测 WebDAV。以前原版或 Lite 的文库同步开关不会自动开启新传输，也不会迁移或删除旧的原生同步集合和附件。启用前请确认本地历史、文件与其他设备上的数据是你想要合并的内容。

1. 在各台设备上登录同一 Zotero 账户，在 Zotero 的同步设置中启用 WebDAV 文件同步，配置相同的 HTTPS 基地址、用户名和密码。只有本机回环地址允许 HTTP。Lite 使用 Zotero 管理的 WebDAV 密码，插件不保存副本。
2. 打开 Lite 的「同步」设置，选择要同步的数据和 MinerU 解析结果，再开启跨设备同步。API 密钥默认不参与。**文件没有端到端加密**，有权读取该目录的人能看到其中的聊天、群组文献相关内容及主动选择同步的密钥。关闭选项不会撤销已经发出的副本。
3. 使用「立即同步」传送数据，或等待后台检查。MinerU 可在设置中批量同步已有缓存，打开论文时也可恢复缺失的结果。更换账户、服务器或用户名后须重新确认目的地。配置不全、权限不足或连接失败时请检查设置与错误提示，Lite 不会改用 Zotero 文库传输。

### 服务器要求和文件范围

假设配置的基目录为 `https://dav.example/notes/`，Lite 只在 `notes/llm-for-zotero-lite/user-<Zotero 账户 ID>/` 下读写。它与 Zotero 自动创建的 `notes/zotero/` 互相独立。服务器须支持 `PROPFIND`、`MKCOL`、`GET`、`PUT`、`DELETE`、强 ETag 和条件请求。请填写最终地址，连接不会跟随重定向。

- `devices/` 包含每台设备自己的逻辑同步包。沿用上游记录合并、冲突处理与本地备份。`removed/` 存放可撤销的设备移除标记，移除会暂停那台设备，保留其包和本地记录。同步不会上传 `full.sqlite`。
- `blobs/` 按 SHA-256 存放插件自有文件。大批附件会分多轮传输。清理需等待至少七天并核对其他设备的引用。文库附件的托管文件与链接文件只传引用，另一端需能通过 Zotero 找到原件。
- `mineru/` 存放解析结果 ZIP，包括正文、清单和提取的素材。按来源文库、附件 Key 和可用的 PDF 指纹匹配，校验压缩包及缓存内容。批量处理保留冲突版本。删除远端 MinerU 包会影响该账户下其他设备的后续恢复，本地解析结果保留。
- 关闭同步会停止后续传输。服务端文件仍然存在。本地同步备份位于 Lite 数据根目录的 `backups/`，建议另外保存离线备份。

## 同步上游

在本项目根目录运行。脚本按两个上游快照之间的差异更新工作区，不创建提交或合并上游分支。Lite 维护自己的 README 和版本号，脚本会保留这两项，依赖版本仍按上游差异更新。第一次在另一份仓库运行时可能需要先取回旧快照。

```sh
upstream=https://github.com/yilewang/llm-for-zotero.git
base=$(cat LITE_UPSTREAM)
git cat-file -e "$base^{commit}" 2>/dev/null || git fetch --no-tags "$upstream" "$base"
git fetch --no-tags "$upstream" main
node scripts/sync-upstream.mjs FETCH_HEAD
```

最后一行生成临时补丁并检查冲突。核对补丁后运行 `node scripts/sync-upstream.mjs FETCH_HEAD --apply`。它会一起更新 `LITE_UPSTREAM`。遇到重叠修改时工作区保持不变，可在补丁副本中解决冲突，再用 `git apply --check -p2` 和 `git apply -p2` 检查、应用。保留本地未提交改动的备份，尤其要核对新数据库调用和依赖变动。

插件表应通过 [getPluginDb](src/core/zoteroDb.ts) 获取连接。新出现的主库引用会触发[构建检查](scripts/check-private-database.ts)。需要读取原生条目时分别查询两库，按 ID 合并，避免跨库 SQL。原生操作清单只应记录经过核对的 Zotero 调用。

上游新增消息写入或附件字段时，检查 [消息读写](src/utils/messageMedia.ts)、[Agent 媒体](src/agent/store/persistedMedia.ts) 和 [文件引用](src/services/attachmentStorage.ts) 是否覆盖新路径。确认重开会话、多个会话共用同一文件、删除和同步都能识别这些引用。

## 检查与打包

按 [AGENTS.md](AGENTS.md) 使用外部依赖缓存。两个 `node_modules` 都应为有效软链接，分别指向缓存根目录及其中的 `packages/claude-bridge` 依赖。依赖清单变化时在外部缓存更新。集成测试使用独立配置和数据目录，OneDrive 会触发 Zotero 的云目录警告，建议在本地临时工作目录运行。

```sh
node scripts/lite-test-names.mjs --check
node --import tsx scripts/check-private-database.ts
node --import tsx scripts/check-pref-classification.ts
node --import ./test-property/support/register.mjs --import tsx --test "test/lite/*.test.ts"
uv run --with pytest python -m pytest -q test/lite
npm run typecheck
npm run test:property
npm run test:sync
npm run test:workflow -- test-workflows/liteStorage.workflow.test.ts test-workflows/liteWebDav.workflow.test.ts test-workflows/codexRetry.workflow.test.ts
npm run build
```

正式打包要放在测试之后，因为 Zotero 工作流测试也使用 `.scaffold/build`。
