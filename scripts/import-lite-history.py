"""Convert a copied Lite 1.2 history into an upstream-shaped private database.

The source directory must be an offline copy of the Lite data directory. The
destination is staged in a new directory and never replaces an active store.
"""

import argparse
import base64
import binascii
import hashlib
import json
import os
import re
import shutil
import sqlite3
import tempfile
from contextlib import closing
from pathlib import Path

APP_ID = 1279874117
TABLES = {
    "llm_for_zotero_chat_messages": {
        "id",
        "conversation_key",
        "screenshot_refs_json",
        "attachments_json",
    },
    "llm_for_zotero_attachment_blobs": {"hash", "path", "size_bytes"},
    "llm_for_zotero_attachment_refs": {"conversation_key", "blob_hash", "updated_at"},
    "llm_for_zotero_paper_conversations": {
        "conversation_key",
        "library_id",
        "paper_item_id",
        "session_version",
    },
    "llm_for_zotero_paper_conversation_state": {
        "library_id",
        "paper_item_id",
        "conversation_key",
    },
}
RETIRED_TABLES = {
    "llm_for_zotero_global_conversations",
    "llm_for_zotero_agent_runs",
    "llm_for_zotero_agent_run_events",
    "llm_for_zotero_agent_memory",
}
HASH = re.compile(r"[0-9a-f]{64}\Z")
MIME = re.compile(r"(?:image/[A-Za-z0-9.+-]+|application/pdf)\Z")
TEXT_BLOB_THRESHOLD = 65536


class ImportCheckError(ValueError):
    """An input check failed with a diagnostic safe to show to the operator."""


def require(condition, message):
    """Reject malformed input without printing private message contents."""
    if not condition:
        raise ImportCheckError(message)


def columns(db, table):
    """Return the named columns of a table in the current database."""
    return {row[1] for row in db.execute(f"PRAGMA table_info({table})")}


def file_hash(path):
    """Hash a regular file using bounded memory."""
    require(path.is_file() and not path.is_symlink(), "Missing or linked blob file")
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def relative_blob(path, content_hash):
    """Validate an old Lite path and locate its snapshot-relative file."""
    require(
        isinstance(content_hash, str) and HASH.fullmatch(content_hash),
        "Invalid blob hash",
    )
    require(isinstance(path, str), "Invalid blob path")
    stored = Path(path)
    require(
        stored.is_absolute() and ".." not in stored.parts,
        "Relative or traversing blob path",
    )
    relative = Path("attachments/blobs") / content_hash / stored.name
    require(
        stored.name not in ("", ".", "..")
        and stored.parts[-5:]
        == ("llm-for-zotero-lite", "attachments", "blobs", content_hash, stored.name),
        "Blob path outside Lite storage",
    )
    return relative


def verify_input(db, source):
    """Check Lite's schema, file inventory and all saved file references."""
    require(
        db.execute("PRAGMA integrity_check").fetchone() == ("ok",),
        "Source integrity check failed",
    )
    require(
        db.execute("PRAGMA foreign_key_check").fetchone() is None,
        "Source foreign key check failed",
    )
    require(
        db.execute("PRAGMA application_id").fetchone()[0] == APP_ID,
        "Wrong source application ID",
    )
    require(
        db.execute("PRAGMA user_version").fetchone()[0] == 1,
        "Unsupported source version",
    )
    for kind, name, table in db.execute("SELECT type,name,tbl_name FROM sqlite_master"):
        if kind == "table":
            require(
                name in TABLES or name in RETIRED_TABLES or name == "sqlite_sequence",
                "Unexpected source table",
            )
        elif kind == "index":
            require(
                table in TABLES or table in RETIRED_TABLES, "Unexpected source index"
            )
        else:
            require(False, "Unexpected source schema object")
    for table, expected in TABLES.items():
        require(expected <= columns(db, table), f"Unsupported source table {table}")
    require(
        "screenshot_images" not in columns(db, "llm_for_zotero_chat_messages"),
        "Source is already converted",
    )
    files = {}
    for content_hash, path, size in db.execute(
        "SELECT hash,path,size_bytes FROM llm_for_zotero_attachment_blobs"
    ):
        relative = relative_blob(path, content_hash)
        file = source / relative
        require(
            file_hash(file) == content_hash and file.stat().st_size == size,
            "Blob hash or size mismatch",
        )
        files[content_hash] = relative
    for key, content_hash in db.execute(
        "SELECT conversation_key,blob_hash FROM llm_for_zotero_attachment_refs"
    ):
        require(content_hash in files, "Missing attachment reference")
    for (encoded,) in db.execute(
        "SELECT screenshot_refs_json FROM llm_for_zotero_chat_messages WHERE screenshot_refs_json IS NOT NULL"
    ):
        refs = json.loads(encoded)
        require(isinstance(refs, list), "Invalid screenshot references")
        for ref in refs:
            require(
                isinstance(ref, dict)
                and ref.get("hash") in files
                and isinstance(ref.get("mimeType"), str)
                and MIME.fullmatch(ref["mimeType"]),
                "Invalid screenshot reference",
            )
    for (encoded,) in db.execute(
        "SELECT attachments_json FROM llm_for_zotero_chat_messages WHERE attachments_json IS NOT NULL"
    ):
        attachments = json.loads(encoded)
        require(isinstance(attachments, list), "Invalid attachment list")
        for attachment in attachments:
            require(isinstance(attachment, dict), "Invalid attachment")
            if attachment.get("storedPath") or attachment.get("contentHash"):
                content_hash = attachment.get("contentHash")
                require(content_hash in files, "Missing attachment blob")
                require(
                    relative_blob(attachment.get("storedPath"), content_hash)
                    == files[content_hash],
                    "Attachment path mismatch",
                )
    return files


