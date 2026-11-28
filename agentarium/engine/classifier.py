"""Work classifier: is a session OPEX (running/observing the estate) or CAPEX (building)?

OPEX  = insights, logs, metrics, Grafana, incidents, troubleshooting live systems.
CAPEX = generating, changing, refactoring or testing code.

One implementation for every platform. Input is platform-neutral SessionEvidence.
Tune the pattern lists below to your estate.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Pattern, Tuple

from .evidence import TOOL_CODE_EDIT, TOOL_SHELL, TOOL_SKILL, Prompt, SessionEvidence, ToolCall
from .outcomes import bare_command, classify_command

LABELS = ('opex', 'capex', 'mixed', 'unknown')

# (pattern, weight); patterns run against the lower-cased text after clean() has removed
# machine-generated blocks and the false friends below. Each pattern counts once per text.
OPEX_PATTERNS: List[Tuple[str, int]] = [
    # observability and incident tooling
    (r'\bgrafana\b|\bloki\b|\bprometheus\b|\bkibana\b|\bsplunk\b|\bdatadog\b|\bapp ?insights\b|\bcloudwatch\b|'
     r'\bnew ?relic\b|\bhoneycomb\b|\bdynatrace\b|\bpagerduty\b|\bopsgenie\b|\bjaeger\b|\blog analytics\b|'
     r'\bazure monitor\b|\bstackdriver\b|\bsentry\b|\bstatuspage\b', 3),
    (r'\bpromql\b|\blogql\b|\bkql\b|\btraceql\b', 4),
    (r'\bdashboards?\b', 2), (r'\bmetrics?\b', 2), (r'\blogs\b|\blog (file|line|entr|stream|output)\w*', 2),
    (r'\btraces\b|\bspans?\b|\bdistributed trac', 2),
    (r'\binsights?\b', 2), (r'\balerts?\b|\bincidents?\b|\bon-?call\b|\bpost-?mortem\b|\bpaged?\b(?! (component|layout|title|header))', 2),
    (r'\blatency\b|\bp9[59]\b|\berror rate\b|\bthroughput\b|\bslos?\b|\bslis?\b|\bslas?\b|\buptime\b|\bburn rate\b|'
     r'\bdowntime\b|\boutages?\b|\bavailability\b|\berror budget\b|\b(hit|miss|error) (rate|ratio)s?\b|\berror counts?\b|'
     r'\b[45]\d\ds\b|\b[45]xx\b|\btimeouts\b', 2),
    (r'\bare we (seeing|getting|hitting)\b|\bis (it|this|that) (still )?(failing|up|down|healthy)\b|\bstatus of\b|\bhealth ?checks?\b|'
     r'\b(close to|hitting|near) (the |its |our )?(limit|quota|capacity)\b|\bovernight\b|\bwhat changed\b', 2),
    # a live environment, not a codebase
    (r'\b(in |on |to |from )?(prod|production|staging|live)( env\w*| cluster| servers?| nodes?| db| database)?\b(?! ready)', 2),
    (r'\b(site|service|api|app|server|database|db) (is|was|went|are) (down|unreachable|slow|flapping)\b|\bis it down\b', 3),
    (r'\bpods?\b|\bnodes\b|\bcluster\b|\breplicas?\b|\bcrashloop\w*|\boom\s?kill\w*|\bevicted\b|\bhpa\b', 2),
    (r'\bcpu\b|\bmemory (usage|pressure)\b|\bdisk (usage|space|full)\b|\bload balancer\b|\bqueue (depth|backlog|lag)\b|'
     r'\bbacklog is\b|\bconsumer lag\b|\bthrottl\w+|\b5xx\b|\b50[0-4]s\b|\bcron ?jobs?\b|\bbatch jobs?\b|\bnightly (job|run|batch)\b|\btls cert\w*|\bcertificates?\b', 2),
    # operating it: run-book verbs
    (r'\b(restart|reboot|scale (up |down |out |in )?(the )?\w+|roll ?back|rollback|redeploy|fail ?over|rotate|drain|cordon|'
     r'purge (the )?cache|flush (the )?cache|bounce)\b', 3),
    # questions about what happened / what the numbers are
    (r'\bwhy (is|was|did|are|were|has|have)\b|\bwhat (caused|happened|is going on|is our|was our)\b|\binvestigat\w+|'
     r'\bdiagnos\w+|\btroubleshoot\w*|\broot cause\b|\btriage\b', 2),
    (r'\bhow (many|much|often)\b|\bwhich (pods?|nodes?|users?|endpoints?|customers?|services?|hosts?)\b|\bsigned up\b|\btraffic\b|'
     r'\bspend\b|\bspent\b|\bbill(ing)?\b|\brevenue\b|\bconversion\b|\bkpis?\b|\busage\b|\bsummari[sz]e\b|\breport on\b', 2),
    (r'\b(last|past) (night|hour|\d+ ?(h|hours?|m|mins?|minutes?|days?)|24h|week|month|weekend)\b|\byesterday\b|\btoday\b|\bright now\b|'
     r'\bthis (morning|week|month)\b|\bsince \d|\bat \d{1,2} ?(am|pm)\b|\bover the weekend\b', 1),
    (r'\b(check|look at|show me|pull|find|grep|search|query|tail)\b.{0,40}\b(logs|metrics|dashboards?|alerts?|errors?|usage|grafana|datadog|cloudwatch)\b', 2),
    (r'\bkubectl (logs|top|describe|get|rollout|scale|events)\b|\bjournalctl\b|\bdocker logs\b', 2),
    (r'\bquer(y|ies)\b', 1),
    (r'\b(write|build|give me|run|create)\b.{0,25}\bquer(y|ies)\b', 3),   # an ad-hoc query is asking, not building
]
CAPEX_PATTERNS: List[Tuple[str, int]] = [
    # building something
    (r'\b(implement|build|create|write|generate|scaffold|add|develop|introduce|instrument|wire( up)?|set up|setup|support)\b.{0,40}'
     r'\b(function|class|method|module|endpoint|api|component|service|script|feature|tests?|specs?|migration|schema|cli|'
     r'app|page|hook|library|flag|option|field|column|button|form|modal|dialog|table|pagination|retr(y|ies)|handler|'
     r'validation|types?|interface|route|middleware|workflow|pipeline|action|module|plugin|command|logging|metrics|tracing|'
     r'telemetry|cach(e|ing)|support|dark mode|readme|docs|config|spinner|dropdown|sorting|filter\w*)\b', 4),
    # imperative change requests: the verb that opens a sentence or follows "can you / please"
    (r'(^|[.!?\n]\s*|\b(can|could|would) you (please )?|\bplease\s+|\bpls\s+|\band then\s+|\bnow\s+)'
     r'(add|implement|build|create|write|refactor|rename|remove|delete|extract|convert|make|update|change|bump|upgrade|move|'
     r'replace|wire|port|clean ?up|fix|generate|scaffold|split|merge|inline|simplify|optimi[sz]e|document|migrate|'
     r'rewrite|introduce|instrument|commit|push|review)\b', 3),
    (r'\brefactor\w*|\brewrite\b|\bport (this|it|to)\b|\bmigrate (this|the|it|to)\b|\bconvert (this|the|it)\b', 3),
    # something in the code is broken
    (r"\bfix(es|ed|ing)?\b|\bbugs?\b|\bbroken\b|\bregression\b|\bcrash(es|ed|ing)?\b|\bdoesn'?t work\b|\bnot working\b|"
     r'\b(test|tests|build|compile|compilation|lint|ci|typecheck)\b.{0,20}\b(fail\w*|break\w*|broken|red|error\w*)|'
     r'\bfail\w*.{0,20}\b(tests?|build|compile|lint|ci)\b|\b(type|syntax|compile|build|lint) errors?\b|\bmemory leak\b|'
     r'\bexpected .{1,30} (received|got|but)\b|\bmake (the )?tests? pass\b|\bundefined is not\b|\bnull pointer\b', 3),
    (r'\bunit tests?\b|\bintegration tests?\b|\be2e tests?\b|\bwrite tests\b|\btest coverage\b|\btest (for|the|that)\b', 3),
    # code and its tooling
    (r'\bcode\b|\bcodebase\b|\bsource\b|\brepo\b|\bfunctions?\b|\bclass(es)?\b|\bmethods?\b|\bcomponents?\b|\bmodules?\b|'
     r'\bvariables?\b|\bimports?\b|\bdependenc(y|ies)\b|\bpackages?\b|\blibrar(y|ies)\b|\bhelpers?\b|\butils?\b|'
     r'\bhandlers?\b|\bhooks\b|\bprops?\b|\bstate management\b|\bmigrations?\b|\breadme\b|\bapi routes?\b|'
     r'\bcache (the|this|these|it)\b|\bin redis\b', 2),
    (r'\bpull request\b|\bprs?\b|\bcommits?\b|\bbranch(es)?\b|\brebase\b|\bmerge conflicts?\b|\bmain branch\b|'
     r'\bgithub actions\b|\bci\b|\bpipelines?\b|\blint\w*|\bcompil\w+|\btypecheck\w*', 2),
    (r'\bbuttons?\b|\bheaders?\b|\bfooter\b|\bmodals?\b|\bdialogs?\b|\bforms?\b|\bcss\b|\bstyles?\b|\blayout\b|\bui\b|'
     r'\bdropdowns?\b|\bspinners?\b|\binputs?\b|\bcheckbox\w*|\bmenus?\b|\bclick(s|ed|ing)?\b|\bscroll\w*|'
     r'\bdark mode\b|\bresponsive\b|\bsticky\b|\bfigma\b|\bsettings page\b|\btooltips?\b|\bnavbar\b|\bsidebar\b', 2),
    ('```', 2),
    (r'\b(python|typescript|javascript|golang|rust|java|kotlin|swift|c#|c\+\+|ruby|php|terraform|dockerfile|bicep|'
     r'react|vue|angular|svelte|next\.?js|node|deno|django|flask|fastapi|rails|spring|\.net|tailwind|graphql|sql)\b', 1),
    (r'\b(npm|pnpm|yarn|pip|cargo|gradle|maven|webpack|vite|eslint|prettier|tsc|pytest|jest|vitest|junit|nunit|xunit)\b', 1),
]
# Code-shaped text, checked on the original (case kept): file paths, identifiers, stack frames.
CODE_SHAPE_PATTERNS: List[Tuple[Pattern[str], int]] = [
    (re.compile(r'[\w./-]+\.(tsx?|jsx?|mjs|cjs|py|go|rs|java|kt|cs|rb|php|swift|c|cc|cpp|h|hpp|vue|svelte|scss|css|html|sql|tf|proto|ipynb)\b'), 3),
    (re.compile(r'\b[a-z]+[A-Z][a-zA-Z0-9]*\b|\b[a-z]+_[a-z0-9_]+\(|\b[A-Z][a-z]+[A-Z]\w*(Error|Exception|Component|Service|Controller)\b'), 2),
    (re.compile(r'\b(TypeError|ReferenceError|SyntaxError|RangeError|NullPointerException|NullReferenceException|KeyError|AttributeError|'
                r'ImportError|ModuleNotFoundError|IndexError|ValueError|panic:|Traceback \(most recent call last\))'), 3),
    (re.compile(r'\n\s+at [\w.<>$]+ \(?[^\s)]+:\d+(:\d+)?\)?|File "[^"]+", line \d+'), 3),
]

# Phrases that contain an OPEX word but are about code ("log in", "console.log", "stack trace").
FALSE_FRIENDS: List[Tuple[Pattern[str], str]] = [
    (re.compile(r'\b(log|sign)[ -]?(in|out|on)s?\b|\blog(ged|ging)? (them |users? |people )?(in|out)\b'), ' signin '),
    (re.compile(r'\b(console|logger|logging|log)\.\w+\b|\bgit log\b|\bchange ?logs?\b|\bblog\w*|\bcatalog\w*|\bbacklogs? (item|ticket)s?\b'), ' codeword '),
    (re.compile(r'\bstack ?traces?\b|\bback ?traces?\b|\btraceback\b'), ' stacktrace '),
    (re.compile(r'\balert\(|\balert (dialog|box|component|banner|modal)s?\b'), ' dialog '),
    (re.compile(r'\b(admin|user|analytics)? ?dashboard (page|component|layout|view|ui|screen|route)s?\b'), ' page '),
    (re.compile(r'\bmetrics? (endpoint|exporter|library|lib|package|middleware|handler)s?\b'), ' metrics handler '),
]
# Machine-written blocks that land in the user's turn (hook output, command stdout, reminders).
MACHINE_BLOCKS = re.compile(r'<(system-reminder|local-command-stdout|local-command-stderr|bash-stdout|bash-stderr|bash-input|'
                            r'command-stdout|task-notification|user-prompt-submit-hook)>[\s\S]*?(</\1>|\Z)')


def clean(text: str) -> str:
    t = MACHINE_BLOCKS.sub(' ', text or '').lower()
    for rx, sub in FALSE_FRIENDS:
        t = rx.sub(sub, t)
    return t


TOOL_WEIGHT = 3                 # per code-edit call (CAPEX) or observability/operations call (OPEX)
DEV_COMMAND_WEIGHT = 2          # per test/lint/build/commit/install shell command (CAPEX)
# Tool and MCP-server names (split into words) that point at observing or operating the estate.
OPEX_TOOL_HINT = re.compile(r'(^|[^a-z])(grafana|loki|prometheus|datadog|kibana|splunk|cloudwatch|sentry|pagerduty|'
                            r'opsgenie|newrelic|new_relic|honeycomb|jaeger|tempo|dynatrace|appinsights|applicationinsights|app_insights|'
                            r'loganalytics|log_analytics|kusto|azuremonitor|azure_monitor|elasticsearch|opensearch|statuspage|incident\w*|alerts?|'
                            r'metrics?|logs|query_logs|search_logs|traces|kubernetes|k8s|kubectl|pods?)([^a-z]|$)', re.I)
CAPEX_TOOL_HINT = re.compile(r'pull_?request|create_branch|push_files|create_or_update_file|merge_pull|commit', re.I)
# Shell commands that observe or operate a running system (checked on the command with quoted text removed).
OPS_COMMAND = re.compile(r'\bkubectl\s+(logs|top|describe|get|rollout|scale|events|exec|port-forward|drain|cordon|delete\s+pod)\b|'
                         r'\bjournalctl\b|\bdocker\s+(logs|stats|ps|restart)\b|\bsystemctl\s+(status|restart|reload|stop|start)\b|'
                         r'\baws\s+(logs|cloudwatch|ecs\s+(describe|update-service)|autoscaling)\b|\baz\s+(monitor|webapp\s+(log|restart))\b|'
                         r'\bgcloud\s+(logging|monitoring)\b|\bhelm\s+(rollback|status|history)\b|\blogcli\b|\bpromtool\b|\btail\s+-[fF]\b|'
                         r'\bcurl\b[^|;&]*(prometheus|grafana|loki|:9090|:3100|/metrics|/health)|\b(top|htop|vmstat|iostat|uptime)\s*(\Z|[|;&])', re.I)
DEV_COMMAND = re.compile(r'\b(npm|pnpm|yarn|bun)\s+(i|install|add|ci|run\s+dev|update)\b|\bpip3?\s+install\b|\buv\s+(add|sync)\b|'
                         r'\bpoetry\s+add\b|\bcargo\s+add\b|\bgo\s+(get|mod)\b|\bgit\s+(diff|add|rebase|merge|checkout\s+-b|switch\s+-c|stash|cherry-pick)\b', re.I)

SKILL_WEIGHT = 6                # per distinct skill judged OPEX or CAPEX
SKILL_OPEX = re.compile(r'grafana|loki|prometheus|datadog|kibana|splunk|sentry|observab\w*|monitor\w*|telemetry|'
                        r'\blogs?\b|\blogging\b|metrics?|insights?|incidents?|alerts?|traces?|tracing|dashboards?|'
                        r'\bsre\b|on-?call|postmortem|usage|cost|finops|triage|diagnos\w*|troubleshoot\w*', re.I)
SKILL_CAPEX = re.compile(r'\bcode\b|coding|refactor\w*|\btests?\b|testing|frontend|backend|\bapi\b|scaffold\w*|'
                         r'implement\w*|\bbuild\b|\bcommit\b|\bpr\b|pull-?request|\blint\w*|\bdebug\w*|migrat\w*|'
                         r'feature|component|plugin-authoring|skill-creator|\bdesign\b|\bdocker\w*|terraform|'
                         r'\bsdk\b|\bcli\b|generate|\bdev\b', re.I)
DESC_OPEX = re.compile(r'\banaly[sz]\w*|\binvestigat\w+|\bquer(y|ies)\b|\bmonitor\w*|\bdiagnos\w+|'
                       r'\bobservab\w+|\btelemetry\b|\bkql\b|\bpromql\b|\bsla\b|\bslo\b', re.I)
DESC_CAPEX = re.compile(r'\bnunit\b|\bxunit\b|\bmstest\b|\bjunit\b|\bpytest\b|\bjest\b|\bmocha\b|'
                        r'\bunit tests?\b|\bcreate|\bgenerat\w+|\bimplement\w*|\bscaffold\w*|\brefactor\w*|'
                        r'\bwrite (code|tests?)\b|\.net\b|\bc#|\bapi\b|\bcomponents?\b|\bsource code\b', re.I)

_OPEX = [(re.compile(p), w) for p, w in OPEX_PATTERNS]
_CAPEX = [(re.compile(p), w) for p, w in CAPEX_PATTERNS]


def _count(rx: Pattern[str], text: str) -> int:
    return sum(1 for _ in rx.finditer(text))


def score(text: str) -> Tuple[int, int]:
    t = clean(text)
    o = sum(w for rx, w in _OPEX if rx.search(t))
    c = sum(w for rx, w in _CAPEX if rx.search(t))
    raw = MACHINE_BLOCKS.sub(' ', text or '')
    c += sum(w for rx, w in CODE_SHAPE_PATTERNS if rx.search(raw))
    return o, c


def label_for(o: float, c: float) -> str:
    if o + c == 0:
        return 'unknown'
    hi, lo = max(o, c), min(o, c)
    if lo and lo / hi >= 0.75:
        return 'mixed'
    return 'opex' if o > c else 'capex'


def _skill_keys(name: str) -> Tuple[str, List[str]]:
    n = re.sub(r'^/+', '', (name or '').strip()).lower()
    return n, [n, n.split(':')[-1]]


def _mapped(keys: List[str], skill_map: Optional[Dict[str, str]]) -> Optional[str]:
    for key in keys:
        v = (skill_map or {}).get(key)
        if v in ('opex', 'capex'):
            return v
    return None


def skill_side(name: str, skill_map: Optional[Dict[str, str]] = None) -> Optional[str]:
    """'opex', 'capex' or None from the skill's name alone (user map wins)."""
    n, keys = _skill_keys(name)
    if not n:
        return None
    m = _mapped(keys, skill_map)
    if m:
        return m
    o, c = bool(SKILL_OPEX.search(n)), bool(SKILL_CAPEX.search(n))
    if o and not c:
        return 'opex'
    if c and not o:
        return 'capex'
    return None


