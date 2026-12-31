function field(value: unknown, name: string): unknown {
  return value && typeof value === "object" && name in value ? Reflect.get(value, name) : undefined;
}

// The Rex viewer reads raw records; the transcript reads typed Durable
// entries. Interpret truncation the same way without sharing either renderer.
export function limitedReviewCall(result: unknown, codes: readonly unknown[]) {
  if (
    field(field(result, "details"), "truncated") === true ||
    codes.some((code) => code === "truncated" || code === "review_skill_truncated")
  )
    return true;
  if (field(result, "toolName") !== "diff" || field(result, "isError")) return false;
  // Only a diff inventory carries its partial flag in the returned JSON.
  const content = field(result, "content");
  const first: unknown = Array.isArray(content) ? content[0] : undefined;
  const text = field(first, "type") === "text" ? field(first, "text") : content;
  if (typeof text !== "string" || !text.startsWith("{")) return false;
  try {
    const inventory: unknown = JSON.parse(text);
    return Array.isArray(field(inventory, "files")) && field(inventory, "truncated") === true;
  } catch {
    return false;
  }
}
