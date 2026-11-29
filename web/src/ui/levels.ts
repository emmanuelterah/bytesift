/**
 * Colours for the seven log levels the engine stores, as Tailwind classes
 * written out in full so the build keeps them. Levels arrive as the engine's
 * names: trace, debug, info, warn, error, fatal, other.
 */
const LEVEL_CLASSES: Record<string, string> = {
  trace: "bg-zinc-700",
  debug: "bg-zinc-500",
  info: "bg-emerald-600",
  warn: "bg-amber-500",
  error: "bg-red-500",
  fatal: "bg-fuchsia-500",
  other: "bg-sky-700",
};

/** The gutter class for `level`; transparent when there is none. */
export const levelClass = (level: string | null | undefined): string =>
  (level && LEVEL_CLASSES[level]) || "bg-transparent";
