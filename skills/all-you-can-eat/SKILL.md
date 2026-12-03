---
name: all-you-can-eat
description: >-
  Plan fit: sets the user's recorded Claude Code spend (priced at API rates) against pay-as-you-go and each subscription
  (Pro, Max 5x, Max 20x), says whether their plan pays for itself or whether another would cost less, and shows the
  heaviest 5-hour stretch and week that usage limits bite on. On Enterprise or pay-as-you-go it suggests a monthly
  spend cap in the user's currency. Use when asked "am I on the right plan", "should I get Max", "is Pro worth it",
  "subscription or API", "would a subscription be cheaper", "am I overpaying", "what spend cap should I set",
  "what limit should I ask my admin for", or "all-you-can-eat".
argument-hint: "[--plan api|pro|max5|max20|enterprise]"
---

# all-you-can-eat: are you on the right plan?

till prices every session at API rates, whichever way the user pays, so the ledger already holds the pay-as-you-go price of their real work. You compare it with the plans, from the script's numbers only.

## 1. Measure

Ask which plan they are on if you don't know (pay-as-you-go `api`, `pro`, `max5`, `max20`, `enterprise`), then:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" allyoucaneat.ts --plan <plan> --json
```

- `--months 6` for a longer view; `--headroom 10` for a tighter cap (default 25% over the busiest month). Read-only.
- If `CLAUDE_PLUGIN_ROOT` is empty: `find ~/.claude/plugins ./ -name allyoucaneat.ts -path "*agentarium*" 2>/dev/null | head -1`.

## 2. Reply format

1. **Headline**: `typical_usd` a month and its `basis`; `verdict` in plain words.
2. **Options**: each plan's monthly cost against pay-as-you-go (`options`).
3. **Advice** from `advice`, with `peak_5h_usd` and `peak_week_usd` as the reason limits may matter.
4. **Spend cap** on `enterprise` or `api`: `spend_cap.amount` in `spend_cap.currency`, and why (`busiest_month_usd` plus `headroom_pct`). When `verdict` is `spend_cap`, lead with it and skip the subscriptions: on Enterprise they aren't the user's choice. Say that till only sees Claude Code on this machine.

Always say that prices and limits change and are on claude.com/pricing, and that a subscription below their spend is a candidate, not a promise. If `empty` or `too_early`, say how long to wait. Never change the user's plan or billing.
