"""检查真实发布镜像的快照仓库读取；不启动 server 或访问现有数据。"""

import sqlite3
import sys
from importlib import import_module
from pathlib import Path

# 从服务入口先加载模型，避免基线镜像的直接仓库导入循环。
SnapshotRecord = import_module("opensandbox_server.services.snapshot_models").SnapshotRecord
SQLiteSnapshotRepository = import_module("opensandbox_server.repositories.snapshots.sqlite").SQLiteSnapshotRepository

phase = sys.argv[1]
assert phase in {"seed", "upgrade", "readback"}
root = Path("/db")
database = root / "opensandbox.db"
repo = SQLiteSnapshotRepository(database)
if phase == "seed":
    repo.create(SnapshotRecord(id="fixture-1-2", source_sandbox_id="local-synthetic"))
    with sqlite3.connect(database) as source, sqlite3.connect(root / "pre-upgrade.db") as backup:
        source.backup(backup)
elif phase == "upgrade":
    repo.create(SnapshotRecord(id="fixture-1-3", source_sandbox_id="local-synthetic", mode="full"))

with sqlite3.connect(database) as store:
    assert store.execute("PRAGMA integrity_check").fetchone() == ("ok",)
    assert ("mode" in {item[1] for item in store.execute("PRAGMA table_info(snapshots)")}) == (phase != "seed")
    ids = [row[0] for row in store.execute("SELECT id FROM snapshots ORDER BY id")]
    assert ids == (["fixture-1-2"] if phase == "seed" else ["fixture-1-2", "fixture-1-3"])
    for snapshot_id in ids:
        record = repo.get(snapshot_id)
        assert record is not None and record.source_sandbox_id == "local-synthetic"

if phase == "readback":
    backup = SQLiteSnapshotRepository(root / "pre-upgrade.db")
    assert backup.get("fixture-1-2") is not None
    assert backup.get("fixture-1-3") is None
print(f"SQLite snapshot repository: {phase} ok")