def store_inline_blob(db, staged, files, raw, name, timestamp):
    """Write content-addressed bytes once and register a Lite-relative path."""
    content_hash = hashlib.sha256(raw).hexdigest()
    if content_hash not in files:
        relative = Path("attachments/blobs") / content_hash / name
        destination = staged / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        with destination.open("xb") as stream:
            stream.write(raw)
        files[content_hash] = relative
        db.execute(
            "INSERT INTO llm_for_zotero_attachment_blobs "
            "(hash,path,size_bytes,created_at) VALUES (?,?,?,?)",
            (content_hash, relative.as_posix(), len(raw), timestamp),
        )
    return content_hash


def decode_inline_image(value):
    """Decode an inline image or reject a malformed data URL explicitly."""
    header, separator, encoded = value.partition(",")
    require(
        separator and re.fullmatch(r"data:(image/[A-Za-z0-9.+-]+);base64", header),
        "Invalid inline image data URL",
    )
    try:
        raw = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error) as error:
        raise ImportCheckError("Invalid inline image Base64") from error
    require(raw, "Empty inline image")
    return header[5:-7], raw


def convert_database(db, staged, files):
    """Move inline media into files within a disposable SQLite copy."""
    db.execute("BEGIN IMMEDIATE")
    for content_hash, relative in files.items():
        db.execute(
            "UPDATE llm_for_zotero_attachment_blobs SET path=? WHERE hash=?",
            (relative.as_posix(), content_hash),
        )
    db.execute(
        "ALTER TABLE llm_for_zotero_chat_messages RENAME COLUMN screenshot_refs_json TO screenshot_images"
    )
    rows = db.execute(
        "SELECT id,conversation_key,timestamp,screenshot_images,attachments_json "
        "FROM llm_for_zotero_chat_messages"
    ).fetchall()
    media_refs = []
    for (
        row_id,
        conversation_key,
        timestamp,
        encoded_images,
        encoded_attachments,
    ) in rows:
        images = None
        if encoded_images is not None:
            refs = json.loads(encoded_images)
            for ref in refs:
                media_refs.append((conversation_key, ref["hash"], timestamp))
            images = json.dumps(
                [{"hash": ref["hash"], "mimeType": ref["mimeType"]} for ref in refs],
                separators=(",", ":"),
            )
        attachments = None
        if encoded_attachments is not None:
            entries = json.loads(encoded_attachments)
            for entry in entries:
                if entry.get("storedPath"):
                    entry["storedPath"] = files[entry["contentHash"]].as_posix()
                inline = entry.get("imageDataUrl")
                if isinstance(inline, str) and inline.startswith("data:"):
                    mime_type, raw = decode_inline_image(inline)
                    image_hash = store_inline_blob(
                        db, staged, files, raw, "inline-image.bin", timestamp
                    )
                    original_hash = entry.get("contentHash")
                    if original_hash in files and original_hash != image_hash:
                        entry["imageBlobHash"] = image_hash
                        entry["imageBlobMimeType"] = mime_type
                    else:
                        entry["contentHash"] = image_hash
                        entry["storedPath"] = files[image_hash].as_posix()
                        entry["mimeType"] = mime_type
                    media_refs.append((conversation_key, image_hash, timestamp))
                    del entry["imageDataUrl"]
                text = entry.get("textContent")
                if isinstance(text, str):
                    raw_text = text.encode("utf-8")
                    if len(raw_text) >= TEXT_BLOB_THRESHOLD:
                        text_hash = store_inline_blob(
                            db,
                            staged,
                            files,
                            raw_text,
                            "attachment-text.txt",
                            timestamp,
                        )
                        entry["textBlobHash"] = text_hash
                        media_refs.append((conversation_key, text_hash, timestamp))
                        del entry["textContent"]
            attachments = json.dumps(entries, separators=(",", ":"))
        db.execute(
            "UPDATE llm_for_zotero_chat_messages SET screenshot_images=?,attachments_json=? WHERE id=?",
            (images, attachments, row_id),
        )
    db.execute(
        "ALTER TABLE llm_for_zotero_attachment_refs RENAME TO lite_old_attachment_refs"
    )
    db.execute("DROP INDEX IF EXISTS llm_for_zotero_attachment_refs_blob_idx")
    db.execute(
        "CREATE TABLE llm_for_zotero_attachment_refs (owner_type TEXT NOT NULL CHECK(owner_type IN ('conversation', 'note')), owner_id INTEGER NOT NULL, blob_hash TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(owner_type, owner_id, blob_hash))"
    )
    db.execute(
        "INSERT INTO llm_for_zotero_attachment_refs SELECT 'conversation',conversation_key,blob_hash,updated_at FROM lite_old_attachment_refs"
    )
    db.executemany(
        "INSERT OR IGNORE INTO llm_for_zotero_attachment_refs "
        "(owner_type,owner_id,blob_hash,updated_at) VALUES ('conversation',?,?,?)",
        media_refs,
    )
    db.execute("DROP TABLE lite_old_attachment_refs")
    db.execute(
        "CREATE INDEX llm_for_zotero_attachment_refs_blob_idx ON llm_for_zotero_attachment_refs (blob_hash)"
    )
    db.execute("PRAGMA user_version=3")
    db.commit()
    require(
        db.execute("PRAGMA integrity_check").fetchone() == ("ok",),
        "Output integrity check failed",
    )


