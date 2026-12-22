# llm-for-zotero-lite

See the [README](README.md) for installation and configuration. This guide
covers upgrades, local storage, WebDAV sync, and development.

## Upgrading to 2.0

Quit Zotero before making a backup. Check which database you have under
`<Zotero data directory>/llm-for-zotero-lite/`.

- **Lite 1.0 and 1.1** stored conversations in Zotero's own `zotero.sqlite`.
  Back up the entire Zotero data directory and save important conversations
  separately. Lite 2.0 leaves those tables untouched and will not show the
  old conversations. The same applies to chats saved by the upstream plugin.
  **Never pass `zotero.sqlite` to the conversion script.**
- **`full.sqlite`** is already in the current format. Back up the whole Lite
  folder, including attachments, and install the
  [release XPI](https://github.com/const7/llm-for-zotero-lite/releases/latest).
  If you used the preview labeled `3.9.24`, install it manually through
  Zotero's plugin manager. The release will appear as `2.0.0`.
- **`history.sqlite` only** means you have the Lite 1.2 preview. Follow the
  steps below. Lite stops at startup if it finds only this older database,
  so you won't accidentally start with an empty history.

## Upgrading from the Lite 1.2 preview

1. Check the data directory in Zotero's settings. Disable Lite 1.2, quit
   Zotero, and make an offline copy of the entire Lite folder. Copying just
   the database leaves your screenshots and other files behind.
2. Run the commands below from the repository root with Python 3.10 or later.
   The example uses the default macOS data directory. Adjust `data` if yours
   is elsewhere. It renames your old folder and creates a new one. It stops
   if the backup path already exists.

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

3. Check the message and file counts printed by the script. After a
   successful conversion, start Zotero, install the Lite XPI from file, and
   enable it. Lite creates any missing tables and indexes on first launch.
   Check your chats, screenshots, and paper links. Keep the offline backup.

The [converter](scripts/import-lite-history.py) reads the old folder and
creates `full.sqlite` and copies of the attachments in a new folder. It
checks the database, file hashes, and references and refuses to overwrite
existing output. It keeps screenshots as files and extracts embedded images
and large attachment text. If a preview and its original differ, it keeps
both. Allow enough free space for the copies.

If conversion fails, review the error. To go back, quit Zotero and move any
new Lite folder aside before restoring the backup under its original name.
Preserve new messages separately. The two histories do not merge automatically.

For a trial run, pass the source folder and a new destination to the script
while Zotero is closed. Paths are relative to the new folder. The old
`--target-dir` option is accepted but ignored. A trial copy will not pick up
later changes. Lite updates recognized legacy paths in early `full.sqlite`
builds at startup.

## Local file storage

`full.sqlite` holds conversations, file references, Agent runs, usage,
session recovery data, and sync metadata. The separate full-text index,
`llm-for-zotero-index.sqlite`, can be rebuilt. If Lite cannot open its
database, startup stops. Keep the directory, databases, and SQLite journals
at their original paths without symlinks.

### Attachments

- **Zotero attachments** use the library identity and the attachment item's
  key. When sending or retrying a PDF, Lite asks Zotero for the current
  managed or linked file and verifies its SHA-256 hash when available.
  Restore or download a missing file in Zotero. If the content changed,
  select the file again. Lite does not copy, sync, or delete the original.
- **Lite files** include screenshots, manual uploads, and saved generated
  images. Messages and the attachment index use relative paths such as
  `attachments/blobs/<SHA-256>/<filename>`. Identical files share a copy.
  Cleanup keeps files referenced by other conversations. Remote image URLs
  and external files used only by path remain in place.
- **PDFs selected from disk** count as manual uploads even if a library
  item has identical content. Older records keep their copies when the
  original library and attachment key cannot be identified reliably.
- **Large embedded content** moves to files at 64 KiB of UTF-8 text for an
  attachment or 8,192 characters for a Base64 image or PDF data URL in an
  Agent event or tool result. Short text and chat messages stay in SQLite.

To move your data, quit Zotero and copy the entire Lite folder. Make sure
Zotero can locate its managed and linked attachments on the new computer.

### Settings and library access

Zotero stores preferences in its profile. Skills, model runtimes, output
files, and some caches follow the upstream layout. The three
[default prompts](src/modules/contextPanel/liteShortcutDefaults.ts) apply
unless you have customized them.

Lite reads library items for context. Saving a note or changing tags still
updates your library. The content you send to a model can include selected
text, screenshots, and PDFs, depending on your provider and input mode.

## Codex chat history

Under `Agent -> Codex -> Advanced`, **Keep Codex chat history in Zotero only**
is on by default on each computer. Lite uses the selected Codex CLI and home
directory, including the existing login, skills, and MCP configuration.
This setting controls local history. Tool permissions, provider data handling,
and WebDAV sync are configured separately.

- With the setting on, Lite uses temporary Codex threads. New conversations
  stay out of the local Codex list. If Codex cannot confirm temporary
  storage, Lite stops before sending and prompts you to update Codex.
- To resume after restarting Zotero or Codex, reopen the conversation in
  Lite. On the next turn, Lite supplies saved messages within the available
  context limit. Running tools, temporary state, and previous PDF access
  grants do not resume.
- Existing Codex threads stay intact. Continuing or branching a chat with
  the setting on leaves those threads untouched. If you turn it off, earlier
  messages can become part of a saved Codex thread when you continue.

## WebDAV sync

Sync is **off by default**. Lite makes no WebDAV requests while it is off.
Older sync settings do not turn it on. Existing Zotero sync collections and
attachments stay in place.

1. Sign in to the same Zotero account on each computer. In Zotero's sync
   settings, enable WebDAV file sync and configure the same HTTPS base URL,
   username, and password. HTTP is allowed only for loopback addresses.
   Zotero manages the password. Lite does not store a copy.
2. Open **Sync** in Lite. Review the data that will be merged, choose what
   to share, including any MinerU results, and turn on **Sync across
   computers**. API keys are excluded by default.
3. Click **Sync now** or wait for the background check. You can upload
   existing MinerU results in bulk and restore missing results when opening
   a paper. Confirm the destination again after changing accounts, servers,
   or usernames.

**Sync files are not end-to-end encrypted.** Anyone who can read the remote
folder can see the synced conversations, material from group libraries, and
any keys you explicitly included. Turning sync off stops future transfers.
It leaves existing remote copies in place.

### Server requirements

For a base URL of `https://dav.example/notes/`, Lite uses
`notes/llm-for-zotero-lite/user-<Zotero account ID>/` alongside Zotero's
`notes/zotero/`. Use the final URL. Lite does not follow redirects. The
server must support `PROPFIND`, `MKCOL`, `GET`, `PUT`, `DELETE`, strong ETags,
and conditional requests.

If configuration, permissions, or connectivity prevent a transfer, Lite
reports the error and stops. Sync, retries, repair, and cleanup leave
Zotero collections, items, attachments, and native sync state untouched.

### Remote files

- `devices/` holds one sync package per computer. Lite uses upstream record
  merging, conflict handling, and backups. `full.sqlite` stays local.
  Reversible markers in `removed/` pause a removed computer and preserve
  its package and local records.
- `blobs/` stores Lite files by SHA-256. Large collections transfer in
  batches. Cleanup waits at least seven days and checks references from
  other computers. Library attachments travel as references. The receiving
  computer needs access to the originals through Zotero.
- `mineru/` holds ZIP files with parsed text, manifests, and extracted
  assets. Lite checks the archive and contents and matches results by
  library, attachment key, and PDF fingerprint when available. Bulk sync
  preserves conflicting versions. Deleting remote results affects future
  restores on every computer using the account. Local results remain.

Local sync backups are in `backups/` under the Lite folder. Keep a separate
offline backup as well.

## Development

### Reviewing upstream changes

Run these commands from the repository root. [LITE_UPSTREAM](LITE_UPSTREAM)
records the source revision used for the current build. The script compares
two upstream snapshots, preserves Lite's README and version, and includes
dependency changes. It does not merge branches or create commits.

```sh
upstream=https://github.com/yilewang/llm-for-zotero.git
base=$(cat LITE_UPSTREAM)
git cat-file -e "$base^{commit}" 2>/dev/null || git fetch --no-tags "$upstream" "$base"
git fetch --no-tags "$upstream" main
node scripts/sync-upstream.mjs FETCH_HEAD
```

The last command writes a temporary patch and checks for conflicts. Review
the patch, then run `node scripts/sync-upstream.mjs FETCH_HEAD --apply` to
apply it and update `LITE_UPSTREAM`. A conflict leaves the working tree
unchanged. Resolve it in a copy of the patch, check with
`git apply --check -p2 <patch>`, then apply with `git apply -p2 <patch>`.
Back up local edits first and review new dependencies and database calls.

Use [getPluginDb](src/core/zoteroDb.ts) for plugin tables. The
[build check](scripts/check-private-database.ts) flags new references to
Zotero's database. Query the two databases separately and match records by
ID when you need library metadata. Review each native call before adding it
to the inventory.

When upstream adds message writers or attachment fields, check
[message storage](src/utils/messageMedia.ts),
[Agent media](src/agent/store/persistedMedia.ts), and
[file references](src/services/attachmentStorage.ts). Verify reopening,
shared files, deletion, and sync.

### Checks and packaging

For the OneDrive checkout, follow [AGENTS.md](AGENTS.md). Link `node_modules`
to `~/.cache/project-deps/llm-for-zotero-lite/node_modules` and link
`packages/claude-bridge/node_modules` to its matching path in the same cache.
Update dependencies in the cache when the manifests change. Use isolated
profiles and synthetic data for integration tests. A local temporary checkout
avoids Zotero's cloud directory warning.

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

Run the production build last. Zotero workflow tests also use
`.scaffold/build`.

### Release notes

Follow the [previous Lite releases](https://github.com/const7/llm-for-zotero-lite/releases).
Use `Release vX.Y.Z` as the title and write the notes in English. Summarize
the changes, include upgrade instructions when needed, and report what was
verified and which platforms were unavailable. End with the XPI installation
and restart instructions.
