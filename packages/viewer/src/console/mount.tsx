/** Mounts the Desktop Web Console. 挂载桌面控制台。 */
import { render } from "preact";
import "../styles/viewer.css";
import "../styles/console.css";
import "../styles/workspace.css";
import { App } from "./App";

export function mountConsole(root: HTMLElement): void {
  document.documentElement.classList.add("ks-console-root");
  render(<App />, root);
}
