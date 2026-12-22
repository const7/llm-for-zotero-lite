"""Synthetic checks for the offline Lite 1.2 history importer."""

import base64
import hashlib
import importlib.util
import json
import sqlite3
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location(
    "import_lite_history", ROOT / "scripts/import-lite-history.py"
)
importer = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(importer)
SCHEMA = {
    "applicationId": importer.APP_ID,
    "tables": {
        "llm_for_zotero_attachment_blobs": [
            "hash TEXT PRIMARY KEY",
            "path TEXT NOT NULL UNIQUE",
            "size_bytes INTEGER NOT NULL",
            "created_at INTEGER NOT NULL",
        ],
        "llm_for_zotero_chat_messages": [
            "id INTEGER PRIMARY KEY AUTOINCREMENT",
            "conversation_key INTEGER NOT NULL",
            "role TEXT NOT NULL CHECK(role IN ('user', 'assistant'))",
            "text TEXT NOT NULL",
            "timestamp INTEGER NOT NULL",
            "selected_texts_json TEXT",
            "selected_text_sources_json TEXT",
            "selected_text_paper_contexts_json TEXT",
            "paper_contexts_json TEXT",
            "full_text_paper_contexts_json TEXT",
            "screenshot_refs_json TEXT",
            "attachments_json TEXT",
            "model_name TEXT",
            "model_entry_id TEXT",
            "model_provider_label TEXT",
            "webchat_run_state TEXT",
            "webchat_completion_reason TEXT",
            "reasoning_summary TEXT",
            "reasoning_details TEXT",
        ],
        "llm_for_zotero_paper_conversations": [
            "conversation_key INTEGER PRIMARY KEY",
            "library_id INTEGER NOT NULL",
            "paper_item_id INTEGER NOT NULL",
            "session_version INTEGER NOT NULL",
            "created_at INTEGER NOT NULL",
            "title TEXT",
            "UNIQUE(paper_item_id, session_version)",
        ],
        "llm_for_zotero_attachment_refs": [
            "conversation_key INTEGER NOT NULL",
            "blob_hash TEXT NOT NULL",
            "updated_at INTEGER NOT NULL",
            "PRIMARY KEY(conversation_key, blob_hash)",
        ],
        "llm_for_zotero_paper_conversation_state": [
            "library_id INTEGER NOT NULL",
            "paper_item_id INTEGER NOT NULL",
            "conversation_key INTEGER NOT NULL",
            "updated_at INTEGER NOT NULL",
            "PRIMARY KEY (library_id, paper_item_id)",
        ],
    },
    "indexes": {
        "llm_for_zotero_chat_messages_conversation_idx": "llm_for_zotero_chat_messages (conversation_key, timestamp, id)",
        "llm_for_zotero_paper_conversations_paper_idx": "llm_for_zotero_paper_conversations (paper_item_id, library_id, session_version, created_at DESC, conversation_key DESC)",
        "llm_for_zotero_paper_conversations_conversation_idx": "llm_for_zotero_paper_conversations (conversation_key, paper_item_id, session_version)",
        "llm_for_zotero_attachment_refs_blob_idx": "llm_for_zotero_attachment_refs (blob_hash)",
        "llm_for_zotero_paper_conversation_state_conversation_idx": "llm_for_zotero_paper_conversation_state (conversation_key, updated_at DESC)",
    },
}


