import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NdiTally } from "../lib/ndi-tally.js";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("sends red/green to the helper, again after it finds the camera, and clears on close", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ndi-"));
  const out = path.join(dir, "got.txt");
  fs.writeFileSync(path.join(dir, "ndi-tally.c"), "// stand-in");
  fs.mkdirSync(path.join(dir, "build"));
  // A stand-in helper: says ready, reports the camera's source, and records what it's told.
  const bin = path.join(dir, "build", "ndi-tally");
  fs.writeFileSync(bin, `#!/bin/sh\necho "ready /fake/libndi.dylib"\nsleep 0.2\necho "ok 10.0.0.5 CAM (Chan 1)"\nwhile read l; do echo "$l" >> "${out}"; done\n`, { mode: 0o755 });
  const notes = [];
  const t = new NdiTally(dir, (m) => notes.push(m));
  await t.start();
  t.set("10.0.0.5", true, false);
  await wait(500);
  t.set("10.0.0.5", false, true);
  t.set("10.0.0.5", true, true);
  await wait(200);
  t.close();
  await wait(200);
  const lines = fs.readFileSync(out, "utf8").trim().split("\n");
  assert.equal(t.state, "ready");
  assert.equal(t.sources.get("10.0.0.5"), "CAM (Chan 1)");
  assert.deepEqual(lines.slice(0, 2), ["10.0.0.5 1 0", "10.0.0.5 1 0"], "sent, then re-sent once the source was found");
  assert.equal(lines[2], "10.0.0.5 0 1", "green on preview");
  assert.equal(lines[3], "10.0.0.5 1 0", "program wins over preview");
  assert.equal(lines.at(-1), "10.0.0.5 0 0", "cleared on close");
});
