/** Starts the speed-test page: loads the styles and draws it into #root. */
import { render } from "solid-js/web";
import "../index.css";
import BenchApp from "./BenchApp";

const root = document.getElementById("root");
if (!root) throw new Error("The page is missing its #root element.");
render(() => <BenchApp />, root);
