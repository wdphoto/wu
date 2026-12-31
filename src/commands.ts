import { reviewCommand } from "./review-command.js";

const coreDescriptions = {
  "/context": "Explain context estimate",
  "/copy": "Copy last answer",
  "/compact": "Summarize context",
  "/continue": "Resume interrupted work",
  "/dismiss": undefined,
  "/earlier": "Load older messages",
  "/fold": "Toggle one tool result by number",
  "/help": "Show commands",
  "/hotkeys": "Show keys",
  "/instructions": "Show project instructions",
  "/mcp": undefined,
  "/model": "Choose model",
  "/more": "Page tool output",
  "/new": "Start a session",
  "/quit": "Exit Wu",
  "/reload": undefined,
  "/restore": undefined,
  "/resume": "Choose session",
  "/session": "Show session details",
  "/shell": undefined,
  "/theme": "Choose dark, light or terminal",
  "/thinking": "Set thinking level",
  "/usage": "Last turn tokens",
};

// Check the actual key before merging; an object literal would silently
// overwrite a core entry. Preserve the compact menu's existing order.
export function commandDescriptions(name: string) {
  if (Object.hasOwn(coreDescriptions, name) || name.startsWith("/skill:"))
    throw Error(`command ${name} claimed by both core and review`);
  const entries: [string, string | undefined][] = Object.entries(coreDescriptions);
  entries.splice(
    entries.findIndex(([key]) => key === "/session"),
    0,
    [name, reviewCommand.description],
  );
  return Object.fromEntries(entries);
}
const descriptions = commandDescriptions(reviewCommand.name);

/** Command tokens that a user template may not replace. */
export function reservedCommand(name: string) {
  return name.startsWith("skill:") || Object.hasOwn(descriptions, "/" + name);
}

export type CommandChoice = { value: string; label?: string };

// Some commands are listed in /help without appearing in the compact menu.
const commands = Object.entries(descriptions).map(([value, description]) => ({
  value,
  label: description && `${value}  ${description}`,
}));

export function commandName(text: string) {
  const [name] = text.split(/\s+/, 1);
  return name && Object.hasOwn(descriptions, name) ? name : undefined;
}

export const commandChoices: readonly CommandChoice[] = commands;

export function commandMatches(text: string, choices: readonly CommandChoice[] = commands) {
  const prefix = text.trimStart();
  if (!/^\/[^/\s]*$/.test(prefix)) return undefined;
  const matches = choices.filter((item) => item.value.startsWith(prefix));
  if (!matches.length) return undefined;
  const items = matches.flatMap(({ value, label }) =>
    value !== prefix && label !== undefined ? [{ value, label }] : [],
  );
  return { prefix, items };
}