def make_source(tmp_path):
    """Make a Lite-style database and one verified blob with duplicate image links."""
    source = tmp_path / "source"
    source.mkdir()
    data = b"synthetic png bytes"
    content_hash = hashlib.sha256(data).hexdigest()
    relative = Path("attachments/blobs") / content_hash / "screenshot.bin"
    file = source / relative
    file.parent.mkdir(parents=True)
    file.write_bytes(data)
    original_path = tmp_path / "original" / "llm-for-zotero-lite" / relative
    orphan = source / "attachments/blobs" / ("f" * 64) / "orphan.bin"
    orphan.parent.mkdir()
    orphan.write_bytes(b"retain orphan for later review")
    with sqlite3.connect(source / "history.sqlite") as db:
        db.execute(f"PRAGMA application_id={SCHEMA['applicationId']}")
        db.execute("PRAGMA user_version=1")
        for table, definitions in SCHEMA["tables"].items():
            db.execute(f"CREATE TABLE {table} ({', '.join(definitions)})")
        for index, definition in SCHEMA["indexes"].items():
            db.execute(f"CREATE INDEX {index} ON {definition}")
        db.execute("CREATE TABLE llm_for_zotero_agent_memory (value TEXT)")
        db.execute("INSERT INTO llm_for_zotero_agent_memory VALUES ('keep')")
        db.execute(
            "INSERT INTO llm_for_zotero_attachment_blobs VALUES (?,?,?,?)",
            (content_hash, str(original_path), len(data), 5),
        )
        db.execute(
            "INSERT INTO llm_for_zotero_attachment_refs VALUES (?,?,?)",
            (1500000000, content_hash, 9),
        )
        db.execute(
            "INSERT INTO llm_for_zotero_paper_conversations VALUES (1500000000,1,2,1,3,'synthetic')"
        )
        db.execute(
            "INSERT INTO llm_for_zotero_paper_conversation_state VALUES (1,2,1500000000,9)"
        )
        images = [{"hash": content_hash, "mimeType": "image/png"}] * 2
        attachments = [
            {
                "storedPath": str(original_path),
                "contentHash": content_hash,
                "name": "example",
                "imageDataUrl": "data:image/png;base64,"
                + base64.b64encode(data).decode("ascii"),
            }
        ]
        db.execute(
            "INSERT INTO llm_for_zotero_chat_messages (conversation_key,role,text,timestamp,screenshot_refs_json,attachments_json) VALUES (?,?,?,?,?,?)",
            (
                1500000000,
                "user",
                "synthetic question",
                8,
                json.dumps(images),
                json.dumps(attachments),
            ),
        )
    return source, data, content_hash, relative


def test_import_preserves_data_and_source(tmp_path):
    """Import screenshots, attachment links and untouched extra tables."""
    source, data, content_hash, relative = make_source(tmp_path)
    before = (source / "history.sqlite").read_bytes()
    output = tmp_path / "output"
    assert importer.stage(source, output) == {"messages": 1, "blobs": 1}
    assert (source / "history.sqlite").read_bytes() == before
    assert (output / relative).read_bytes() == data
    assert (
        output / "attachments/blobs" / ("f" * 64) / "orphan.bin"
    ).read_bytes() == b"retain orphan for later review"
    with sqlite3.connect(output / "full.sqlite") as db:
        assert db.execute("PRAGMA user_version").fetchone() == (3,)
        assert db.execute("PRAGMA application_id").fetchone() == (importer.APP_ID,)
        assert db.execute(
            "SELECT value FROM llm_for_zotero_agent_memory"
        ).fetchone() == ("keep",)
        assert db.execute(
            "SELECT library_id,paper_item_id,conversation_key FROM llm_for_zotero_paper_conversation_state"
        ).fetchone() == (1, 2, 1500000000)
        assert db.execute(
            "SELECT owner_type,owner_id,blob_hash FROM llm_for_zotero_attachment_refs"
        ).fetchone() == ("conversation", 1500000000, content_hash)
        image_json, attachment_json = db.execute(
            "SELECT screenshot_images,attachments_json FROM llm_for_zotero_chat_messages"
        ).fetchone()
        assert json.loads(image_json) == [
            {"hash": content_hash, "mimeType": "image/png"},
            {"hash": content_hash, "mimeType": "image/png"},
        ]
        assert "base64" not in image_json
        assert json.loads(attachment_json)[0]["storedPath"] == relative.as_posix()
        assert "imageDataUrl" not in json.loads(attachment_json)[0]
        assert db.execute(
            "SELECT path FROM llm_for_zotero_attachment_blobs"
        ).fetchone() == (relative.as_posix(),)
    moved = tmp_path / "moved" / "llm-for-zotero-lite"
    moved.parent.mkdir()
    output.rename(moved)
    with sqlite3.connect(moved / "full.sqlite") as db:
        stored = json.loads(
            db.execute(
                "SELECT attachments_json FROM llm_for_zotero_chat_messages"
            ).fetchone()[0]
        )[0]["storedPath"]
        blob = db.execute(
            "SELECT path FROM llm_for_zotero_attachment_blobs"
        ).fetchone()[0]
    assert stored == blob == relative.as_posix()
    assert (moved / stored).read_bytes() == data


