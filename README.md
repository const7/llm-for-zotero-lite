# llm-for-zotero-lite

A personal fork of [llm-for-zotero](https://github.com/yilewang/llm-for-zotero)
for reading and discussing papers in Zotero. [LITE_UPSTREAM](LITE_UPSTREAM)
records the exact upstream commit this fork builds on.

> [!IMPORTANT]
> **Lite 2.0 is a breaking upgrade from 1.x.** Lite now stores chats in its
> own database. Chats from Lite 1.0 and 1.1 remain in `zotero.sqlite` and
> won't appear in Lite 2.x. Save important chats separately, quit Zotero,
> and back up your entire Zotero data directory before upgrading.
>
> **Preview builds** can reuse an existing `full.sqlite`. If you have
> `history.sqlite` but no `full.sqlite`, [convert your history and attachments](LITE.md#upgrading-from-the-lite-12-preview)
> before installing. See the [upgrade guide](LITE.md#upgrading-to-20) for details.

## How Lite differs from upstream

- Store conversations and plugin data in a separate SQLite database.
- Keep screenshots, uploads, and generated images as files. Reference Zotero
  attachments by library and attachment key so Lite can locate the original
  when you reopen a chat or retry a question.
- Keep Codex conversations out of the local Codex history by default. Reuse
  the existing Codex login, skills, and MCP configuration.
- Optionally sync chats, files, settings, and MinerU results over WebDAV.
  Sync is off by default.
- Include three editable Chinese prompts for a detailed summary, a short
  summary, and a walkthrough of the methods. Existing custom prompts take
  precedence.

## Install

Download [`llm-for-zotero-lite.xpi`](https://github.com/const7/llm-for-zotero-lite/releases/latest/download/llm-for-zotero-lite.xpi)
from [GitHub Releases](https://github.com/const7/llm-for-zotero-lite/releases).
In Zotero, open `Tools -> Plugins`, click the gear icon, choose
`Install Plugin From File...`, and select the XPI. Restart Zotero.

Lite has its own extension ID (`zotero-llm-lite@github.com.const7`), preference
prefix (`extensions.zotero.llmforzoterolite`), and update channel. It does
not import the upstream plugin's chat history.

## Configure

Open a PDF and click the gear icon in the chat panel. Choose a provider and
model, then use **Test connection**. See the
[upstream guide](https://github.com/yilewang/llm-for-zotero#readme)
for the shared chat and Agent features.

### Codex

Install the Codex CLI, run `codex login`, and enable Codex under
`Agent -> Codex`. Open **Advanced** to find **Keep Codex chat history in
Zotero only**. This setting is on by default on each computer.

After restarting Zotero, reopen the conversation in Lite to continue it.
Existing conversations in Codex stay where they are. If you turn the setting
off, continuing a chat can send earlier messages to a saved Codex thread.

### Local file storage

Lite keeps `full.sqlite`, its search index, and `attachments/` under
`<Zotero data directory>/llm-for-zotero-lite/`. Copy the whole folder when
moving to another computer. Zotero must also have access to the original
library attachments, including linked files.

### WebDAV sync

Configure WebDAV in Zotero, then open **Sync** in Lite to choose what to
share across computers. Lite uses a separate WebDAV folder. It never uploads
`full.sqlite` or the original library PDFs as part of sync.

**Sync files are not end-to-end encrypted.** API keys are excluded by
default. Read the [sync guide](LITE.md#webdav-sync) before enabling sync.

## Development

See [LITE.md](LITE.md#development) for dependency setup, tests, and how to
review upstream changes. With dependencies in place, run the plugin locally
with `npm start` and build the XPI with `npm run build`.

## Release

Lite keeps its own version number. Pushing a `v*` tag runs the
[release workflow](.github/workflows/release.yml), which builds the XPI
and publishes it with the update manifests.

## License

[AGPL-3.0-or-later](LICENSE). Based on
[llm-for-zotero](https://github.com/yilewang/llm-for-zotero) by yilewang
and contributors.
