// npm run password: set the access password from Terminal on the production Mac (for when
// nobody can sign in). Typing is hidden. Restart Camera Control afterwards.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Access } from "../lib/secrets.js";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
function ask(q) {
  return new Promise((resolve) => {
    process.stdout.write(q);
    let s = "";
    process.stdin.setRawMode?.(true); process.stdin.resume(); process.stdin.setEncoding("utf8");
    const on = (ch) => {
      if (ch === "\r" || ch === "\n") { process.stdin.off("data", on); process.stdin.setRawMode?.(false); process.stdin.pause(); process.stdout.write("\n"); resolve(s); }
      else if (ch === "\u0003") process.exit(1);
      else if (ch === "\u007f") s = s.slice(0, -1);
      else s += ch;
    };
    process.stdin.on("data", on);
  });
}
const a = await ask("New access password: ");
if (a.length < 6) { console.log("Use at least 6 characters."); process.exit(1); }
if ((await ask("Again: ")) !== a) { console.log("They don't match."); process.exit(1); }
new Access(dir).setPassword(a);
console.log("Saved. Every browser will need to sign in again. Restart Camera Control.");
