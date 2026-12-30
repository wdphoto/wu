// Interpret a successful tool result. The host keeps the row, failure status,
// diagnostic text and page budget. No execution or session handles cross here.
export type PresentResult = (result: {
  details: unknown;
  codes: readonly string[];
}) =>
  | { kind: "summary"; text: string; incomplete?: true }
  | { kind: "diff"; text: string; added: number; removed: number; firstChangedLine?: number }
  | undefined;

export interface ResultView {
  tool: string;
  present: PresentResult;
}
export type ResultViews = (tool: string) => PresentResult | undefined;
