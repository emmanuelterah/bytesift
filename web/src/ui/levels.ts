/**
 * How the seven log levels the engine stores look. Levels arrive as the
 * engine's names: trace, debug, info, warn, error, fatal, other. Only warn,
 * error and fatal get a colour; the rest stay neutral, so colour means trouble.
 * Each level also has a word, so colour is never the only difference. Classes
 * are written out in full so the build keeps them.
 */
const LEVELS: Record<string, { name: string; bar: string; text: string }> = {
  trace: { name: "Trace", bar: "bg-level-quiet", text: "text-ink-3" },
  debug: { name: "Debug", bar: "bg-level-quiet", text: "text-ink-3" },
  info: { name: "Info", bar: "bg-level-info", text: "text-ink-3" },
  warn: { name: "Warn", bar: "bg-warn", text: "text-warn" },
  error: { name: "Error", bar: "bg-error", text: "text-error" },
  fatal: { name: "Fatal", bar: "bg-fatal", text: "text-fatal font-medium" },
  other: { name: "Other", bar: "bg-level-quiet", text: "text-ink-3" },
};

/** The gutter bar's class for `level`; transparent when there is none. */
export const levelClass = (level: string | null | undefined): string =>
  (level && LEVELS[level]?.bar) || "bg-transparent";

/** The level as a word, and the class its word is set in. */
export const levelWord = (level: string | null | undefined): { name: string; text: string } =>
  (level && LEVELS[level]) || { name: "", text: "" };
