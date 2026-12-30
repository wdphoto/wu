/** Read Durable's conversation window without opening or controlling a session. */
import {
  defineEntry,
  type ConversationView,
  type LiveState,
  type SubmissionId,
  type TranscriptView,
} from "@earendil-works/pi-durable";

type WithdrawnData = {
  seq: number;
  id: SubmissionId;
  text: string;
  reason: string;
  detail: string;
};
export type WithdrawnPrompt = {
  seq: number;
  id: SubmissionId;
  text: string;
  reason: string;
  detail?: string;
};
type DismissedData = { ids: number[] };
export const WithdrawnEntry = defineEntry<WithdrawnData>("wu.withdrawn");
export const DismissedEntry = defineEntry<DismissedData>("wu.dismissed");

export const withdrawn = (view: Pick<TranscriptView, "items">): WithdrawnPrompt[] => {
  const dismissed = new Set<number>();
  for (const item of view.items) {
    if (item.kind !== "entry" || !DismissedEntry.is(item.entry)) continue;
    const data = item.entry.data;
    if (Array.isArray(data.ids))
      for (const id of data.ids) if (typeof id === "number") dismissed.add(id);
  }
  const prompts: WithdrawnPrompt[] = [];
  for (const item of view.items) {
    if (item.kind !== "entry" || !WithdrawnEntry.is(item.entry)) continue;
    const data = item.entry.data;
    if (dismissed.has(data.id)) continue;
    prompts.push({
      seq: data.seq,
      id: data.id,
      text: data.text,
      reason: data.reason,
      ...(data.detail ? { detail: data.detail } : {}),
    });
  }
  return prompts.sort((a, b) => a.seq - b.seq);
};

export const live = (view: Pick<ConversationView, "docs">): LiveState => view.docs["pi.live"] ?? {};

export function hasQueuedWrite(inbox: unknown) {
  return (
    !!inbox &&
    typeof inbox === "object" &&
    "items" in inbox &&
    Array.isArray(inbox.items) &&
    inbox.items.some((item) => item?.mode === "write")
  );
}

export function textOf(parts: readonly { type: string; text?: string }[] | string) {
  return typeof parts === "string"
    ? parts
    : parts
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("");
}
