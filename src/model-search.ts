/** Fuzzy model search built on Pi's public fuzzy matcher. */
import { fuzzyFilter } from "@earendil-works/pi-tui";

export interface ModelSearchItem {
  provider: string;
  id: string;
  alias?: string;
  name?: string;
  label?: string;
  rank?: number;
}

const RANK_SEARCH_PENALTY = 5;

export function modelSearchText(item: ModelSearchItem) {
  const { provider, id } = item;
  const alias = item.alias ? ` ${item.alias}` : "";
  const name = item.name?.trim();
  const label = item.label?.trim();
  return `${provider} ${provider}/${id} ${provider} ${id}${alias}${name ? ` ${name}` : ""}${label ? ` ${label}` : ""}`;
}

export function modelSearchPenalty(item: { rank?: number }) {
  return (item.rank ?? 0) * RANK_SEARCH_PENALTY;
}

export function fuzzySearch<T>(
  items: readonly T[],
  query: string,
  text: (item: T) => string,
  penalty?: (item: T) => number,
) {
  return fuzzyFilter([...items], query, text, penalty);
}
