/** Entry for the offline single-file `embed.html` (Android WebView). 离线单文件入口。 */
import "../styles/tokens.css";
import { startEmbed } from "./embedApp";

const root = document.getElementById("app");
if (root) startEmbed(root);
