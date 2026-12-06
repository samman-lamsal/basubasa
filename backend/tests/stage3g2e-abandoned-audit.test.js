"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { scanLocal, SQL } = require("../scripts/storyVideoAbandonedAudit");
const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

test("Stage3G2E: stale temporary videos are counted but never deleted", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "basubasa-g2e-test-"));
  try {
    await fs.mkdir(path.join(root, "raw"));
    await fs.mkdir(path.join(root, "normalized"));
    const stale = path.join(root, "raw", id + ".upload");
    const recent = path.join(root, "normalized", id + ".mp4");
    const unrelated = path.join(root, "raw", "notes.txt");
    await fs.writeFile(stale, "old-private-video");
    await fs.writeFile(recent, "new-private-video");
    await fs.writeFile(unrelated, "not a video");
    const now = Date.now();
    await fs.utimes(stale, new Date(now - 48 * 3600000), new Date(now - 48 * 3600000));
    await fs.symlink(stale, path.join(root, "normalized", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.mp4"));
    const data = await scanLocal(root, now);
    assert.equal(data.raw.eligible, 1);
    assert.equal(data.raw.bytes, Buffer.byteLength("old-private-video"));
    assert.equal(data.raw.ignored, 1);
    assert.equal(data.normalized.recent, 1);
    assert.equal(data.normalized.symlinks, 1);
    assert.equal(await fs.readFile(stale, "utf8"), "old-private-video");
    assert.equal(await fs.readFile(recent, "utf8"), "new-private-video");
    assert.match(SQL, /BEGIN|WITH sampled/i);
    assert.doesNotMatch(SQL, /\b(?:DELETE|UPDATE|TRUNCATE|INSERT)\b/i);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Stage3G2E: symbolic-link temp root is refused", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "basubasa-g2e-root-"));
  try {
    await fs.mkdir(path.join(base, "storage"));
    await fs.symlink(path.join(base, "storage"), path.join(base, "link"));
    await assert.rejects(() => scanLocal(path.join(base, "link")), /Unsafe Story video root/);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});
