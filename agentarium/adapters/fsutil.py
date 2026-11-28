"""Small filesystem helpers the adapters share (no platform logic here)."""
from __future__ import annotations

import os
from typing import Callable, List


def is_file(p: str) -> bool:
    return os.path.isfile(p)


def is_dir(p: str) -> bool:
    return os.path.isdir(p)


def find_files(folder: str, match: Callable[[str], bool], limit: float = float('inf')) -> List[str]:
    """Every file under `folder` (recursively) whose path, relative to `folder`, satisfies `match`."""
    out: List[str] = []
    if not os.path.isdir(folder):
        return out
    for root, _dirs, files in os.walk(folder):
        for f in files:
            if len(out) >= limit:
                return out
            full = os.path.join(root, f)
            rel = os.path.relpath(full, folder).replace('\\', '/')
            if match(rel) and os.path.isfile(full):
                out.append(full)
    return out
