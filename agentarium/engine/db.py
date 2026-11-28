"""SQLite through Python's built-in sqlite3 (no packages). Statements run in autocommit mode."""
from __future__ import annotations

import os
import sqlite3
from contextlib import contextmanager
from typing import Any, Callable, Dict, Iterator, List, Optional, Set, TypeVar

Row = Dict[str, Any]
T = TypeVar('T')


def _bind(params) -> tuple:
    return tuple(int(p) if isinstance(p, bool) else p for p in params)


class Db:
    def __init__(self, path: str, read_only: bool = False):
        if read_only:
            uri = 'file:' + os.path.abspath(path).replace('?', '%3f').replace('#', '%23') + '?mode=ro'
            self.raw = sqlite3.connect(uri, uri=True, timeout=5, isolation_level=None, check_same_thread=False)
        else:
            os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
            self.raw = sqlite3.connect(path, timeout=5, isolation_level=None, check_same_thread=False)
        self.raw.row_factory = sqlite3.Row

    def exec(self, sql: str) -> None:
        """Run one or more statements. Not executescript(): that commits an open transaction first."""
        buf = ''
        for piece in sql.split(';'):
            buf += piece + ';'
            if sqlite3.complete_statement(buf):
                if buf.strip(' \t\r\n;'):
                    self.raw.execute(buf)
                buf = ''
        if buf.strip(' \t\r\n;'):
            self.raw.execute(buf.rstrip(';'))

    def run(self, sql: str, *params: Any) -> None:
        self.raw.execute(sql, _bind(params))

    def get(self, sql: str, *params: Any) -> Optional[Row]:
        r = self.raw.execute(sql, _bind(params)).fetchone()
        return dict(r) if r is not None else None

    def all(self, sql: str, *params: Any) -> List[Row]:
        return [dict(r) for r in self.raw.execute(sql, _bind(params)).fetchall()]

    def transaction(self, fn: Callable[[], T]) -> T:
        """Run `fn` as one transaction: one disk sync for all its writes instead of one per statement."""
        self.raw.execute('BEGIN')
        try:
            out = fn()
            self.raw.execute('COMMIT')
            return out
        except BaseException:
            try:
                self.raw.execute('ROLLBACK')
            except sqlite3.Error:
                pass   # nothing to roll back
            raise

    def columns(self, table: str) -> Set[str]:
        """Column names of a table (empty when the table doesn't exist)."""
        return {str(r['name']) for r in self.all(f'PRAGMA table_info({table})')}

    def tables(self) -> Set[str]:
        return {str(r['name']) for r in self.all("SELECT name FROM sqlite_master WHERE type='table'")}

    def close(self) -> None:
        try:
            self.raw.close()
        except Exception:
            pass   # already closed

    def __enter__(self) -> 'Db':
        return self

    def __exit__(self, *exc) -> None:
        self.close()


def with_db(path: str, fn: Callable[[Db], T], read_only: bool = False) -> T:
    """Open, run `fn`, always close."""
    db = Db(path, read_only=read_only)
    try:
        return fn(db)
    finally:
        db.close()


@contextmanager
def opened(path: str, read_only: bool = False) -> Iterator[Db]:
    db = Db(path, read_only=read_only)
    try:
        yield db
    finally:
        db.close()