def classify_skill(name: str, desc: Optional[str], skill_map: Optional[Dict[str, str]] = None) -> Tuple[Optional[str], str]:
    """-> (side or None, basis). Priority: user map > name + description evidence."""
    _, keys = _skill_keys(name)
    m = _mapped(keys, skill_map)
    if m:
        return m, 'map'
    o = c = 0
    ns = skill_side(name, skill_map)
    if ns == 'opex':
        o += 3
    elif ns == 'capex':
        c += 3
    basis = 'name' if ns else ''
    if desc:
        d_o, d_c = score(desc)
        d_o += 2 * _count(DESC_OPEX, desc)
        d_c += 1 * _count(DESC_CAPEX, desc)
        o += min(d_o, 8)
        c += min(d_c, 8)
        basis = 'name+description' if ns else 'description'
    lab = label_for(o, c)
    return (lab if lab in ('opex', 'capex') else None), basis


def score_tool(call: ToolCall) -> Tuple[int, int]:
    """Evidence from what the session actually did. Arguments are never stored."""
    if call.kind == TOOL_SKILL:
        return 0, 0               # skills are scored once per distinct skill
    if call.kind == TOOL_CODE_EDIT:
        return 0, TOOL_WEIGHT
    if call.kind == TOOL_SHELL:
        return score_command(call.command)
    if OPEX_TOOL_HINT.search(call.name or ''):
        return TOOL_WEIGHT, 0
    if CAPEX_TOOL_HINT.search(call.name or ''):
        return 0, DEV_COMMAND_WEIGHT
    return 0, 0


