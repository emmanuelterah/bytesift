import type { JSX } from "solid-js";

/**
 * The few icons the app needs, drawn on one 16-unit grid with one stroke
 * weight. They take the text colour, and are hidden from screen readers:
 * the control around each one carries the name.
 */
function Icon(props: { children: JSX.Element; class?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      class={`size-4 shrink-0 ${props.class ?? ""}`}
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      {props.children}
    </svg>
  );
}

/** A magnifying glass. */
export const SearchIcon = (props: { class?: string }) => (
  <Icon class={props.class}>
    <circle cx="7" cy="7" r="4.25" />
    <path d="M10.25 10.25 13.5 13.5" />
  </Icon>
);

/** A sun, for the light appearance. */
export const SunIcon = (props: { class?: string }) => (
  <Icon class={props.class}>
    <circle cx="8" cy="8" r="2.75" />
    <path d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5" />
    <path d="M3.6 3.6l1.05 1.05M11.35 11.35l1.05 1.05M3.6 12.4l1.05-1.05M11.35 4.65l1.05-1.05" />
  </Icon>
);

/** A crescent moon, for the dark appearance. */
export const MoonIcon = (props: { class?: string }) => (
  <Icon class={props.class}>
    <path d="M13.25 9.6A5.5 5.5 0 1 1 6.4 2.75a4.25 4.25 0 0 0 6.85 6.85Z" />
  </Icon>
);

/** A half-filled circle, for following the system's appearance. */
export const AutoIcon = (props: { class?: string }) => (
  <Icon class={props.class}>
    <circle cx="8" cy="8" r="5.75" />
    <path d="M8 2.25v11.5A5.75 5.75 0 0 0 8 2.25Z" fill="currentColor" stroke="none" />
  </Icon>
);

/** A cross, for closing. */
export const CloseIcon = (props: { class?: string }) => (
  <Icon class={props.class}>
    <path d="M4 4l8 8M12 4l-8 8" />
  </Icon>
);

/** A page with a folded corner, for opening a file. */
export const FileIcon = (props: { class?: string }) => (
  <Icon class={props.class}>
    <path d="M4 1.75h5.25L12.5 5v9.25H4Z" />
    <path d="M9 1.75V5.25h3.5" />
  </Icon>
);
