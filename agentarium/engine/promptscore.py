"""Prompt score: how much a prompt is likely to cost to carry out, judged from its text alone.

Five criteria, each worth up to 2 points, for a score out of 10 (one decimal place):

  target   says where to look (a file, a function, a line, the error), so the agent reads
           instead of searching the repo
  done     says what finished looks like (a passing test, an expected result), so there is no
           second round to find out
  scope    one bounded task, not "improve everything" or five asks at once, so the agent
           doesn't wander into work nobody asked for
  lean     no tokens that carry nothing: pleasantries, repeats, a whole log or file pasted
           where a path or the 20 lines that matter would do
  output   asks for the answer it needs (a diff, a short reply) and no more effort than the job
           takes: output costs five times input and is never cached

Plain rules over the text, so the same prompt always gets the same score. Shared by rate-my-prompt
(the script and the skill) and anything else that wants to judge a prompt before it is sent.

A criterion is {key, label, score, max, found, tip}; a rating is {score, max, verdict, chars,
tokens, criteria, tips}.
"""
from __future__ import annotations

import math
import re
from typing import Dict, List, Optional, Pattern, Tuple

from ..util import fmt, js_round, round_to

MAX_PER = 2
LONG_PASTE = 1500      # characters in one fenced block (about 375 tokens) before it counts as a paste
HUGE_PROMPT = 6000     # characters (about 1,500 tokens) before the prompt itself is heavy
ROUTINE_CHARS = 300    # a prompt this short rarely needs "think hard"

LABELS = {'target': 'Points at the code', 'done': 'Says what done looks like', 'scope': 'One bounded task',
          'lean': 'No padding', 'output': 'Asks for lean output'}
TIPS = {
    'target': 'Name the file, function or error ("in `src/auth/login.ts`, `checkToken()`") so the agent reads one file instead of searching for it.',
    'done': 'Say how you will know it worked ("`npm test` passes", "returns 404 for an unknown id") so it stops once, not after a second round.',
    'scope': 'Ask for one thing and fence it ("only this function, leave the tests alone"). Split a list of jobs into separate prompts.',
    'lean': 'Drop the pleasantries and repeats, and give a path or the lines that matter instead of pasting a whole file or log.',
    'output': 'Ask for the shape you need ("reply with the diff only", "no summary") and leave out "think hard" for routine work.',
}
TARGET_IN_FILE = ('You named the file: add the function or the error ("`checkToken()` in it", "the TypeError on line 42") '
                  'so the agent goes straight to the lines that matter.')

Rules = List[Tuple[Pattern[str], str]]


def _rules(*pairs) -> Rules:
    return [(re.compile(p, f), what) for p, f, what in pairs]


def _hits(text: str, rules: Rules) -> List[str]:
    return [what for rx, what in rules if rx.search(text)]


def _clamp(v: float) -> float:
    return max(0, min(MAX_PER, v))


PATH = (r'(?:^|[\s`\'"(])(?:\.{0,2}/)?[\w.-]+/[\w./-]*\w|\b[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|swift|c|cc|cpp|'
        r'h|hpp|cs|php|sh|ps1|sql|md|json|ya?ml|toml|html|css|scss|vue|svelte)\b')
TARGET = _rules(
    (PATH, re.I, 'a file path'),
    (r'`[^`\n]{2,60}`|\b[a-z]+[A-Z]\w*\b|\b[a-z]+_[a-z_]+\b|\b\w+\(\)', 0, 'a named symbol'),
    (r'\bline \d+|\blines? \d+\s*[-–]\s*\d+|:\d+\b', re.I, 'a line number'),
    (r'\b\w*(?:Error|Exception)\b|\btraceback\b|\bstack trace\b|\bfails? with\b|\bexit code \d+', re.I, 'the error'),
)
TARGET_WEIGHT = [1.2, 0.6, 0.3, 0.4]

