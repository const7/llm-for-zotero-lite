# LLM for Zotero Lite

[下载最新版 XPI](https://github.com/const7/llm-for-zotero-lite/releases/latest/download/llm-for-zotero-lite.xpi) · [发行说明](https://github.com/const7/llm-for-zotero-lite/releases) · [升级与备份](LITE.md) · [反馈问题](https://github.com/const7/llm-for-zotero-lite/issues)

在 Zotero 里读论文、选段提问、对照多篇文献，也可以让 Agent 帮你检索和整理笔记。Lite 2.0 基于 [LLM for Zotero](https://github.com/yilewang/llm-for-zotero) 重新构建，沿用上游的聊天界面和模型接入方式，单独管理插件数据、同步和 Codex 对话历史。

**Upgrading from Lite 1.x?** Back up your data before installing. Lite 2.0 uses a separate database. It does not import chats from `zotero.sqlite`. See the [upgrade guide](LITE.md) before switching.

## 安装或升级

**先看旧数据存在哪里。** 下表中的 Lite 目录是 `<Zotero 数据目录>/llm-for-zotero-lite/`。备份前请完全退出 Zotero，保留整个目录，单独复制数据库会漏掉截图和附件。

| 当前情况                                     | 升级到 v2.0.0                                                                                                             |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| 首次使用                                     | 直接安装下方的 XPI。                                                                                                      |
| Lite 1.0 或 1.1 系列，包括 v1.1.2            | 旧聊天在 `zotero.sqlite` 中。请先备份整个 Zotero 数据目录并另存重要对话。新版不会导入或删除旧表，升级后看不到这些旧聊天。 |
| Lite 1.2 测试版，目录里只有 `history.sqlite` | 先按 [历史转换步骤](LITE.md#从-lite-12-升级) 迁移消息和附件。检测到未转换的旧库时，插件会停止启动并提示转换。             |
| Lite 测试版已经使用 `full.sqlite`            | 备份后直接覆盖安装，保留当前历史、附件和配置。如果版本显示为 3.9.24，请手动安装，自动更新不会把更低的版本号当作升级。     |
| 上游原版                                     | 两者有独立的扩展 ID 和偏好设置。请使用 Lite 的安装包，原版历史不会自动迁入。                                              |

1. 从 [Lite Releases](https://github.com/const7/llm-for-zotero-lite/releases/latest) 下载 **`llm-for-zotero-lite.xpi`**。
2. 在 Zotero 的「工具 → 插件」中点齿轮，选择「从文件安装插件」，选中 XPI 并重启 Zotero。
3. 打开 PDF，在右侧的聊天面板点齿轮。选择模型并测试连接，或在 **Agent → Codex** 中启用本机已登录的 Codex CLI。
4. 打开一篇论文，试试「总结」「简单总结」或「方法」。已有自定义提示词优先保留。

## Lite 如何保存数据

| 内容                       | 默认行为                                                                                                                                                                       |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 聊天和插件数据             | 存入 Lite 目录下的 `full.sqlite`。独立全文索引可重建。私库打不开时会停止启动，不会改用 Zotero 主库。                                                                           |
| 文库中的 PDF               | 通过文库身份和**附件条目 Key** 定位托管文件或链接文件。发送、重试时读取原件，缺失或校验不符时提示处理。                                                                        |
| 截图、手动上传及生成的文件 | Lite 管理的文件按内容去重，使用相对路径。搬迁时复制整个 Lite 目录，另行保证文库原件可用。                                                                                      |
| 原生 Codex 对话            | **默认只在 Lite 中保存历史**。共用所选 Codex 主目录的登录状态、技能和 MCP 配置。重启后从 Lite 已保存的消息续聊。                                                               |
| 跨设备同步和 MinerU 缓存   | **默认关闭**。开启后复用 Zotero 的 WebDAV 配置，只在独立的 `llm-for-zotero-lite/user-<ID>/` 目录传输逻辑数据包。不会同步数据库文件、重复上传文库原件或创建用于同步的文库条目。 |

**Codex 隔离按设备设置。** 开关在「Agent → Codex → 高级 → 仅在 Zotero 中保存 Codex 对话」。开启前已出现在 Codex 的记录仍会保留。关闭后继续旧聊天，之前的消息也可能随上下文进入 Codex 历史。重启能恢复问答，正在执行的工具任务不会随之恢复。

**数据会发到哪里？** 发给模型的选文、截图或 PDF 会按所选服务的配置传输。执行保存笔记、修改标签等操作仍会改变 Zotero 文库。WebDAV 同步包没有端到端加密，API 密钥默认不参与同步。启用前请阅读 [跨设备同步说明](LITE.md#跨设备同步)。

## 使用与开发

- [Lite 详细说明](LITE.md) 包括旧库转换、附件搬迁、WebDAV 要求、上游同步和本地构建。
- [上游功能指南](https://github.com/yilewang/llm-for-zotero/blob/588d3992ec73beeb47047ab7cd3992503dc0d4f6/README.md) 介绍模型、Agent、技能、批注与笔记。安装包、存储与同步请以本仓库说明为准。
- Lite 使用独立版本号。v2.0.0 对应的上游源码基线是 [`588d3992`](https://github.com/yilewang/llm-for-zotero/commit/588d3992ec73beeb47047ab7cd3992503dc0d4f6)，后续基线记录在 [LITE_UPSTREAM](LITE_UPSTREAM)。

感谢 [yilewang](https://github.com/yilewang) 和上游贡献者。项目采用 [AGPL-3.0-or-later](LICENSE) 许可。
