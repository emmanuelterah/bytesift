/** Starts the app: loads the styles and draws the app into the page's #root element. */
import { render } from "solid-js/web";
import "./index.css";
import App from "./App";

const root = document.getElementById("root");
if (!root) throw new Error("The page is missing its #root element.");
render(() => <App />, root);
