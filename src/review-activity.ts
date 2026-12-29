import type { ViewerRow } from "./review-watch.js";

type Call = NonNullable<ViewerRow["call"]>;
type Item = { verdict?: string; text: string; key?: string; call?: Call };

// The same call can appear twice. Its output and raw JSON must fold independently.
export function reviewActivity(rows: readonly ViewerRow[], opened: ReadonlySet<string>) {
  const items: Item[] = [];
  const history: Item[] = [];
  const groups: { action: string; members: Item[] }[] = [];
  let failed = 0,
    truncated = 0;
  for (const row of rows) {
    const { call, text } = row;
    if (call) {
      const item = { text, key: call.key, call };
      history.push({ ...item, key: `history:${call.key}` });
      if (call.failed) failed++;
      if (call.truncated) truncated++;
      const last = groups.at(-1);
      if (call.action && last?.action === call.action) last.members.push(item);
      else groups.push({ action: call.action ?? text, members: [item] });
      continue;
    }
    if (!row.stats || !history.length) {
      items.push({ text, verdict: row.verdict });
      continue;
    }
    for (const { action, members } of groups.slice(-3)) {
      const first = members[0];
      if (!first) continue;
      if (members.length === 1) {
        items.push(first);
        continue;
      }
      const key = `group:${first.key}`;
      items.push({ key, text: `${action} ×${members.length}` });
      if (opened.has(key)) items.push(...members);
    }
    const warnings = [failed && `${failed} failed`, truncated && `${truncated} truncated`].filter(
      Boolean,
    );
    if (warnings.length) items.push({ text: warnings.join(" · ") });
    items.push({ key: "history", text });
    if (opened.has("history")) items.push(...history);
  }
  return items;
}