def stage(source, output, target=None):
    """Convert a closed Lite 1.2 snapshot without writing to the source.

    Parameters
    ----------
    source : pathlib.Path
        Snapshot directory containing history.sqlite and attachments/blobs.
    output : pathlib.Path
        New directory published by renaming a checked, adjacent staging tree.
    target : pathlib.Path, optional
        Deprecated compatibility argument; paths are relative to the output.

    Returns
    -------
    dict
        Counts of messages and referenced files.

    Raises
    ------
    ImportCheckError
        If the layout, schema, attachment inventory, or database is invalid.
    OSError, sqlite3.Error
        If copying or opening the files fails.
    """
    source, output = (Path(path).absolute() for path in (source, output))
    require(source.is_dir() and not source.is_symlink(), "Source must be a directory")
    require(not output.exists() and not output.is_symlink(), "Output directory exists")
    require(
        not output.is_relative_to(source) and not source.is_relative_to(output),
        "Source and output overlap",
    )
    require(not (source / "attachments").is_symlink(), "Linked attachment directory")
    source_db = source / "history.sqlite"
    require(
        source_db.is_file() and not source_db.is_symlink(), "Missing source database"
    )
    for suffix in ("-wal", "-shm", "-journal"):
        sidecar = source / ("history.sqlite" + suffix)
        require(
            not sidecar.exists() and not sidecar.is_symlink(),
            "Resolve source database journals before import",
        )
    blob_root = source / "attachments/blobs"
    require(
        not blob_root.is_symlink() and (not blob_root.exists() or blob_root.is_dir()),
        "Invalid blob directory",
    )
    all_files = {}
    for path in blob_root.rglob("*"):
        require(not path.is_symlink(), "Linked blob entry")
        if path.is_file():
            all_files[path.relative_to(source)] = file_hash(path)
        else:
            require(path.is_dir(), "Unexpected blob entry")
    with tempfile.TemporaryDirectory(
        prefix="lite-import-", dir=output.parent
    ) as temp_name:
        temp = Path(temp_name)
        staged = temp / "result"
        staged.mkdir(mode=0o700)
        shutil.copyfile(source_db, temp / "history.sqlite")
        require(
            file_hash(source_db) == file_hash(temp / "history.sqlite"),
            "Source database changed",
        )
        with closing(sqlite3.connect(temp / "history.sqlite")) as old:
            files = verify_input(old, source)
            for relative in all_files:
                destination = staged / relative
                destination.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source / relative, destination, follow_symlinks=False)
            with closing(sqlite3.connect(staged / "full.sqlite")) as new:
                old.backup(new)
                convert_database(new, staged, files)
                require(
                    new.execute("PRAGMA application_id").fetchone()[0] == APP_ID,
                    "Output application ID mismatch",
                )
        for relative, digest in all_files.items():
            require(file_hash(staged / relative) == digest, "Staged blob mismatch")
            require(file_hash(source / relative) == digest, "Source blob changed")
        for content_hash, relative in files.items():
            require(
                file_hash(staged / relative) == content_hash, "Converted blob mismatch"
            )
        require(
            file_hash(source_db) == file_hash(temp / "history.sqlite"),
            "Source database changed",
        )
        with closing(sqlite3.connect(staged / "full.sqlite")) as finished:
            message_count = finished.execute(
                "SELECT COUNT(*) FROM llm_for_zotero_chat_messages"
            ).fetchone()[0]
        require(not output.exists(), "Output directory exists")
        staged.rename(output)
    return {"messages": message_count, "blobs": len(files)}


def main():
    """Parse offline conversion paths and report only aggregate counts."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument(
        "--target-dir",
        type=Path,
        help="Deprecated and ignored; stored paths are relative to the output",
    )
    args = parser.parse_args()
    os.umask(0o077)
    try:
        print(json.dumps(stage(args.source, args.output, args.target_dir)))
    except ImportCheckError as error:
        parser.exit(1, f"Import stopped: {error}\n")
    except (ValueError, OSError, sqlite3.Error, KeyError, TypeError) as error:
        parser.exit(1, f"Import stopped: {type(error).__name__}\n")


if __name__ == "__main__":
    main()
