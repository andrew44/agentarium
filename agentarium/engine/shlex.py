"""POSIX shell word splitting (no comments). Inside double quotes a backslash escapes \\ " $ ` and a
newline, as a POSIX shell does."""
from __future__ import annotations

from typing import List


class ShlexError(ValueError):
    pass


def shlex_split(s: str) -> List[str]:
    words: List[str] = []
    word = ''
    in_word = False
    i = 0
    n = len(s)
    while i < n:
        ch = s[i]
        if ch == "'":
            end = s.find("'", i + 1)
            if end < 0:
                raise ShlexError('No closing quotation')
            word += s[i + 1:end]
            in_word = True
            i = end + 1
        elif ch == '"':
            i += 1
            while True:
                if i >= n:
                    raise ShlexError('No closing quotation')
                c = s[i]
                if c == '"':
                    break
                if c == '\\' and i + 1 < n and s[i + 1] in '\\"$`\n':
                    word += s[i + 1]
                    i += 2
                    continue
                word += c
                i += 1
            in_word = True
            i += 1
        elif ch == '\\':
            if i + 1 >= n:
                raise ShlexError('No escaped character')
            word += s[i + 1]
            in_word = True
            i += 2
        elif ch.isspace():
            if in_word:
                words.append(word)
            word = ''
            in_word = False
            i += 1
        else:
            word += ch
            in_word = True
            i += 1
    if in_word:
        words.append(word)
    return words
