"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { runModerationCycle } = require("../services/mediaSafetyCycle");

function logger() {
    const lines = [];
    return { lines, log: (...args) => lines.push(["log", ...args]), error: (...args) => lines.push(["error", ...args]) };
}

test("Stage 4B: one failed image attempt does not starve video", async () => {
    const order = [];
    let imageNumber = 0;
    const log = logger();
    await assert.rejects(
        runModerationCycle({
            imageRunOne: async () => {
                imageNumber++;
                order.push(`image${imageNumber}`);
                if (imageNumber === 1) throw Object.assign(new Error("sensitive text"), { code: "ImageScanFailure" });
            },
            videoRunOne: async () => { order.push("video"); },
            logger: log
        }),
        { code: "ModerationCyclePartialFailure", failures: 1 }
    );
    assert.deepEqual(order, ["image1", "image2", "image3", "video"]);
    assert.ok(log.lines.some(line => line.join(" ").includes("ModerationWorkerError")));
    assert.ok(!log.lines.some(line => line.join(" ").includes("sensitive text")));
    assert.ok(!log.lines.some(line => line.join(" ").includes("ImageScanFailure")));
});

test("Stage 4B: video failures are reported after image attempts", async () => {
    const order = [];
    await assert.rejects(
        runModerationCycle({
            imageRunOne: async () => { order.push("image"); },
            videoRunOne: async () => { order.push("video"); throw Error("private media id"); },
            logger: logger()
        }),
        { code: "ModerationCyclePartialFailure", failures: 1 }
    );
    assert.deepEqual(order, ["image", "image", "image", "video"]);
});

test("Stage 4B: successful cycle performs exactly four sequential attempts", async () => {
    const order = [];
    let concurrent = 0;
    let maxConcurrent = 0;
    async function job(kind) {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        order.push(kind);
        await Promise.resolve();
        concurrent--;
    }
    const result = await runModerationCycle({
        imageRunOne: () => job("image"),
        videoRunOne: () => job("video"),
        logger: logger()
    });
    assert.deepEqual(result, { attempts: 4, failed: 0 });
    assert.equal(maxConcurrent, 1);
    assert.deepEqual(order, ["image", "image", "image", "video"]);
});

test("Stage 4B: invalid workers rejected before work", async () => {
    await assert.rejects(
        runModerationCycle({ imageRunOne: null, videoRunOne: async () => {}, logger: logger() }),
        TypeError
    );
});