def test_import_refuses_replacement_and_corruption(tmp_path):
    """Keep the source intact and leave no partial output on failures."""
    source, _, _, relative = make_source(tmp_path)
    output, target = tmp_path / "output", tmp_path / "llm-for-zotero-lite"
    (source / relative).write_bytes(b"corrupt")
    with pytest.raises(ValueError, match="Blob hash or size mismatch"):
        importer.stage(source, output, target)
    assert not output.exists()
    (source / relative).write_bytes(b"synthetic png bytes")
    importer.stage(source, output, target)
    with pytest.raises(ValueError, match="Output directory exists"):
        importer.stage(source, output, target)


def test_import_restores_missing_screenshot_reference(tmp_path):
    """Preserve a screenshot against attachment cleanup when the old ref is absent."""
    source, data, content_hash, relative = make_source(tmp_path)
    with sqlite3.connect(source / "history.sqlite") as db:
        db.execute("DELETE FROM llm_for_zotero_attachment_refs")
    output, target = tmp_path / "output", tmp_path / "llm-for-zotero-lite"
    importer.stage(source, output, target)
    with sqlite3.connect(output / "full.sqlite") as db:
        assert db.execute(
            "SELECT owner_type,owner_id,blob_hash FROM llm_for_zotero_attachment_refs"
        ).fetchall() == [("conversation", 1500000000, content_hash)]
        assert (
            json.loads(
                db.execute(
                    "SELECT screenshot_images FROM llm_for_zotero_chat_messages"
                ).fetchone()[0]
            )
            == [{"hash": content_hash, "mimeType": "image/png"}] * 2
        )
    assert (output / relative).read_bytes() == data


def test_import_externalizes_inline_image_and_long_text(tmp_path):
    """Store large attachment fields as verified files and keep all owner refs."""
    source, original, original_hash, original_relative = make_source(tmp_path)
    inline = b"different image preview"
    inline_hash = hashlib.sha256(inline).hexdigest()
    text = "数" * 22000
    text_bytes = text.encode("utf-8")
    text_hash = hashlib.sha256(text_bytes).hexdigest()
    attachments = [
        {
            "name": "inline only",
            "imageDataUrl": "data:image/png;base64,"
            + base64.b64encode(inline).decode(),
            "textContent": text,
        },
        {
            "name": "different preview",
            "storedPath": str(
                tmp_path / "original/llm-for-zotero-lite" / original_relative
            ),
            "contentHash": original_hash,
            "imageDataUrl": "data:image/png;base64,"
            + base64.b64encode(inline).decode(),
        },
    ]
    with sqlite3.connect(source / "history.sqlite") as db:
        db.execute(
            "UPDATE llm_for_zotero_chat_messages SET attachments_json=?",
            (json.dumps(attachments),),
        )
    output, target = tmp_path / "output", tmp_path / "llm-for-zotero-lite"
    assert importer.stage(source, output, target) == {"messages": 1, "blobs": 3}
    with sqlite3.connect(output / "full.sqlite") as db:
        converted = json.loads(
            db.execute(
                "SELECT attachments_json FROM llm_for_zotero_chat_messages"
            ).fetchone()[0]
        )
        assert converted[0]["contentHash"] == inline_hash
        assert (
            converted[0]["storedPath"]
            == (Path("attachments/blobs") / inline_hash / "inline-image.bin").as_posix()
        )
        assert converted[0]["mimeType"] == "image/png"
        assert converted[0]["textBlobHash"] == text_hash
        assert "textContent" not in converted[0]
        assert "imageDataUrl" not in converted[0]
        assert converted[1]["contentHash"] == original_hash
        assert converted[1]["imageBlobHash"] == inline_hash
        assert converted[1]["imageBlobMimeType"] == "image/png"
        assert "imageDataUrl" not in converted[1]
        assert converted[1]["storedPath"] == original_relative.as_posix()
        assert {
            row[0]
            for row in db.execute("SELECT path FROM llm_for_zotero_attachment_blobs")
        } == {
            original_relative.as_posix(),
            (Path("attachments/blobs") / inline_hash / "inline-image.bin").as_posix(),
            (Path("attachments/blobs") / text_hash / "attachment-text.txt").as_posix(),
        }
        assert db.execute(
            "SELECT blob_hash FROM llm_for_zotero_attachment_refs ORDER BY blob_hash"
        ).fetchall() == [
            (value,) for value in sorted((original_hash, inline_hash, text_hash))
        ]
    assert (output / original_relative).read_bytes() == original
    assert (
        output / "attachments/blobs" / inline_hash / "inline-image.bin"
    ).read_bytes() == inline
    assert (
        output / "attachments/blobs" / text_hash / "attachment-text.txt"
    ).read_bytes() == text_bytes


