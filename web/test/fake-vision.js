// A stand-in for native/person-detect (Mac Vision) in tests: speaks the same protocol, and the
// "person" stands wherever the file named by CC_FAKE_BOX_FILE says (a number 0..1, their centre
// across the picture; an empty or missing file = nobody in view).
import fs from "node:fs";

process.stdout.write("ready\n");
let buf = Buffer.alloc(0);
process.stdin.on("data", (d) => {
  buf = Buffer.concat([buf, d]);
  while (buf.length >= 4) {
    const len = buf.readUInt32BE(0);
    if (buf.length < 4 + len) break;
    buf = buf.subarray(4 + len);
    let boxes = [];
    try {
      const t = fs.readFileSync(process.env.CC_FAKE_BOX_FILE, "utf8").trim();
      if (t) { const cx = Number(t); boxes = [{ x: cx - 0.05, y: 0.2, w: 0.1, h: 0.5, c: 0.95 }]; }
    } catch {}
    process.stdout.write(JSON.stringify({ boxes, ms: 3 }) + "\n");
  }
});
process.stdin.on("end", () => process.exit(0));
