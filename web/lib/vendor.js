// Person detection for Stage Scan runs in the browser with Google's MediaPipe pose model.
// Rather than every browser fetching it from the internet, the server downloads these files
// once into web/vendor/ (git ignores it), checks each against the fingerprint below, and
// serves them itself. A file that doesn't match is thrown away, never served.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const CDN = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";
export const FILES = {
  "vision_bundle.mjs": [`${CDN}/vision_bundle.mjs`, "e77f281f9619150d937023c355bae170e9120e3b9e43f1e23a2a7bee07197669"],
  "wasm/vision_wasm_internal.js": [`${CDN}/wasm/vision_wasm_internal.js`, "9440cf0cc0cea21800e31581ec32aeedcc5fbf9df4509796bbc7d3f99e52ab9c"],
  "wasm/vision_wasm_internal.wasm": [`${CDN}/wasm/vision_wasm_internal.wasm`, "f82a8e6c05e08a44cc9f9e7ec5f845935bcbb1b1500ebe8c2f4812fb4e2917dc"],
  "wasm/vision_wasm_nosimd_internal.js": [`${CDN}/wasm/vision_wasm_nosimd_internal.js`, "abe9b6fbeaf86fcb53a5edce3926c82ccb0619e18fed4d9d9ce561ee7f55e054"],
  "wasm/vision_wasm_nosimd_internal.wasm": [`${CDN}/wasm/vision_wasm_nosimd_internal.wasm`, "38b61feab2fd7934e05cbe9f68baa308978a5e3b7f85c1913bb8ae89b8ef8b97"],
  "pose_landmarker_full.task": ["https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task", "5134a3aad27a58b93da0088d431f366da362b44e3ccfbe3462b3827a839011b1"],
};

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

export class Vendor {
  constructor(dir, note = () => {}) { this.dir = dir; this.note = note; this.pending = null; this.error = null; }

  file(name) { return path.join(this.dir, name); }

  ready() {
    return Object.entries(FILES).every(([name, [, want]]) => {
      try { return sha256(fs.readFileSync(this.file(name))) === want; } catch { return false; }
    });
  }

  /** Downloads whatever is missing. Safe to call many times; one download at a time. */
  fetchAll() {
    if (this.pending) return this.pending;
    this.pending = (async () => {
      for (const [name, [url, want]] of Object.entries(FILES)) {
        const dest = this.file(name);
        try { if (sha256(fs.readFileSync(dest)) === want) continue; } catch {}
        this.note(`Stage Scan: downloading ${name}`);
        const r = await fetch(url);
        if (!r.ok) throw new Error(`${url} answered ${r.status}`);
        const buf = Buffer.from(await r.arrayBuffer());
        if (sha256(buf) !== want) throw new Error(`${name} didn't match its fingerprint, so it wasn't used`);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest + ".tmp", buf);
        fs.renameSync(dest + ".tmp", dest);
      }
      this.error = null;
      this.note("Stage Scan: person detection ready");
    })().catch((e) => { this.error = e.message; this.note(`Stage Scan: couldn't get person detection (${e.message})`); })
      .finally(() => { this.pending = null; });
    return this.pending;
  }

  /** The path of a vendored file, only if it's one of ours and matches its fingerprint. */
  serve(name) {
    const entry = FILES[name];
    if (!entry) return null;
    try { const buf = fs.readFileSync(this.file(name)); return sha256(buf) === entry[1] ? buf : null; } catch { return null; }
  }
}
