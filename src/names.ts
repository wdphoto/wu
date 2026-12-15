// Only alias named families. A dated snapshot or specialized variant is
// never a candidate for a general-purpose default.
export function shortName(id: string) {
  return /^gpt-\d+(?:\.\d+)*-(luna|sol|astra|terra|cyber)$/.exec(id)?.[1] ?? id;
}

const numeric = new Intl.Collator("en", { numeric: true });
function generation(id: string) {
  return id.split("-")[1] ?? "";
}

export function modelChoices(ids: readonly string[]) {
  const choices = new Map<string, string>();
  for (const id of ids) {
    const name = shortName(id);
    const prior = choices.get(name);
    // Exact catalog IDs always win, including a future unversioned ID.
    if (
      !prior ||
      name === id ||
      (prior !== name && numeric.compare(generation(id), generation(prior)) > 0)
    )
      choices.set(name, id);
  }
  return choices;
}
