// The song-part mapping, with the shapes the real booth answered on Dec 24 ("O Come All Ye
// Faithful": arrangements repeat groups by uuid, current_arrangement came back "").
import test from "node:test";
import assert from "node:assert/strict";
import { arrangeOrder, groupAt, lyricKind } from "../lib/propresenter.js";

const G = (uuid, name, n) => ({ uuid, name, slides: Array.from({ length: n }, () => ({})) });
const song = {
  total_cues: 13,
  current_arrangement: "",
  groups: [G("bg", "Background", 1), G("v1", "Verse 1", 3), G("c1", "Chorus 1", 2), G("v2", "Verse 2", 3), G("br", "Bridge", 2)],
  arrangements: [
    // 1 + 3 + 2 + 3 + 2 + 2 = 13 cues, with the chorus coming around twice.
    { id: { name: "Normal", uuid: "arr1" }, total_cues: 13, groups: ["bg", "v1", "c1", "v2", "c1", "br"] },
  ],
};

test("the arrangement in play is found by its cue count when current_arrangement is empty", () => {
  const order = arrangeOrder(song);
  assert.ok(order, "found");
  assert.deepEqual(order.map((g) => g.name), ["Background", "Verse 1", "Chorus 1", "Verse 2", "Chorus 1", "Bridge"]);
  // Walk the flat index through repeated groups.
  assert.equal(groupAt(order, 0), "Background");
  assert.equal(groupAt(order, 2), "Verse 1");
  assert.equal(groupAt(order, 4), "Chorus 1");
  assert.equal(groupAt(order, 8), "Verse 2");
  assert.equal(groupAt(order, 9), "Chorus 1"); // the chorus again, second time through
  assert.equal(groupAt(order, 11), "Bridge");
  assert.equal(groupAt(order, 99), null);
});

test("current_arrangement wins when it names one; a mismatched cue count gives nothing", () => {
  const two = { ...song, current_arrangement: "arr2", total_cues: 5, arrangements: [...song.arrangements, { id: { name: "Tag", uuid: "arr2" }, total_cues: 5, groups: ["v1", "c1"] }] };
  assert.deepEqual(arrangeOrder(two).map((g) => g.name), ["Verse 1", "Chorus 1"]);
  // An arrangement whose expansion doesn't add up would lie about the group: give null.
  const off = { ...song, total_cues: 12 };
  assert.equal(arrangeOrder(off), null);
});

test("no arrangements: the song's own group order, when it adds up", () => {
  const plain = { total_cues: 11, groups: song.groups, arrangements: [] };
  const order = arrangeOrder(plain);
  assert.equal(groupAt(order, 10), "Bridge");
});

test("what each group means for the cameras", () => {
  assert.equal(lyricKind("Verse 2"), "verse");
  assert.equal(lyricKind("Chorus 1"), "chorus");
  assert.equal(lyricKind("Bridge"), "chorus");
  assert.equal(lyricKind("Pre-Chorus"), "chorus");
  assert.equal(lyricKind("Background"), null);
  assert.equal(lyricKind("Tag"), null);
  assert.equal(lyricKind(null), null);
});
