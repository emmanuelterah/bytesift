import { createSignal } from "solid-js";

/**
 * The text in the search box, shared so the histogram can add a time range
 * to it.
 */
export const [searchText, setSearchText] = createSignal("");
