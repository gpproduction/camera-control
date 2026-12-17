// The HyperDeck counts as connected only while it answers (Dec 10: its control hung, still
// accepting TCP, and Camera Control showed its last state as live).
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { HyperDeck } from "../lib/hyperdeck.js";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function deck({ deaf }) {
  const st = { deaf };
  const srv = net.createServer((c) => {
    if (!st.deaf) c.write("500 connection info:\r\nprotocol version: 1.9\r\nmodel: HyperDeck Studio Mini\r\n\r\n");
    c.on("data", (d) => {
      if (st.deaf) return;
      for (const line of d.toString().split("\r\n").filter(Boolean)) {
        if (line === "transport info") c.write("208 transport info:\r\nstatus: stopped\r\nspeed: 0\r\n\r\n");
        else if (line === "device info") c.write("204 device info:\r\nmodel: HyperDeck Studio Mini\r\n\r\n");
        else if (line === "clips get") c.write("205 clips info:\r\nclip count: 0\r\n\r\n");
        else if (line === "slot info") c.write("202 slot info:\r\nslot id: 1\r\n\r\n");
        else c.write("200 ok\r\n");
      }
    });
  });
  return new Promise((r) => srv.listen(0, "127.0.0.1", () => r({ srv, st, port: srv.address().port })));
}

test("hyperdeck: answering = online; a deck that accepts but never answers isn't", { timeout: 30000 }, async () => {
  const good = await deck({ deaf: false });
  const notes = [];
  const h = new HyperDeck((m) => notes.push(m)); h.port = good.port; h.set("127.0.0.1");
  await wait(800);
  assert.equal(h.online, true, "answers → online");
  good.st.deaf = true; // its control hangs
  await wait(8000);
  assert.equal(h.online, false, "stopped answering → offline");
  assert.ok(notes.some((n) => /stopped answering/.test(n)), notes.join(" | "));
  h.close(); good.srv.close();

  const deaf = await deck({ deaf: true });
  const h2 = new HyperDeck(); h2.port = deaf.port; h2.set("127.0.0.1");
  await wait(5000);
  assert.equal(h2.online, false, "never answered → never online");
  h2.close(); deaf.srv.close();
});
