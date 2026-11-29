import { createSignal, type JSX, onCleanup, Show } from "solid-js";

/**
 * A button that opens a floating panel below it. The panel closes on Escape,
 * on a click outside it, or when `close` is called from its content; focus
 * then returns to the button.
 */
export default function Popover(props: {
  /** The button's content. */
  label: JSX.Element;
  /** The button's accessible name, when its content isn't enough. */
  title?: string;
  disabled?: boolean;
  /** Tailwind width class for the panel, such as `w-96`. */
  width: string;
  /** Called with a function that closes the panel. */
  children: (close: () => void) => JSX.Element;
  onOpen?: () => void;
}) {
  const [open, setOpen] = createSignal(false);
  let wrapper!: HTMLDivElement;
  let button!: HTMLButtonElement;

  const close = () => {
    setOpen(false);
    button.focus();
  };
  const onDocumentDown = (event: PointerEvent) => {
    if (open() && !wrapper.contains(event.target as Node)) setOpen(false);
  };
  document.addEventListener("pointerdown", onDocumentDown);
  onCleanup(() => document.removeEventListener("pointerdown", onDocumentDown));

  return (
    <div
      ref={wrapper}
      class="relative"
      onKeyDown={(event) => {
        if (event.key === "Escape" && open()) {
          event.stopPropagation();
          close();
        }
      }}
    >
      <button
        ref={button}
        class="press flex h-8 items-center gap-1.5 rounded-full border border-hairline px-3.5
          text-[12.5px] text-ink hover:border-hairline-strong hover:bg-raised
          disabled:opacity-40"
        classList={{ "border-hairline-strong bg-raised": open() }}
        aria-expanded={open()}
        aria-haspopup="dialog"
        title={props.title}
        disabled={props.disabled}
        onClick={() => {
          if (open()) return setOpen(false);
          props.onOpen?.();
          setOpen(true);
        }}
      >
        {props.label}
      </button>
      <Show when={open()}>
        <div
          class={`glass arrive absolute top-full right-0 z-30 mt-2 rounded-panel p-1
            ${props.width}`}
          role="dialog"
        >
          {props.children(close)}
        </div>
      </Show>
    </div>
  );
}
