/**
 * Entry for `index.html`: Desktop Web Console by default, pure embedded canvas with `?embed=1`.
 * 默认进入桌面控制台；带 `?embed=1` 时进入嵌入式纯画布模式。
 */
import "./styles/tokens.css";

const root = document.getElementById("app");
const params = new URLSearchParams(window.location.search);
const embed = params.get("embed") === "1" || params.get("embed") === "true";

if (root) {
  if (embed) {
    void import("./embed/embedApp").then((m) => m.startEmbed(root));
  } else {
    void import("./console/mount").then((m) => m.mountConsole(root));
  }
}
