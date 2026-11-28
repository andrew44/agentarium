"""Copies of till's database, so an upgrade or an import never costs recorded history.

snapshot() takes a consistent copy with VACUUM INTO (safe while hooks are writing) into a
backups/ folder beside the database, under a name nothing else uses, and never over another
file. guard_upgrade() runs as store.connect() opens the database: the first time a different
agentarium version opens it, it keeps a copy as it was, `<name>-before-<version>-<day>.db`, then
notes the new version in the database header (PRAGMA user_version). Only those copies are ever
pruned, the newest AGENTARIUM_BACKUPS (default 3) kept; 0 turns them off. Copies made before an
import (`<name>-before-import-<when>.db`) are never deleted by agentarium.
"""
from __future__ import annotations

import math
import os
import re
from datetime import datetime
from typing import Optional

from .. import VERSION
from ..util import err_text, log_err
from .db import Db


def backup_dir(db_path: str) -> str:
    return os.path.join(os.path.dirname(db_path), 'backups')


def version_number(v: str) -> int:
    """'1.2.3' as the integer the database header holds (1002003); 0 for anything else."""
    m = re.fullmatch(r'(\d{1,3})\.(\d{1,3})\.(\d{1,3})', v or '')
    return int(m.group(1)) * 1_000_000 + int(m.group(2)) * 1_000 + int(m.group(3)) if m else 0


def keep_count() -> int:
    """How many upgrade copies to keep: AGENTARIUM_BACKUPS, default 3, 0 for none."""
    raw = (os.environ.get('AGENTARIUM_BACKUPS') or '').strip() or '3'
    try:
        n = float(raw)
    except ValueError:
        return 3
    return int(math.floor(n)) if math.isfinite(n) and n >= 0 else 3


def stamp(d: Optional[datetime] = None) -> str:
    """Local time as 20261128-093015."""
    return (d or datetime.now()).strftime('%Y%m%d-%H%M%S')


def _stem(path: str) -> str:
    return os.path.splitext(os.path.basename(path))[0]


def _place_new(tmp: str, out: str) -> bool:
    """Move `tmp` to `out` unless `out` exists: a hard link fails rather than replace, so two hooks
    copying at once can't both write the same file. Returns whether `tmp` landed."""
    try:
        os.link(tmp, out)
        os.remove(tmp)
        return True
    except FileExistsError:
        os.remove(tmp)
        return False
    except OSError:
        pass
    if os.path.exists(out):                     # a filesystem without hard links
        os.remove(tmp)
        return False
    os.rename(tmp, out)
    return True


def snapshot(db: Db, db_path: str, label: str) -> Optional[str]:
    """A consistent copy of the open database `db` (whose file is `db_path`) as
    backups/<name>-<label>.db. Its path, or None when a copy by that name exists already.
    Must run outside a transaction: VACUUM can't run inside one."""
    folder = backup_dir(db_path)
    os.makedirs(folder, exist_ok=True)
    out = os.path.join(folder, f'{_stem(db_path)}-{label}.db')
    if os.path.exists(out):
        return None
    tmp = f'{out}.{os.getpid()}.tmp'
    if os.path.exists(tmp):
        os.remove(tmp)
    db.exec("VACUUM INTO '" + tmp.replace("'", "''") + "'")
    return out if _place_new(tmp, out) else None


def prune(db_path: str, keep: Optional[int] = None) -> None:
    """Delete all but the newest `keep` upgrade copies of `db_path`. Nothing else in backups/ is touched."""
    keep = keep_count() if keep is None else keep
    folder = backup_dir(db_path)
    upgrade = re.compile(rf'^{re.escape(_stem(db_path))}-before-\d+\.\d+\.\d+-\d{{8}}\.db$')
    try:
        files = [f for f in os.listdir(folder) if upgrade.match(f)]
    except OSError:
        return
    newest = sorted(files, key=lambda f: os.stat(os.path.join(folder, f)).st_mtime, reverse=True)
    for f in newest[keep:]:
        try:
            os.remove(os.path.join(folder, f))
        except OSError:
            pass


def guard_upgrade(db: Db, db_path: str, version: str = VERSION) -> None:
    """The first time this version opens the database, keep a copy of it as the last version left
    it, then record this version in its header. A brand-new database has nothing to keep. Never
    raises: a copy that fails is logged, and the upgrade goes ahead (every schema change only adds)."""
    try:
        now = version_number(version)
        if not now:
            return
        was = int((db.get('PRAGMA user_version') or {}).get('user_version') or 0)
        if was == now:
            return
        if db.tables() and keep_count() > 0:
            try:
                snapshot(db, db_path, f'before-{version}-{stamp()[:8]}')
                prune(db_path)
            except Exception as e:
                log_err(db_path, f'backup before {version} first opened the database\n{err_text(e)}')
        db.exec(f'PRAGMA user_version = {now}')
    except Exception as e:
        log_err(db_path, f'upgrade guard\n{err_text(e)}')