def test_import_rejects_broken_inline_image(tmp_path):
    """Leave no output when a saved data image is malformed."""
    source, *_ = make_source(tmp_path)
    with sqlite3.connect(source / "history.sqlite") as db:
        db.execute(
            "UPDATE llm_for_zotero_chat_messages SET attachments_json=?",
            (
                json.dumps(
                    [{"name": "bad", "imageDataUrl": "data:image/png;base64,%%%"}]
                ),
            ),
        )
    output, target = tmp_path / "output", tmp_path / "llm-for-zotero-lite"
    with pytest.raises(ValueError, match="Invalid inline image Base64"):
        importer.stage(source, output, target)
    assert not output.exists()


def test_import_refuses_native_table_and_trigger(tmp_path):
    """Reject a copied Zotero main database or unexpected trigger."""
    source, _, _, _ = make_source(tmp_path)
    output, target = tmp_path / "output", tmp_path / "llm-for-zotero-lite"
    with sqlite3.connect(source / "history.sqlite") as db:
        db.execute("CREATE TABLE items (itemID INTEGER)")
    with pytest.raises(ValueError, match="Unexpected source table"):
        importer.stage(source, output, target)
    assert not output.exists()
    with sqlite3.connect(source / "history.sqlite") as db:
        db.execute("DROP TABLE items")
        db.execute(
            "CREATE TRIGGER unexpected AFTER INSERT ON llm_for_zotero_chat_messages BEGIN SELECT 1; END"
        )
    with pytest.raises(ValueError, match="Unexpected source schema object"):
        importer.stage(source, output, target)
    assert not output.exists()


def test_import_rejects_linked_source_directory(tmp_path):
    """Reject linked snapshot attachments before writing output."""
    source, *_ = make_source(tmp_path)
    output = tmp_path / "converted"
    attachments = source / "attachments"
    attachments.rename(source / "real")
    attachments.symlink_to(source / "real", target_is_directory=True)
    with pytest.raises(ValueError, match="Linked attachment directory"):
        importer.stage(source, output)
    assert not output.exists()


def test_empty_history_without_files(tmp_path):
    """Convert a text-only installation even if no blob folder was ever created."""
    source, *_ = make_source(tmp_path)
    with sqlite3.connect(source / "history.sqlite") as db:
        db.execute(
            "UPDATE llm_for_zotero_chat_messages SET attachments_json=NULL,screenshot_refs_json=NULL"
        )
        db.execute("DELETE FROM llm_for_zotero_attachment_refs")
        db.execute("DELETE FROM llm_for_zotero_attachment_blobs")
    (source / "attachments").rename(tmp_path / "unused-attachments")
    target = tmp_path / "llm-for-zotero-lite"
    assert importer.stage(source, target) == {"messages": 1, "blobs": 0}
    assert (target / "full.sqlite").exists()
