import { createSignal, For, Show } from "solid-js";
import { engine, runSearch } from "../engine";
import { CloseIcon } from "./icons";
import { showPage, type Page } from "./pages";
import { setSearchText } from "./searchText";

/** The three searches that walk from the symptom to the cause. */
const STEPS: { search: string; page: Page; finds: string }[] = [
  {
    search: "status == 502",
    page: "timeline",
    finds: "The gateway's 502s: a spike just after 11:13, gone by 11:48.",
  },
  {
    search: 'service == "payments" AND level == "ERROR"',
    page: "lines",
    finds: "Payments failing in the same minutes, nearly all timing out on ledger.",
  },
  {
    search:
      'service == "ledger" AND @ts >= "2026-11-28T11:07:00Z" AND @ts < "2026-11-28T11:14:00Z"' +
      ' AND (path == "/internal/deploy" OR level == "ERROR")',
    page: "lines",
    finds: "Ledger just before: a release at 11:08, then its connection pool runs out.",
  },
];

/**
 * With the sample outage open, three searches that find its cause, each run
 * with a click. It can be put away; it comes back with the next sample.
 */
export default function SampleGuide() {
  const [closedFor, setClosedFor] = createSignal(-1);
  const isSample = () => {
    // Only the sample can't be remembered: a file of the same name gets no guide.
    const files = engine.info()?.files ?? [];
    return files.length === 1 && !files[0]!.rememberable;
  };
  const run = (step: (typeof STEPS)[number]) => {
    setSearchText(step.search);
    runSearch(step.search);
    showPage(step.page);
  };
  return (
    <Show when={isSample() && closedFor() !== engine.generation()}>
      <section
        class="arrive rounded-panel border border-hairline bg-layer px-5 pt-3 pb-4"
        aria-label="Find the sample outage's cause"
      >
        <div class="flex items-center gap-3">
          <h2 class="text-body font-semibold text-ink">
            A sample outage: find its cause in three searches
          </h2>
          <button
            class="press ml-auto flex size-6 items-center justify-center rounded-full text-ink-2
              hover:bg-raised hover:text-ink"
            onClick={() => setClosedFor(engine.generation())}
            aria-label="Put the guide away"
            title="Put the guide away"
          >
            <CloseIcon class="size-3.5" />
          </button>
        </div>
        <ol class="mt-2 grid gap-2 lg:grid-cols-3">
          <For each={STEPS}>
            {(step, i) => (
              <li>
                <button
                  class="press flex h-full w-full flex-col gap-1 rounded-inner border
                    border-hairline px-3 py-2 text-left hover:border-hairline-strong
                    hover:bg-raised"
                  onClick={() => run(step)}
                  title={`Search for ${step.search}`}
                >
                  <span class="flex items-baseline gap-2">
                    <span class="text-meta font-semibold text-ink-3 tabular-nums">{i() + 1}</span>
                    <span class="truncate font-mono text-log text-ink">{step.search}</span>
                  </span>
                  <span class="text-meta leading-snug text-ink-2">{step.finds}</span>
                </button>
              </li>
            )}
          </For>
        </ol>
      </section>
    </Show>
  );
}