DONE = _rules(
    (r'\bso (?:that|it)\b', re.I, 'the purpose'),
    (r'\b(?:should|must) (?:now |still |then |also |not )?(?:return|be|show|print|pass|work|fail|accept|reject|log|throw|respond|load)', re.I,
     'the expected behaviour'),
    (r'\bexpect(?:ed)?\b|\binstead\b|\bbut (?:got|it|returns?|shows?)\b', re.I, 'expected vs actual'),
    (r'\b(?:tests?|specs?|build|lint|typecheck|ci)\b[^.\n]{0,40}\b(?:pass|passes|green|succeeds?)\b|\buntil\b[^.\n]{0,30}\bpass', re.I,
     'a check that passes'),
    (r'\bdone when\b|\bacceptance\b|\bsuccess (?:is|means)\b|\bmake sure\b|\bverify\b', re.I, 'a finish line'),
)

FENCE = _rules(
    (r'\b(?:only|just)\b[^.\n]{0,40}\b(?:change|touch|edit|fix|update|the)\b|\bnothing else\b', re.I, 'a limit'),
    (r"\b(?:don'?t|do not|never|without) (?:change|touch|edit|modify|refactor|rename|add)\b|\bleave [^.\n]{1,30} (?:alone|as is)\b", re.I,
     'something to leave alone'),
)
SPRAWL = _rules(
    (r'\b(?:the )?(?:whole|entire) (?:codebase|repo(?:sitory)?|project|app|code)\b|\beverywhere\b|\ball (?:the )?files\b', re.I, 'the whole codebase'),
    (r'\b(?:improve|clean ?up|tidy|optimi[sz]e|refactor|modernise|modernize)\b(?![^.\n]{0,40}\b(?:in|of) [\w./-]+\.\w+)', re.I, 'an open-ended verb'),
    (r'\b(?:make it|make this) (?:better|nicer|good|cleaner)\b|\bany (?:issues|problems|bugs)\b|\bfix (?:all|everything)\b|\beverything\b', re.I,
     'no end point'),
)
ALSO = re.compile(r"\b(?:and also|also|additionally|as well as|on top of that|while you'?re at it|another thing)\b", re.I)

FILLER = _rules(
    (r'\b(?:please|kindly)\b', re.I, 'please'),
    (r"\b(?:could|would|can) you (?:please )?(?:possibly )?\b|\bwould you mind\b|\bi was wondering\b|\bif (?:it'?s )?possible\b", re.I,
     'a polite wind-up'),
    (r'\bthanks?(?: you)?(?: (?:so much|in advance|a lot))?\b|\bcheers\b|\bmuch appreciated\b', re.I, 'thanks'),
    (r"\b(?:hi|hello|hey)\b[ ,!]|\bi hope\b|\bbasically\b|\bi think maybe\b|\bjust wanted to\b|\bif you don'?t mind\b", re.I, 'small talk'),
)

TERSE = _rules(
    (r'\b(?:brief(?:ly)?|concise(?:ly)?|short (?:answer|reply)|keep it short|one (?:line|sentence|word)|in (?:a few|\d+) (?:words|lines|sentences)|tl;?dr)\b',
     re.I, 'a short reply'),
    (r'\b(?:diff|patch) only\b|\bonly (?:the|a) (?:diff|patch|code|answer|changed lines)\b|\bjust (?:the|a) (?:diff|patch|code|answer|fix|number|name)\b',
     re.I, 'only the part needed'),
    (r"\bno (?:summary|recap|explanation|preamble|commentary)\b|\bdon'?t (?:explain|summari[sz]e|recap)\b|\bskip the (?:explanation|summary)\b",
     re.I, 'no recap'),
)
VERBOSE = _rules(
    (r'\bexplain (?:in (?:great |full )?detail|everything|thoroughly|step by step)\b|\bwalk me through\b|\bin (?:great|full|as much) detail\b|'
     r'\bdetailed (?:explanation|breakdown|summary)\b', re.I, 'a long explanation'),
    (r'\b(?:the |a )?(?:full|whole|entire|complete) (?:file|listing|code|source|script)\b|\brewrite (?:the )?(?:whole|entire)\b', re.I,
     'the whole file back'),
    (r'\bsummari[sz]e (?:everything|all|what you (?:did|changed))\b|\bat the end,? (?:summari[sz]e|recap|list)\b', re.I, 'a recap'),
)
EFFORT = re.compile(r'\b(?:ultrathink|megathink|think (?:really |very )?hard(?:er)?|think deeply|think step by step)\b', re.I)


