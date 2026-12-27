# Usage and quota

[Contract index](../SPEC.md) · [Architecture](README.md)

The [footer](terminal.md#footer) estimates how quickly text arrives. It
doesn’t measure how many tokens the provider charged or how much of a plan
remains.

`/usage` separates last root turn, committed session tokens and provider quota.
Durable’s ledger counts reviewer usage once. Token counts aren’t a bill.
Never substitute zero or a previous provider’s quota for unavailable data.

## Provider checks

Wu can check quota in the background without making an inference request.
For `openai` with ChatGPT OAuth, shared-plan quota also needs a separate
Codex login for the same account and workspace. The companion endpoint must
match Pi’s OpenAI registration. Only the Codex credential goes to that
endpoint. Working inference alone doesn’t guarantee quota data. API-key
billing doesn’t show ChatGPT subscription quota.

- The footer normally shows the most-used unexpired window. `/usage` keeps
  the full breakdown with reset dates when available.
- OpenAI and Codex countdowns keep minutes below three hours. From three to
  under 24 hours, round to the nearest hour. From 24 hours, round to the
  nearest day. Round ties up. Use `2d` in the footer and `2 days` beside the
  exact reset time in `/usage`.
- OpenCode Go requires the official `opencode.ai` origin and the selected
  model’s Pi credential. Never forward proxy credentials. Require all three
  windows and valid ISO 8601 calendar timestamps. Other providers use their
  own timestamp rules.
- Show active Go windows in rolling, weekly, monthly order with percentage
  and countdown, not window size. If they won’t fit, keep the most-used
  complete window or omit quota. Never add a footer row for it.

**Example:** A review child uses tokens in the same session. Adding its usage
to the session total a second time would overcount it.

---

**Source:** [plan-usage](../src/plan-usage.ts) · [radius-usage](../src/radius-usage.ts) · [transcript](../src/transcript.ts)

**Tests:** [usage-accounting](../tests/usage-accounting.test.ts) · [provider-usage](../tests/provider-usage.test.ts) · [radius-usage](../tests/radius-usage.test.ts)
