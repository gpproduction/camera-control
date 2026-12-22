// Who an @message is for — must read mentions the same way Backstage's server does.
import test from "node:test";
import assert from "node:assert/strict";
import { recipient, suggestions, isFor, needsAnswer } from "../public/lib-chatwire.js";

const ST = ["FOH", "Cameras", "ProPresenter", "Stage"];

test("recipient reads @mentions like Backstage", () => {
  assert.equal(recipient("drums up please", ST), "all");
  assert.equal(recipient("@FOH drums up?", ST), "FOH");
  assert.equal(recipient("@foh drums up?", ST), "FOH");
  assert.equal(recipient("  @Stage ready", ST), "Stage");
  assert.equal(recipient("@everyone 5 minutes", ST), "all");
  assert.equal(recipient("@all 5 minutes", ST), "all");
  assert.equal(recipient("@Cameras", ST), "Cameras");
  assert.equal(recipient("@Camer", ST), null, "half a name isn't anyone yet");
  assert.equal(recipient("@Camerasx", ST), null, "a longer word isn't the station");
  assert.equal(recipient("@FOH, drums", ST), "FOH", "punctuation after the name is fine");
  assert.equal(recipient("email me @ home", ST), "all", "an @ later in the sentence isn't a mention");
  assert.equal(recipient("@ drums", ST), null, "a lone @ at the start isn't anyone yet");
});

test("suggestions offer stations while typing, everyone first", () => {
  assert.deepEqual(suggestions("@", ST, "Cameras"), ["everyone", "FOH", "ProPresenter", "Stage"]);
  assert.deepEqual(suggestions("@F", ST, "Cameras"), ["FOH"]);
  assert.deepEqual(suggestions("@e", ST, "Cameras"), ["everyone"]);
  assert.deepEqual(suggestions("hello", ST, "Cameras"), []);
});

test("who needs to answer", () => {
  const m = { from: "FOH", to: "all", acks: {} };
  assert.ok(isFor(m, "Cameras") && needsAnswer(m, "Cameras"));
  assert.ok(!needsAnswer({ ...m, acks: { Cameras: 1 } }, "Cameras"), "answered already");
  assert.ok(!needsAnswer({ from: "FOH", to: "Stage", acks: {} }, "Cameras"), "between others");
  assert.ok(!needsAnswer({ from: "Cameras", to: "all", acks: {} }, "Cameras"), "our own message");
});