def _finish(key: str, raw: float, found: List[str], tip: Optional[str] = None) -> Dict:
    score = round_to(_clamp(raw), 1)
    return {'key': key, 'label': LABELS[key], 'score': score, 'max': MAX_PER, 'found': found,
            'tip': (tip or TIPS[key]) if score < 1.5 else None}


def _target(text: str) -> Dict:
    found = [(what, TARGET_WEIGHT[i]) for i, (rx, what) in enumerate(TARGET) if rx.search(text)]
    # a named file already saves the search: the next saving is the place in it
    tip = TARGET_IN_FILE if any(what == 'a file path' for what, _ in found) else None
    return _finish('target', 0.2 + sum(w for _, w in found), [what for what, _ in found], tip)


def _done(text: str) -> Dict:
    found = _hits(text, DONE)
    # a plain question has its own finish line: the answer
    question = bool(re.search(r'\?\s*$', text.strip())) and len(text) < 600
    score = (1.6 if question else 0.2) + len(found) * 0.7
    return _finish('done', score, (['a question to answer'] + found) if question else found)


def _scope(text: str) -> Dict:
    fences = _hits(text, FENCE)
    sprawl = _hits(text, SPRAWL)
    also = len(ALSO.findall(text))
    items = len(re.findall(r'^\s*(?:\d+[.)]|[-*•])\s+\S', text, re.M))
    score = 1.6 + len(fences) * 0.3 - min(1.2, len(sprawl) * 0.5) - min(0.75, also * 0.25)
    if items > 3:
        score -= min(0.8, (items - 3) * 0.2)
    found = fences + [f'{s} (-)' for s in sprawl]
    if also:
        found.append(f'{also} "also" (-)')
    if items > 3:
        found.append(f'{items} separate items (-)')
    return _finish('scope', score, found)


def _lean(text: str) -> Dict:
    filler = _hits(text, FILLER)
    blocks = [len(m.group(1)) for m in re.finditer(r'```[^\n]*\n([\s\S]*?)```', text)]
    pasted = sum(1 for n in blocks if n > LONG_PASTE)
    sentences = [s.strip().lower() for s in re.split(r'[.!?\n]+', text) if len(s.strip()) > 20]
    repeats = len(sentences) - len(set(sentences))
    score = 2 - min(0.8, len(filler) * 0.2) - min(1.2, pasted * 0.6) - min(0.6, repeats * 0.3)
    if len(text) > HUGE_PROMPT:
        score -= 1 if len(text) > HUGE_PROMPT * 3 else 0.5
    found = [f'{f} (-)' for f in filler]
    if pasted:
        found.append(f'{pasted} long paste{"s" if pasted > 1 else ""} (-)')
    if repeats:
        found.append(f'{repeats} repeated sentence{"s" if repeats > 1 else ""} (-)')
    if len(text) > HUGE_PROMPT:
        found.append(f'about {fmt(js_round(len(text) / 4))} tokens long (-)')
    return _finish('lean', score, found)


def _output(text: str) -> Dict:
    terse = _hits(text, TERSE)
    verbose = _hits(text, VERBOSE)
    effort = bool(EFFORT.search(text)) and len(text) < ROUTINE_CHARS
    score = 1.2 + min(0.8, len(terse) * 0.5) - min(1, len(verbose) * 0.5) - (0.5 if effort else 0)
    found = terse + [f'{v} (-)' for v in verbose]
    if effort:
        found.append('"think hard" on a short task (-)')
    return _finish('output', score, found)


def verdict(score: float) -> str:
    if score >= 8.5:
        return 'lean: little to trim'
    if score >= 6.5:
        return 'good: one or two easy savings'
    if score >= 4.5:
        return 'leaky: the agent will search, guess or over-explain'
    return 'costly: expect extra turns'


def rate(prompt: str) -> Dict:
    """Score a prompt out of 10, at most one decimal place."""
    text = prompt.strip()
    criteria = [_target(text), _done(text), _scope(text), _lean(text), _output(text)]
    score = round_to(sum(c['score'] for c in criteria), 1)
    tips = [c['tip'] for c in sorted((c for c in criteria if c['tip']), key=lambda c: c['score'])]
    return {'score': score, 'max': 5 * MAX_PER, 'verdict': verdict(score), 'chars': len(text), 'tokens': math.ceil(len(text) / 4),
            'criteria': criteria, 'tips': tips}