def score_command(raw: str) -> Tuple[int, int]:
    """A shell command by what it runs, not the words in it: `git log` or `grep "metrics"` is neither side."""
    cmd = bare_command(raw or '')
    if not cmd.strip():
        return 0, 0
    words = cmd.split()
    if OPS_COMMAND.search(cmd) or OPEX_TOOL_HINT.search(words[0] if words else ''):
        return TOOL_WEIGHT, 0
    if classify_command(cmd) or DEV_COMMAND.search(cmd):
        return 0, DEV_COMMAND_WEIGHT
    return 0, 0


@dataclass
class Classification:
    label: str
    opex_score: int
    capex_score: int
    prompt_count: int
    skills: List[str] = field(default_factory=list)
    skill_detail: List[dict] = field(default_factory=list)   # {name, side, basis, description}
    skill_opex: int = 0
    skill_capex: int = 0


def classify(ev: SessionEvidence, skill_map: Optional[Dict[str, str]] = None,
             prompt_scores: Optional[Tuple[int, int, int]] = None) -> Classification:
    """Score a session. prompt_scores=(opex, capex, count) replaces scoring ev.prompts (used when
    prompts were scored one at a time and only their scores were kept)."""
    if prompt_scores:
        o, c, n = prompt_scores
    else:
        o = c = n = 0
        for p in ev.prompts:
            po, pc = score(p.text)
            o += po
            c += pc
            n += 1
    for call in ev.tool_calls:
        to, tc = score_tool(call)
        o += to
        c += tc
    so = sc = 0
    names: List[str] = []
    detail: List[dict] = []
    for sk in ev.skills:
        if sk.name in names:
            continue
        names.append(sk.name)
        side, basis = classify_skill(sk.name, sk.description, skill_map)
        if side == 'opex':
            so += 1
        elif side == 'capex':
            sc += 1
        detail.append({'name': sk.name, 'side': side, 'basis': basis or 'none', 'description': (sk.description or '')[:200]})
    o += so * SKILL_WEIGHT
    c += sc * SKILL_WEIGHT
    return Classification(label=label_for(o, c), opex_score=o, capex_score=c, prompt_count=n, skills=names,
                          skill_detail=detail, skill_opex=so, skill_capex=sc)


def classify_prompt(p: Prompt) -> Tuple[int, int, str]:
    o, c = score(p.text)
    return o, c, label_for(o, c)
