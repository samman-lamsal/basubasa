const {
    test,
    before,
    after
} = require("node:test");

const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs/promises");
const crypto = require("crypto");
const { execFile } = require("child_process");
const { promisify } = require("util");
const { Pool } = require("pg");

require("dotenv").config({
    path: path.join(__dirname, "..", ".env.test"),
    override: true
});

const execFileAsync = promisify(execFile);

const BASE_URL = "http://127.0.0.1:3001";

const TEST_REEL_ROOT =
    process.env.BASUBASA_TEST_REEL_ROOT ||
    "/var/tmp/basubasa-reels-test";

const TEST_INPUT_ROOT =
    process.env.BASUBASA_TEST_REEL_INPUT_ROOT ||
    "/var/tmp/basubasa-reels-test-input";

const TEST_VIDEO_DIR =
    path.join(TEST_REEL_ROOT, "videos");

const TEST_THUMBNAIL_DIR =
    path.join(TEST_REEL_ROOT, "thumbnails");

const TEST_TMP_DIR =
    path.join(TEST_REEL_ROOT, "tmp");

const MAX_FINAL_BYTES =
    50 * 1024 * 1024;

if (process.env.DB_NAME !== "socialapp_test") {
    throw new Error(
        "REFUSING TO RUN: Reel tests must use socialapp_test"
    );
}

const pool = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 5432),
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD
});


async function clearDirectory(directory) {
    await fs.mkdir(directory, {
        recursive: true,
        mode: 0o700
    });

    const entries =
        await fs.readdir(directory);

    await Promise.all(
        entries.map(entry =>
            fs.rm(
                path.join(directory, entry),
                {
                    recursive: true,
                    force: true
                }
            )
        )
    );
}


async function apiJson(
    pathname,
    method,
    body,
    token = null
) {
    const headers = {
        "Content-Type": "application/json",
        "Idempotency-Key": createIdempotencyKey()
    };

    if (token) {
        headers.Authorization =
            `Bearer ${token}`;
    }

    const response = await fetch(
        `${BASE_URL}${pathname}`,
        {
            method,
            headers,
            body: JSON.stringify(body)
        }
    );

    let responseBody = null;

    try {
        responseBody =
            await response.json();
    } catch {
        responseBody = null;
    }

    return {
        status: response.status,
        body: responseBody
    };
}

function createIdempotencyKey() {
    const timestamp = BigInt(Date.now())
        .toString(16)
        .padStart(12, "0");
    const random = crypto.randomBytes(10).toString("hex");
    const variant = (8 + (Number.parseInt(random[3], 16) & 3)).toString(16);
    return `${timestamp.slice(0, 8)}-${timestamp.slice(8)}-7${random.slice(0, 3)}-${variant}${random.slice(4, 7)}-${random.slice(7, 19)}`;
}



async function apiGet(
    pathname,
    token = null
) {
    const headers = {};

    if (token) {
        headers.Authorization =
            `Bearer ${token}`;
    }

    const response =
        await fetch(
            `${BASE_URL}${pathname}`,
            {
                method: "GET",
                headers
            }
        );

    let body = null;

    try {
        body = await response.json();
    } catch {
        body = null;
    }

    return {
        status: response.status,
        body
    };
}


async function createVerifiedNormalUser() {
    const unique =
        Date.now().toString(36) +
        crypto.randomBytes(4).toString("hex");

    const email =
        `reels_${unique}@basubasa.invalid`;

    const username =
        `reel_${unique}`.slice(0, 30);

    const password =
        "ReelTest123!";

    const register =
        await apiJson(
            "/api/auth/register",
            "POST",
            {
                accountType: "normal",
                email,
                password,
                username,
                displayName: "Reel Test User"
            }
        );

    assert.equal(
        register.status,
        201,
        JSON.stringify(register.body)
    );

    const accountId =
        register.body?.account?.id;

    assert.ok(accountId);

    const verified =
        await pool.query(
            `UPDATE accounts
             SET email_verified_at = NOW()
             WHERE id = $1
             RETURNING id`,
            [accountId]
        );

    assert.equal(
        verified.rowCount,
        1
    );

    const login =
        await apiJson(
            "/api/auth/login",
            "POST",
            {
                email,
                password
            }
        );

    assert.equal(
        login.status,
        200,
        JSON.stringify(login.body)
    );

    assert.ok(
        login.body?.accessToken
    );

    return {
        accountId,
        email,
        password,
        username,
        token: login.body.accessToken
    };
}



async function createVerifiedAnonymousUser() {
    const unique =
        Date.now().toString(36) +
        crypto.randomBytes(4).toString("hex");

    const email =
        `reel_anon_${unique}@basubasa.invalid`;

    const password =
        "AnonymousReelTest123!";

    const register =
        await apiJson(
            "/api/auth/register",
            "POST",
            {
                accountType: "anonymous",
                email,
                password
            }
        );

    assert.equal(
        register.status,
        201,
        JSON.stringify(register.body)
    );

    const accountId =
        register.body?.account?.id;

    assert.ok(accountId);

    const verified =
        await pool.query(
            `UPDATE accounts
             SET email_verified_at = NOW()
             WHERE id = $1
             RETURNING id`,
            [accountId]
        );

    assert.equal(
        verified.rowCount,
        1
    );

    const login =
        await apiJson(
            "/api/auth/login",
            "POST",
            {
                email,
                password
            }
        );

    assert.equal(
        login.status,
        200,
        JSON.stringify(login.body)
    );

    assert.ok(
        login.body?.accessToken
    );

    return {
        accountId,
        token: login.body.accessToken
    };
}


async function generateVideo(
    outputPath,
    durationSeconds,
    source
) {
    await execFileAsync(
        "ffmpeg",
        [
            "-hide_banner",
            "-loglevel", "error",
            "-y",

            "-f", "lavfi",
            "-i", source,

            "-f", "lavfi",
            "-i",
            `sine=frequency=880:sample_rate=48000:duration=${durationSeconds}`,

            "-t",
            String(durationSeconds),

            "-c:v", "libx264",
            "-preset", "ultrafast",
            "-pix_fmt", "yuv420p",

            "-c:a", "aac",
            "-b:a", "96k",

            "-threads", "1",
            "-shortest",

            outputPath
        ],
        {
            timeout: 5 * 60 * 1000,
            maxBuffer: 4 * 1024 * 1024
        }
    );
}


async function uploadReel(
    inputPath,
    token,
    caption
) {
    const bytes =
        await fs.readFile(inputPath);

    const form =
        new FormData();

    form.append(
        "video",
        new Blob(
            [bytes],
            {
                type: "video/mp4"
            }
        ),
        path.basename(inputPath)
    );

    form.append(
        "caption",
        caption
    );

    const response =
        await fetch(
            `${BASE_URL}/api/reels/upload`,
            {
                method: "POST",
                headers: {
                    Authorization:
                        `Bearer ${token}`
                },
                body: form
            }
        );

    let body = null;

    try {
        body =
            await response.json();
    } catch {
        body = null;
    }

    return {
        status: response.status,
        body
    };
}



// BASUBASA_TEST_ONLY_APPROVED_REEL_FIXTURE_V1
//
// Simulates PUBLIC APPROVAL STATUS in the disposable
// socialapp_test database for application behavior tests.
//
// NOT a real AI scan.
// NOT a moderator approval.
// NOT suitable for media-delivery security tests.
//
async function uploadApprovedReel(inputPath, token, caption) {
    assert.equal(process.env.NODE_ENV, "test");
    assert.equal(process.env.DB_NAME, "socialapp_test");
    assert.match(
        process.env.DB_HOST || "",
        /^\/tmp\/basubasa-legacy-pg18-[^/]+\/socket$/,
        "Reel acceptance must use the fresh private Unix socket"
    );
    assert.equal(
        process.env.BASUBASA_REQUIRE_LOCAL_MEDIA_APPROVAL,
        "1"
    );

    const upload = await uploadReel(
        inputPath, token, caption
    );

    if (upload.status !== 201) {
        return upload;
    }

    const reelId = upload.body?.reel?.id;

    assert.match(
        reelId,
        /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
    );

    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        const identity = await client.query(
            `SELECT
               current_database() AS database,
               inet_server_addr() IS NULL AS local_socket`
        );

        assert.equal(
            identity.rows[0].database,
            "socialapp_test"
        );
        assert.equal(
            identity.rows[0].local_socket,
            true
        );

        const assets = await client.query(
            `SELECT
               m.id,
               m.storage_provider,
               m.status,
               m.deleted_at,
               m.public_delivery_status
             FROM reels r
             JOIN media_assets m
               ON m.id IN (
                   r.video_media_id,
                   r.thumbnail_media_id
               )
             WHERE r.id = $1
               AND r.deleted_at IS NULL
             FOR UPDATE OF m`,
            [reelId]
        );

        assert.equal(assets.rowCount, 2);

        for (const asset of assets.rows) {
            assert.equal(asset.storage_provider, "local");
            assert.equal(asset.status, "ready");
            assert.equal(asset.deleted_at, null);
            assert.equal(
                asset.public_delivery_status,
                "pending"
            );
        }

        const updated = await client.query(
            `UPDATE media_assets
             SET public_delivery_status = 'approved',
                 public_delivery_approved_at = NOW()
             WHERE id = ANY($1::uuid[])
               AND public_delivery_status = 'pending'
             RETURNING id`,
            [assets.rows.map(asset => asset.id)]
        );

        assert.equal(updated.rowCount, 2);

        await client.query("COMMIT");

        return upload;
    } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
    } finally {
        client.release();
    }
}

async function probeMedia(filePath) {
    const { stdout } =
        await execFileAsync(
            "ffprobe",
            [
                "-v", "error",

                "-show_entries",
                "format=duration:stream=codec_type,codec_name,width,height",

                "-of", "json",

                filePath
            ],
            {
                timeout: 30000,
                maxBuffer:
                    4 * 1024 * 1024
            }
        );

    return JSON.parse(stdout);
}


async function getReelFromDatabase(
    reelId
) {
    const result =
        await pool.query(
            `SELECT
                r.id,
                r.account_id,
                r.caption,
                r.duration_ms,
                r.width,
                r.height,

                video.object_key
                    AS video_object_key,

                video.mime_type
                    AS video_mime_type,

                video.size_bytes
                    AS video_size_bytes,

                video.status
                    AS video_status,

                thumb.object_key
                    AS thumbnail_object_key,

                thumb.mime_type
                    AS thumbnail_mime_type,

                thumb.size_bytes
                    AS thumbnail_size_bytes,

                thumb.status
                    AS thumbnail_status

             FROM reels r

             JOIN media_assets video
               ON video.id =
                  r.video_media_id

             JOIN media_assets thumb
               ON thumb.id =
                  r.thumbnail_media_id

             WHERE r.id = $1`,
            [reelId]
        );

    assert.equal(
        result.rowCount,
        1
    );

    return result.rows[0];
}


async function assertTempDirectoryEmpty() {
    const files =
        await fs.readdir(
            TEST_TMP_DIR
        );

    assert.deepEqual(
        files,
        [],
        `Temporary Reel files were not cleaned: ${files.join(", ")}`
    );
}


before(async () => {
    const db =
        await pool.query(
            "SELECT current_database() AS database"
        );

    assert.equal(
        db.rows[0].database,
        "socialapp_test"
    );

    await pool.query(
        "TRUNCATE TABLE accounts CASCADE"
    );

    await fs.mkdir(
        TEST_INPUT_ROOT,
        {
            recursive: true,
            mode: 0o700
        }
    );

    await clearDirectory(
        TEST_VIDEO_DIR
    );

    await clearDirectory(
        TEST_THUMBNAIL_DIR
    );

    await clearDirectory(
        TEST_TMP_DIR
    );

    await clearDirectory(
        TEST_INPUT_ROOT
    );
});


after(async () => {
    try {
        await pool.query(
            "TRUNCATE TABLE accounts CASCADE"
        );

        await clearDirectory(
            TEST_VIDEO_DIR
        );

        await clearDirectory(
            TEST_THUMBNAIL_DIR
        );

        await clearDirectory(
            TEST_TMP_DIR
        );

        await fs.rm(
            TEST_INPUT_ROOT,
            {
                recursive: true,
                force: true
            }
        );

    } finally {
        await pool.end();
    }
});


test(
    "landscape Reel becomes 9:16 H.264/AAC with WebP thumbnail",
    async () => {
        const user =
            await createVerifiedNormalUser();

        const inputPath =
            path.join(
                TEST_INPUT_ROOT,
                "landscape-5s.mp4"
            );

        await generateVideo(
            inputPath,
            5,
            "testsrc2=size=1280x720:rate=30"
        );

        const upload =
            await uploadReel(
                inputPath,
                user.token,
                "Basubasa Reel test"
            );

        assert.equal(
            upload.status,
            201,
            JSON.stringify(upload.body)
        );

        assert.equal(
            upload.body?.success,
            true
        );

        assert.equal(
            upload.body?.reel?.width,
            720
        );

        assert.equal(
            upload.body?.reel?.height,
            1280
        );

        assert.equal(
            upload.body?.reel?.aspectRatio,
            "9:16"
        );

        assert.ok(
            upload.body?.reel?.id
        );

        const dbReel =
            await getReelFromDatabase(
                upload.body.reel.id
            );

        assert.equal(
            dbReel.account_id,
            user.accountId
        );

        assert.equal(
            dbReel.width,
            720
        );

        assert.equal(
            dbReel.height,
            1280
        );

        assert.ok(
            dbReel.duration_ms > 0 &&
            dbReel.duration_ms <= 5250
        );

        assert.equal(
            dbReel.video_mime_type,
            "video/mp4"
        );

        assert.equal(
            dbReel.thumbnail_mime_type,
            "image/webp"
        );

        assert.equal(
            dbReel.video_status,
            "ready"
        );

        assert.equal(
            dbReel.thumbnail_status,
            "ready"
        );

        const videoPath =
            path.join(
                TEST_VIDEO_DIR,
                path.basename(
                    dbReel.video_object_key
                )
            );

        const thumbnailPath =
            path.join(
                TEST_THUMBNAIL_DIR,
                path.basename(
                    dbReel.thumbnail_object_key
                )
            );

        const videoStats =
            await fs.stat(videoPath);

        const thumbnailStats =
            await fs.stat(
                thumbnailPath
            );

        assert.ok(
            videoStats.size > 0
        );

        assert.ok(
            videoStats.size <
            MAX_FINAL_BYTES
        );

        assert.ok(
            thumbnailStats.size > 0
        );

        const videoProbe =
            await probeMedia(videoPath);

        const videoStream =
            videoProbe.streams.find(
                stream =>
                    stream.codec_type ===
                    "video"
            );

        const audioStream =
            videoProbe.streams.find(
                stream =>
                    stream.codec_type ===
                    "audio"
            );

        assert.equal(
            videoStream.codec_name,
            "h264"
        );

        assert.equal(
            videoStream.width,
            720
        );

        assert.equal(
            videoStream.height,
            1280
        );

        assert.equal(
            audioStream.codec_name,
            "aac"
        );

        const thumbProbe =
            await probeMedia(
                thumbnailPath
            );

        const thumbStream =
            thumbProbe.streams.find(
                stream =>
                    stream.codec_type ===
                    "video"
            );

        assert.equal(
            thumbStream.codec_name,
            "webp"
        );

        assert.equal(
            thumbStream.width,
            360
        );

        assert.equal(
            thumbStream.height,
            640
        );

        await assertTempDirectoryEmpty();
    }
);


test(
    "65 second upload is automatically trimmed to a 60 second Reel",
    async () => {
        const user =
            await createVerifiedNormalUser();

        const inputPath =
            path.join(
                TEST_INPUT_ROOT,
                "landscape-65s.mp4"
            );

        await generateVideo(
            inputPath,
            65,
            "color=c=blue:size=1280x720:rate=30"
        );

        const inputProbe =
            await probeMedia(
                inputPath
            );

        assert.ok(
            Number(
                inputProbe.format.duration
            ) >= 64
        );

        const upload =
            await uploadReel(
                inputPath,
                user.token,
                "Long video should become a 60 second Reel"
            );

        assert.equal(
            upload.status,
            201,
            JSON.stringify(upload.body)
        );

        const dbReel =
            await getReelFromDatabase(
                upload.body.reel.id
            );

        assert.ok(
            dbReel.duration_ms >= 59000,
            `Unexpected duration: ${dbReel.duration_ms}ms`
        );

        assert.ok(
            dbReel.duration_ms <= 60000,
            `Reel exceeded 60 seconds: ${dbReel.duration_ms}ms`
        );

        const videoPath =
            path.join(
                TEST_VIDEO_DIR,
                path.basename(
                    dbReel.video_object_key
                )
            );

        const stats =
            await fs.stat(videoPath);

        assert.ok(
            stats.size <
            MAX_FINAL_BYTES,
            `Final Reel exceeded 50 MB: ${stats.size}`
        );

        const outputProbe =
            await probeMedia(videoPath);

        const outputDuration =
            Number(
                outputProbe.format.duration
            );

        assert.ok(
            outputDuration >= 59
        );

        assert.ok(
            outputDuration <= 60.25,
            `Output duration was ${outputDuration}s`
        );

        const stream =
            outputProbe.streams.find(
                item =>
                    item.codec_type ===
                    "video"
            );

        assert.equal(
            stream.width,
            720
        );

        assert.equal(
            stream.height,
            1280
        );

        await assertTempDirectoryEmpty();
    }
);


test(
    "anonymous Reels use the Reel ID as private alias context",
    async () => {
        const user =
            await createVerifiedAnonymousUser();

        const inputPath =
            path.join(
                TEST_INPUT_ROOT,
                "anonymous-reel-4s.mp4"
            );

        await generateVideo(
            inputPath,
            4,
            "color=c=purple:size=720x1280:rate=30"
        );

        /*
         * First Reel.
         */
        const first =
            await uploadReel(
                inputPath,
                user.token,
                "First anonymous Reel"
            );

        assert.equal(
            first.status,
            201,
            JSON.stringify(first.body)
        );

        assert.equal(
            first.body?.success,
            true
        );

        const firstReel =
            first.body?.reel;

        assert.ok(firstReel?.id);

        assert.equal(
            firstReel?.author?.type,
            "anonymous"
        );

        assert.ok(
            typeof firstReel?.author?.alias ===
                "string" &&
            firstReel.author.alias.length > 0
        );

        /*
         * Public anonymous author data must contain
         * only the contextual alias, never account ID.
         */
        assert.deepEqual(
            Object.keys(
                firstReel.author
            ).sort(),
            ["alias", "type"]
        );

        assert.equal(
            JSON.stringify(first.body)
                .includes(user.accountId),
            false,
            "Anonymous account UUID leaked in public Reel response"
        );


        const firstAliasResult =
            await pool.query(
                `SELECT
                    r.anonymous_alias_id,
                    aa.id AS alias_id,
                    aa.account_id,
                    aa.context_id,
                    aa.public_alias
                 FROM reels r
                 JOIN anonymous_aliases aa
                   ON aa.id =
                      r.anonymous_alias_id
                 WHERE r.id = $1`,
                [firstReel.id]
            );

        assert.equal(
            firstAliasResult.rowCount,
            1
        );

        const firstAlias =
            firstAliasResult.rows[0];

        assert.equal(
            firstAlias.account_id,
            user.accountId
        );

        assert.equal(
            firstAlias.context_id,
            firstReel.id
        );

        assert.equal(
            firstAlias.public_alias,
            firstReel.author.alias
        );

        assert.equal(
            firstAlias.anonymous_alias_id,
            firstAlias.alias_id
        );


        /*
         * Second Reel from the same anonymous account
         * must create a different public context alias.
         */
        const second =
            await uploadReel(
                inputPath,
                user.token,
                "Second anonymous Reel"
            );

        assert.equal(
            second.status,
            201,
            JSON.stringify(second.body)
        );

        const secondReel =
            second.body?.reel;

        assert.ok(secondReel?.id);

        assert.notEqual(
            secondReel.id,
            firstReel.id
        );

        assert.equal(
            secondReel?.author?.type,
            "anonymous"
        );

        assert.ok(
            typeof secondReel?.author?.alias ===
                "string" &&
            secondReel.author.alias.length > 0
        );

        assert.notEqual(
            secondReel.author.alias,
            firstReel.author.alias,
            "Different anonymous Reel contexts reused the same alias"
        );

        assert.equal(
            JSON.stringify(second.body)
                .includes(user.accountId),
            false,
            "Anonymous account UUID leaked in second Reel response"
        );


        const secondAliasResult =
            await pool.query(
                `SELECT
                    aa.account_id,
                    aa.context_id,
                    aa.public_alias
                 FROM reels r
                 JOIN anonymous_aliases aa
                   ON aa.id =
                      r.anonymous_alias_id
                 WHERE r.id = $1`,
                [secondReel.id]
            );

        assert.equal(
            secondAliasResult.rowCount,
            1
        );

        const secondAlias =
            secondAliasResult.rows[0];

        assert.equal(
            secondAlias.account_id,
            user.accountId
        );

        assert.equal(
            secondAlias.context_id,
            secondReel.id
        );

        assert.equal(
            secondAlias.public_alias,
            secondReel.author.alias
        );


        /*
         * Exactly one alias row must exist for each
         * account + Reel context.
         */
        const duplicateCheck =
            await pool.query(
                `SELECT
                    context_id,
                    COUNT(*)::int AS count
                 FROM anonymous_aliases
                 WHERE account_id = $1
                   AND context_id IN ($2, $3)
                 GROUP BY context_id
                 ORDER BY context_id`,
                [
                    user.accountId,
                    firstReel.id,
                    secondReel.id
                ]
            );

        assert.equal(
            duplicateCheck.rowCount,
            2
        );

        for (
            const row
            of duplicateCheck.rows
        ) {
            assert.equal(
                row.count,
                1
            );
        }

        await assertTempDirectoryEmpty();
    }
);


test(
    "Reel feed and detail API preserve pagination and anonymous privacy",
    async () => {
        const normal =
            await createVerifiedNormalUser();

        const anonymous =
            await createVerifiedAnonymousUser();

        const normalInput =
            path.join(
                TEST_INPUT_ROOT,
                "feed-normal-3s.mp4"
            );

        const anonymousInput =
            path.join(
                TEST_INPUT_ROOT,
                "feed-anonymous-3s.mp4"
            );

        await generateVideo(
            normalInput,
            3,
            "color=c=green:size=720x1280:rate=30"
        );

        await generateVideo(
            anonymousInput,
            3,
            "color=c=orange:size=720x1280:rate=30"
        );

        const normalUpload =
            await uploadApprovedReel(
                normalInput,
                normal.token,
                "Normal feed Reel"
            );

        assert.equal(
            normalUpload.status,
            201,
            JSON.stringify(normalUpload.body)
        );

        const anonymousUpload =
            await uploadApprovedReel(
                anonymousInput,
                anonymous.token,
                "Anonymous feed Reel"
            );

        assert.equal(
            anonymousUpload.status,
            201,
            JSON.stringify(anonymousUpload.body)
        );

        const normalReelId =
            normalUpload.body.reel.id;

        const anonymousReelId =
            anonymousUpload.body.reel.id;

        /*
         * Put these two test Reels at the top of
         * the feed in a deterministic order.
         */
        await pool.query(
            `UPDATE reels
             SET created_at =
                 CASE
                     WHEN id = $1
                         THEN '2099-01-02T00:00:00Z'
                     WHEN id = $2
                         THEN '2099-01-01T00:00:00Z'
                     ELSE created_at
                 END
             WHERE id IN ($1, $2)`,
            [
                normalReelId,
                anonymousReelId
            ]
        );

        /*
         * First page.
         */
        const firstPage =
            await apiGet(
                "/api/reels?limit=1"
            );

        assert.equal(
            firstPage.status,
            200,
            JSON.stringify(firstPage.body)
        );

        assert.equal(
            firstPage.body?.success,
            true
        );

        assert.equal(
            firstPage.body?.reels?.length,
            1
        );

        assert.equal(
            firstPage.body.reels[0].id,
            normalReelId
        );

        assert.equal(
            firstPage.body.reels[0]
                .author?.type,
            "normal"
        );

        assert.equal(
            firstPage.body.reels[0]
                .width,
            720
        );

        assert.equal(
            firstPage.body.reels[0]
                .height,
            1280
        );

        assert.equal(
            firstPage.body.reels[0]
                .aspectRatio,
            "9:16"
        );

        assert.equal(
            firstPage.body?.pagination
                ?.hasMore,
            true
        );

        assert.ok(
            firstPage.body?.pagination
                ?.nextCursor
        );

        /*
         * Second page must continue after the
         * stable (created_at, id) cursor.
         */
        const secondPage =
            await apiGet(
                `/api/reels?limit=1&cursor=${
                    encodeURIComponent(
                        firstPage.body.pagination
                            .nextCursor
                    )
                }`
            );

        assert.equal(
            secondPage.status,
            200,
            JSON.stringify(secondPage.body)
        );

        assert.equal(
            secondPage.body?.reels?.length,
            1
        );

        assert.equal(
            secondPage.body.reels[0].id,
            anonymousReelId
        );

        const publicAnonymous =
            secondPage.body.reels[0];

        assert.equal(
            publicAnonymous.author?.type,
            "anonymous"
        );

        assert.ok(
            publicAnonymous.author?.alias
        );

        assert.deepEqual(
            Object.keys(
                publicAnonymous.author
            ).sort(),
            ["alias", "type"]
        );

        assert.equal(
            JSON.stringify(
                publicAnonymous
            ).includes(
                anonymous.accountId
            ),
            false,
            "Anonymous account UUID leaked in Reel feed"
        );

        /*
         * Individual anonymous Reel lookup.
         */
        const detail =
            await apiGet(
                `/api/reels/${anonymousReelId}`
            );

        assert.equal(
            detail.status,
            200,
            JSON.stringify(detail.body)
        );

        assert.equal(
            detail.body?.reel?.id,
            anonymousReelId
        );

        assert.equal(
            detail.body?.reel?.author?.type,
            "anonymous"
        );

        assert.deepEqual(
            Object.keys(
                detail.body.reel.author
            ).sort(),
            ["alias", "type"]
        );

        assert.equal(
            JSON.stringify(
                detail.body
            ).includes(
                anonymous.accountId
            ),
            false,
            "Anonymous account UUID leaked in Reel detail response"
        );

        /*
         * Input validation.
         */
        const invalidCursor =
            await apiGet(
                "/api/reels?cursor=not-a-valid-cursor"
            );

        assert.equal(
            invalidCursor.status,
            400
        );

        const invalidId =
            await apiGet(
                "/api/reels/not-a-uuid"
            );

        assert.equal(
            invalidId.status,
            400
        );

        await assertTempDirectoryEmpty();
    }
);


test(
    "Reel reactions and saves preserve anonymous identity and notification behavior",
    async () => {
        const owner =
            await createVerifiedNormalUser();

        const anonymous =
            await createVerifiedAnonymousUser();

        const inputPath =
            path.join(
                TEST_INPUT_ROOT,
                "interaction-reel-3s.mp4"
            );

        await generateVideo(
            inputPath,
            3,
            "color=c=red:size=720x1280:rate=30"
        );

        const upload =
            await uploadApprovedReel(
                inputPath,
                owner.token,
                "Interaction test Reel"
            );

        assert.equal(
            upload.status,
            201,
            JSON.stringify(upload.body)
        );

        const reelId =
            upload.body.reel.id;


        /*
         * Anonymous user likes the Reel.
         */
        const like =
            await apiJson(
                `/api/reels/${reelId}/reaction`,
                "PUT",
                {
                    reaction: "like"
                },
                anonymous.token
            );

        assert.equal(
            like.status,
            200,
            JSON.stringify(like.body)
        );

        assert.equal(
            like.body?.reaction?.type,
            "like"
        );

        assert.equal(
            like.body?.likes,
            1
        );

        assert.equal(
            like.body?.dislikes,
            0
        );


        /*
         * Reaction row must exist.
         */
        const reactionDb =
            await pool.query(
                `SELECT reaction
                 FROM reel_reactions
                 WHERE account_id = $1
                   AND reel_id = $2`,
                [
                    anonymous.accountId,
                    reelId
                ]
            );

        assert.equal(
            reactionDb.rowCount,
            1
        );

        assert.equal(
            reactionDb.rows[0].reaction,
            "like"
        );


        /*
         * Anonymous reaction must reuse the Reel
         * itself as its alias context.
         */
        const aliasDb =
            await pool.query(
                `SELECT
                    aa.id,
                    aa.context_id,
                    aa.public_alias
                 FROM anonymous_aliases aa
                 WHERE aa.account_id = $1
                   AND aa.context_id = $2`,
                [
                    anonymous.accountId,
                    reelId
                ]
            );

        assert.equal(
            aliasDb.rowCount,
            1
        );


        /*
         * Owner receives exactly one Like notification,
         * carrying the contextual anonymous alias.
         */
        const likeNotification =
            await pool.query(
                `SELECT
                    recipient_account_id,
                    actor_account_id,
                    actor_anonymous_alias_id,
                    type,
                    reel_id
                 FROM notifications
                 WHERE recipient_account_id = $1
                   AND actor_account_id = $2
                   AND reel_id = $3
                   AND type IN ('like', 'dislike')`,
                [
                    owner.accountId,
                    anonymous.accountId,
                    reelId
                ]
            );

        assert.equal(
            likeNotification.rowCount,
            1
        );

        assert.equal(
            likeNotification.rows[0].type,
            "like"
        );

        assert.equal(
            likeNotification.rows[0]
                .actor_anonymous_alias_id,
            aliasDb.rows[0].id
        );


        /*
         * Change Like -> Dislike.
         * There must still be only ONE notification,
         * now of type dislike.
         */
        const dislike =
            await apiJson(
                `/api/reels/${reelId}/reaction`,
                "PUT",
                {
                    reaction: "dislike"
                },
                anonymous.token
            );

        assert.equal(
            dislike.status,
            200,
            JSON.stringify(dislike.body)
        );

        assert.equal(
            dislike.body?.reaction?.type,
            "dislike"
        );

        assert.equal(
            dislike.body?.likes,
            0
        );

        assert.equal(
            dislike.body?.dislikes,
            1
        );

        const switchedNotification =
            await pool.query(
                `SELECT
                    type,
                    actor_anonymous_alias_id
                 FROM notifications
                 WHERE recipient_account_id = $1
                   AND actor_account_id = $2
                   AND reel_id = $3
                   AND type IN ('like', 'dislike')`,
                [
                    owner.accountId,
                    anonymous.accountId,
                    reelId
                ]
            );

        assert.equal(
            switchedNotification.rowCount,
            1
        );

        assert.equal(
            switchedNotification.rows[0].type,
            "dislike"
        );

        assert.equal(
            switchedNotification.rows[0]
                .actor_anonymous_alias_id,
            aliasDb.rows[0].id
        );


        /*
         * Saving twice must be idempotent.
         */
        const firstSave =
            await apiJson(
                `/api/reels/${reelId}/save`,
                "POST",
                {},
                anonymous.token
            );

        assert.equal(
            firstSave.status,
            200,
            JSON.stringify(firstSave.body)
        );

        assert.equal(
            firstSave.body?.saved,
            true
        );

        assert.equal(
            firstSave.body?.alreadySaved,
            false
        );


        const secondSave =
            await apiJson(
                `/api/reels/${reelId}/save`,
                "POST",
                {},
                anonymous.token
            );

        assert.equal(
            secondSave.status,
            200,
            JSON.stringify(secondSave.body)
        );

        assert.equal(
            secondSave.body?.saved,
            true
        );

        assert.equal(
            secondSave.body?.alreadySaved,
            true
        );

        /*
         * Authenticated Reel detail must expose
         * this viewer's interaction state.
         */
        const interactedDetail =
            await apiGet(
                `/api/reels/${reelId}`,
                anonymous.token
            );

        assert.equal(
            interactedDetail.status,
            200,
            JSON.stringify(
                interactedDetail.body
            )
        );

        assert.equal(
            interactedDetail.body?.reel?.likes,
            0
        );

        assert.equal(
            interactedDetail.body?.reel?.dislikes,
            1
        );

        assert.equal(
            interactedDetail.body?.reel?.commentCount,
            0
        );

        assert.equal(
            interactedDetail.body?.reel?.myReaction,
            "dislike"
        );

        assert.equal(
            interactedDetail.body?.reel?.isSaved,
            true
        );


        const savedDb =
            await pool.query(
                `SELECT COUNT(*)::int AS count
                 FROM saved_reels
                 WHERE account_id = $1
                   AND reel_id = $2`,
                [
                    anonymous.accountId,
                    reelId
                ]
            );

        assert.equal(
            savedDb.rows[0].count,
            1
        );


        /*
         * Unsave.
         */
        const unsave =
            await apiJson(
                `/api/reels/${reelId}/save`,
                "DELETE",
                {},
                anonymous.token
            );

        assert.equal(
            unsave.status,
            200,
            JSON.stringify(unsave.body)
        );

        assert.equal(
            unsave.body?.saved,
            false
        );

        assert.equal(
            unsave.body?.removed,
            true
        );


        /*
         * Remove reaction.
         */
        const removeReaction =
            await apiJson(
                `/api/reels/${reelId}/reaction`,
                "DELETE",
                {},
                anonymous.token
            );

        assert.equal(
            removeReaction.status,
            200,
            JSON.stringify(removeReaction.body)
        );

        assert.equal(
            removeReaction.body?.removed,
            true
        );

        assert.equal(
            removeReaction.body?.likes,
            0
        );

        assert.equal(
            removeReaction.body?.dislikes,
            0
        );


        /*
         * Feed must also expose the viewer state.
         */
        const feed =
            await apiGet(
                "/api/reels?limit=50",
                anonymous.token
            );

        assert.equal(
            feed.status,
            200,
            JSON.stringify(feed.body)
        );

        const feedReel =
            feed.body.reels.find(
                item => item.id === reelId
            );

        assert.ok(feedReel);

        assert.equal(
            feedReel.likes,
            0
        );

        assert.equal(
            feedReel.dislikes,
            0
        );

        assert.equal(
            feedReel.commentCount,
            0
        );

        assert.equal(
            feedReel.myReaction,
            null
        );

        assert.equal(
            feedReel.isSaved,
            false
        );


        const finalReaction =
            await pool.query(
                `SELECT 1
                 FROM reel_reactions
                 WHERE account_id = $1
                   AND reel_id = $2`,
                [
                    anonymous.accountId,
                    reelId
                ]
            );

        assert.equal(
            finalReaction.rowCount,
            0
        );

        const finalNotification =
            await pool.query(
                `SELECT 1
                 FROM notifications
                 WHERE actor_account_id = $1
                   AND reel_id = $2
                   AND type IN ('like', 'dislike')`,
                [
                    anonymous.accountId,
                    reelId
                ]
            );

        assert.equal(
            finalNotification.rowCount,
            0
        );

        await assertTempDirectoryEmpty();
    }
);


test(
    "Reel comments and replies preserve threading, anonymous identity, notifications and deletion",
    async () => {
        const owner =
            await createVerifiedNormalUser();

        const anonymous =
            await createVerifiedAnonymousUser();

        const inputPath =
            path.join(
                TEST_INPUT_ROOT,
                "comments-reel-3s.mp4"
            );

        await generateVideo(
            inputPath,
            3,
            "color=c=yellow:size=720x1280:rate=30"
        );

        const upload =
            await uploadApprovedReel(
                inputPath,
                owner.token,
                "Comments test Reel"
            );

        assert.equal(
            upload.status,
            201,
            JSON.stringify(upload.body)
        );

        const reelId =
            upload.body.reel.id;


        /*
         * Reel owner creates a normal top-level comment.
         * This must not generate a self-notification.
         */
        const ownerComment =
            await apiJson(
                `/api/reels/${reelId}/comments`,
                "POST",
                {
                    content:
                        "Owner comment"
                },
                owner.token
            );

        assert.equal(
            ownerComment.status,
            201,
            JSON.stringify(ownerComment.body)
        );

        assert.equal(
            ownerComment.body?.comment
                ?.author?.type,
            "normal"
        );

        const ownerCommentId =
            ownerComment.body.comment.id;


        /*
         * Anonymous user adds a top-level comment.
         */
        const anonymousComment =
            await apiJson(
                `/api/reels/${reelId}/comments`,
                "POST",
                {
                    content:
                        "Anonymous comment"
                },
                anonymous.token
            );

        assert.equal(
            anonymousComment.status,
            201,
            JSON.stringify(
                anonymousComment.body
            )
        );

        assert.equal(
            anonymousComment.body?.comment
                ?.author?.type,
            "anonymous"
        );

        assert.ok(
            anonymousComment.body?.comment
                ?.author?.alias
        );

        const anonymousAlias =
            anonymousComment.body.comment
                .author.alias;

        const anonymousCommentId =
            anonymousComment.body.comment.id;

        assert.equal(
            JSON.stringify(
                anonymousComment.body
            ).includes(
                anonymous.accountId
            ),
            false,
            "Anonymous account UUID leaked in comment response"
        );


        /*
         * The anonymous user replies to the
         * owner's comment.
         */
        const anonymousReply =
            await apiJson(
                `/api/reels/${reelId}/comments`,
                "POST",
                {
                    content:
                        "Anonymous reply",
                    parentCommentId:
                        ownerCommentId
                },
                anonymous.token
            );

        assert.equal(
            anonymousReply.status,
            201,
            JSON.stringify(
                anonymousReply.body
            )
        );

        assert.equal(
            anonymousReply.body?.comment
                ?.parentCommentId,
            ownerCommentId
        );

        assert.equal(
            anonymousReply.body?.comment
                ?.author?.type,
            "anonymous"
        );

        /*
         * Same anonymous account + same Reel
         * must reuse exactly the same alias.
         */
        assert.equal(
            anonymousReply.body.comment
                .author.alias,
            anonymousAlias
        );

        const replyId =
            anonymousReply.body.comment.id;


        /*
         * DB must reference the same contextual
         * anonymous alias for both comments.
         */
        const aliasRows =
            await pool.query(
                `SELECT
                    rc.id,
                    rc.anonymous_alias_id,
                    aa.context_id,
                    aa.public_alias
                 FROM reel_comments rc
                 JOIN anonymous_aliases aa
                   ON aa.id =
                      rc.anonymous_alias_id
                 WHERE rc.id IN ($1, $2)
                 ORDER BY rc.id`,
                [
                    anonymousCommentId,
                    replyId
                ]
            );

        assert.equal(
            aliasRows.rowCount,
            2
        );

        assert.equal(
            aliasRows.rows[0]
                .anonymous_alias_id,
            aliasRows.rows[1]
                .anonymous_alias_id
        );

        for (
            const row of aliasRows.rows
        ) {
            assert.equal(
                row.context_id,
                reelId
            );

            assert.equal(
                row.public_alias,
                anonymousAlias
            );
        }


        /*
         * Top-level anonymous comment must notify
         * the Reel owner with type=comment.
         */
        const commentNotification =
            await pool.query(
                `SELECT
                    type,
                    actor_account_id,
                    actor_anonymous_alias_id,
                    reel_id,
                    reel_comment_id
                 FROM notifications
                 WHERE recipient_account_id = $1
                   AND actor_account_id = $2
                   AND reel_id = $3
                   AND reel_comment_id = $4`,
                [
                    owner.accountId,
                    anonymous.accountId,
                    reelId,
                    anonymousCommentId
                ]
            );

        assert.equal(
            commentNotification.rowCount,
            1
        );

        assert.equal(
            commentNotification.rows[0].type,
            "comment"
        );

        assert.equal(
            commentNotification.rows[0]
                .actor_anonymous_alias_id,
            aliasRows.rows[0]
                .anonymous_alias_id
        );


        /*
         * Anonymous reply to owner's comment
         * must generate a reply notification.
         */
        const replyNotification =
            await pool.query(
                `SELECT
                    type,
                    actor_anonymous_alias_id
                 FROM notifications
                 WHERE recipient_account_id = $1
                   AND actor_account_id = $2
                   AND reel_id = $3
                   AND reel_comment_id = $4`,
                [
                    owner.accountId,
                    anonymous.accountId,
                    reelId,
                    replyId
                ]
            );

        assert.equal(
            replyNotification.rowCount,
            1
        );

        assert.equal(
            replyNotification.rows[0].type,
            "reply"
        );

        assert.equal(
            replyNotification.rows[0]
                .actor_anonymous_alias_id,
            aliasRows.rows[0]
                .anonymous_alias_id
        );


        /*
         * Three live comments should now be
         * reflected by Reel detail.
         */
        const beforeDeleteDetail =
            await apiGet(
                `/api/reels/${reelId}`,
                anonymous.token
            );

        assert.equal(
            beforeDeleteDetail.status,
            200
        );

        assert.equal(
            beforeDeleteDetail.body?.reel
                ?.commentCount,
            3
        );


        /*
         * Make comment ordering deterministic
         * so cursor pagination is testable.
         */
        await pool.query(
            `UPDATE reel_comments
             SET created_at =
                 CASE
                     WHEN id = $1
                         THEN '2099-02-01T00:00:00Z'
                     WHEN id = $2
                         THEN '2099-02-02T00:00:00Z'
                     WHEN id = $3
                         THEN '2099-02-03T00:00:00Z'
                     ELSE created_at
                 END
             WHERE id IN ($1, $2, $3)`,
            [
                ownerCommentId,
                anonymousCommentId,
                replyId
            ]
        );


        /*
         * First page contains the first two comments.
         */
        const pageOne =
            await apiGet(
                `/api/reels/${reelId}/comments?limit=2`,
                anonymous.token
            );

        assert.equal(
            pageOne.status,
            200,
            JSON.stringify(pageOne.body)
        );

        assert.equal(
            pageOne.body?.comments?.length,
            2
        );

        assert.equal(
            pageOne.body.comments[0].id,
            ownerCommentId
        );

        assert.equal(
            pageOne.body.comments[1].id,
            anonymousCommentId
        );

        assert.equal(
            pageOne.body?.pagination
                ?.hasMore,
            true
        );

        assert.ok(
            pageOne.body?.pagination
                ?.nextCursor
        );

        assert.equal(
            JSON.stringify(
                pageOne.body
            ).includes(
                anonymous.accountId
            ),
            false,
            "Anonymous account UUID leaked in comment feed"
        );


        /*
         * Cursor continues to the reply.
         */
        const pageTwo =
            await apiGet(
                `/api/reels/${reelId}/comments?limit=2&cursor=${
                    encodeURIComponent(
                        pageOne.body.pagination
                            .nextCursor
                    )
                }`,
                anonymous.token
            );

        assert.equal(
            pageTwo.status,
            200,
            JSON.stringify(pageTwo.body)
        );

        assert.equal(
            pageTwo.body?.comments?.length,
            1
        );

        assert.equal(
            pageTwo.body.comments[0].id,
            replyId
        );

        assert.equal(
            pageTwo.body.comments[0]
                .parentCommentId,
            ownerCommentId
        );

        assert.equal(
            pageTwo.body.comments[0]
                .author?.alias,
            anonymousAlias
        );


        /*
         * Anonymous user edits their reply.
         */
        const edit =
            await apiJson(
                `/api/reels/comments/${replyId}`,
                "PATCH",
                {
                    content:
                        "Edited anonymous reply"
                },
                anonymous.token
            );

        assert.equal(
            edit.status,
            200,
            JSON.stringify(edit.body)
        );

        assert.equal(
            edit.body?.comment?.content,
            "Edited anonymous reply"
        );

        const editedDb =
            await pool.query(
                `SELECT content
                 FROM reel_comments
                 WHERE id = $1`,
                [replyId]
            );

        assert.equal(
            editedDb.rows[0].content,
            "Edited anonymous reply"
        );


        /*
         * Delete the reply.
         * This is a soft-delete and its notification
         * must disappear.
         */
        const remove =
            await apiJson(
                `/api/reels/comments/${replyId}`,
                "DELETE",
                {},
                anonymous.token
            );

        assert.equal(
            remove.status,
            200,
            JSON.stringify(remove.body)
        );

        assert.equal(
            remove.body?.deleted,
            true
        );

        const deletedDb =
            await pool.query(
                `SELECT deleted_at
                 FROM reel_comments
                 WHERE id = $1`,
                [replyId]
            );

        assert.ok(
            deletedDb.rows[0].deleted_at
        );

        const removedReplyNotification =
            await pool.query(
                `SELECT 1
                 FROM notifications
                 WHERE reel_comment_id = $1`,
                [replyId]
            );

        assert.equal(
            removedReplyNotification.rowCount,
            0
        );


        /*
         * The original top-level comment notification
         * must remain.
         */
        const remainingCommentNotification =
            await pool.query(
                `SELECT 1
                 FROM notifications
                 WHERE reel_comment_id = $1
                   AND type = 'comment'`,
                [anonymousCommentId]
            );

        assert.equal(
            remainingCommentNotification.rowCount,
            1
        );


        /*
         * commentCount ignores deleted comments.
         */
        const afterDeleteDetail =
            await apiGet(
                `/api/reels/${reelId}`,
                anonymous.token
            );

        assert.equal(
            afterDeleteDetail.status,
            200
        );

        assert.equal(
            afterDeleteDetail.body?.reel
                ?.commentCount,
            2
        );


        /*
         * Deleted reply must no longer appear
         * in the public comment stream.
         */
        const finalComments =
            await apiGet(
                `/api/reels/${reelId}/comments?limit=50`
            );

        assert.equal(
            finalComments.status,
            200
        );

        assert.equal(
            finalComments.body.comments
                .some(
                    comment =>
                        comment.id === replyId
                ),
            false
        );

        await assertTempDirectoryEmpty();
    }
);


test(
    "Reel and Reel-comment reports appear correctly in moderation queue",
    async () => {
        /*
         * Anonymous creator lets us verify that
         * moderator target rendering preserves
         * contextual anonymous identity.
         */
        const creator =
            await createVerifiedAnonymousUser();

        const admin =
            await createVerifiedNormalUser();


        /*
         * Promote the normal account and log in
         * again so the new token contains admin role.
         */
        const promote =
            await pool.query(
                `UPDATE accounts
                 SET role = 'admin'
                 WHERE id = $1
                 RETURNING role`,
                [admin.accountId]
            );

        assert.equal(
            promote.rows[0].role,
            "admin"
        );

        const adminLogin =
            await apiJson(
                "/api/auth/login",
                "POST",
                {
                    email: admin.email,
                    password: admin.password
                }
            );

        assert.equal(
            adminLogin.status,
            200,
            JSON.stringify(adminLogin.body)
        );

        const adminToken =
            adminLogin.body.accessToken;

        assert.ok(adminToken);


        /*
         * Anonymous creator uploads a Reel.
         */
        const inputPath =
            path.join(
                TEST_INPUT_ROOT,
                "report-moderation-reel-3s.mp4"
            );

        await generateVideo(
            inputPath,
            3,
            "color=c=purple:size=720x1280:rate=30"
        );

        const upload =
            await uploadApprovedReel(
                inputPath,
                creator.token,
                "Anonymous report target"
            );

        assert.equal(
            upload.status,
            201,
            JSON.stringify(upload.body)
        );

        const reelId =
            upload.body.reel.id;

        const reelAlias =
            upload.body.reel.author.alias;

        assert.equal(
            upload.body.reel.author.type,
            "anonymous"
        );

        assert.ok(reelAlias);


        /*
         * Creator adds an anonymous Reel comment.
         */
        const comment =
            await apiJson(
                `/api/reels/${reelId}/comments`,
                "POST",
                {
                    content:
                        "Anonymous moderation target comment"
                },
                creator.token
            );

        assert.equal(
            comment.status,
            201,
            JSON.stringify(comment.body)
        );

        const reelCommentId =
            comment.body.comment.id;

        assert.equal(
            comment.body.comment.author.type,
            "anonymous"
        );

        assert.equal(
            comment.body.comment.author.alias,
            reelAlias
        );


        /*
         * Report the Reel.
         */
        const reelReport =
            await apiJson(
                "/api/reports",
                "POST",
                {
                    reelId,
                    reason: "spam",
                    details:
                        "Reel moderation queue test"
                },
                adminToken
            );

        assert.equal(
            reelReport.status,
            201,
            JSON.stringify(reelReport.body)
        );

        assert.equal(
            reelReport.body.report.reelId,
            reelId
        );

        assert.equal(
            reelReport.body.report.reelCommentId,
            null
        );

        const reelReportId =
            reelReport.body.report.id;


        /*
         * Duplicate active report must be blocked.
         */
        const duplicate =
            await apiJson(
                "/api/reports",
                "POST",
                {
                    reelId,
                    reason: "spam"
                },
                adminToken
            );

        assert.equal(
            duplicate.status,
            409,
            JSON.stringify(duplicate.body)
        );


        /*
         * Report the Reel comment separately.
         */
        const commentReport =
            await apiJson(
                "/api/reports",
                "POST",
                {
                    reelCommentId,
                    reason: "harassment",
                    details:
                        "Reel comment moderation queue test"
                },
                adminToken
            );

        assert.equal(
            commentReport.status,
            201,
            JSON.stringify(commentReport.body)
        );

        assert.equal(
            commentReport.body.report.reelId,
            null
        );

        assert.equal(
            commentReport.body.report.reelCommentId,
            reelCommentId
        );

        const commentReportId =
            commentReport.body.report.id;


        /*
         * Supplying more than one target must fail.
         */
        const invalidMultiTarget =
            await apiJson(
                "/api/reports",
                "POST",
                {
                    reelId,
                    reelCommentId,
                    reason: "spam"
                },
                adminToken
            );

        assert.equal(
            invalidMultiTarget.status,
            400,
            JSON.stringify(
                invalidMultiTarget.body
            )
        );


        /*
         * Reel-only moderation filter.
         */
        const reelQueue =
            await apiGet(
                "/api/moderation/reports?status=pending&targetType=reel&limit=50",
                adminToken
            );

        assert.equal(
            reelQueue.status,
            200,
            JSON.stringify(reelQueue.body)
        );

        assert.equal(
            reelQueue.body.filters.targetType,
            "reel"
        );

        const queuedReel =
            reelQueue.body.reports.find(
                report =>
                    report.id === reelReportId
            );

        assert.ok(queuedReel);

        assert.equal(
            queuedReel.target.type,
            "reel"
        );

        assert.equal(
            queuedReel.target.id,
            reelId
        );

        assert.equal(
            queuedReel.target.caption,
            "Anonymous report target"
        );

        assert.equal(
            queuedReel.target.author.type,
            "anonymous"
        );

        assert.equal(
            queuedReel.target.author.alias,
            reelAlias
        );


        /*
         * Reel-comment-only moderation filter.
         */
        const commentQueue =
            await apiGet(
                "/api/moderation/reports?status=pending&targetType=reel_comment&limit=50",
                adminToken
            );

        assert.equal(
            commentQueue.status,
            200,
            JSON.stringify(commentQueue.body)
        );

        assert.equal(
            commentQueue.body.filters.targetType,
            "reel_comment"
        );

        const queuedComment =
            commentQueue.body.reports.find(
                report =>
                    report.id === commentReportId
            );

        assert.ok(queuedComment);

        assert.equal(
            queuedComment.target.type,
            "reel_comment"
        );

        assert.equal(
            queuedComment.target.id,
            reelCommentId
        );

        assert.equal(
            queuedComment.target.reelId,
            reelId
        );

        assert.equal(
            queuedComment.target.content,
            "Anonymous moderation target comment"
        );

        assert.equal(
            queuedComment.target.author.type,
            "anonymous"
        );

        assert.equal(
            queuedComment.target.author.alias,
            reelAlias
        );


        /*
         * Public reporting response must not expose
         * the anonymous creator's private account ID.
         *
         * Moderator queue MAY expose authorAccountId
         * because moderators need it for enforcement.
         */
        assert.equal(
            JSON.stringify(
                reelReport.body
            ).includes(
                creator.accountId
            ),
            false
        );

        assert.equal(
            JSON.stringify(
                commentReport.body
            ).includes(
                creator.accountId
            ),
            false
        );

        await assertTempDirectoryEmpty();
    }
);


test(
    "Reel reports support claim, dismiss, resolve and moderation audit history",
    async () => {
        const creator =
            await createVerifiedAnonymousUser();

        const admin =
            await createVerifiedNormalUser();


        /*
         * Promote admin and log in again so the
         * access token contains the admin role.
         */
        const promote =
            await pool.query(
                `UPDATE accounts
                 SET role = 'admin'
                 WHERE id = $1
                 RETURNING role`,
                [admin.accountId]
            );

        assert.equal(
            promote.rows[0].role,
            "admin"
        );

        const adminLogin =
            await apiJson(
                "/api/auth/login",
                "POST",
                {
                    email: admin.email,
                    password: admin.password
                }
            );

        assert.equal(
            adminLogin.status,
            200,
            JSON.stringify(adminLogin.body)
        );

        const adminToken =
            adminLogin.body.accessToken;

        assert.ok(adminToken);


        /*
         * Create anonymous Reel.
         */
        const inputPath =
            path.join(
                TEST_INPUT_ROOT,
                "moderation-actions-reel-3s.mp4"
            );

        await generateVideo(
            inputPath,
            3,
            "color=c=orange:size=720x1280:rate=30"
        );

        const upload =
            await uploadApprovedReel(
                inputPath,
                creator.token,
                "Moderation action test"
            );

        assert.equal(
            upload.status,
            201,
            JSON.stringify(upload.body)
        );

        const reelId =
            upload.body.reel.id;


        /*
         * Create Reel comment.
         */
        const comment =
            await apiJson(
                `/api/reels/${reelId}/comments`,
                "POST",
                {
                    content:
                        "Moderation action comment"
                },
                creator.token
            );

        assert.equal(
            comment.status,
            201,
            JSON.stringify(comment.body)
        );

        const reelCommentId =
            comment.body.comment.id;


        /*
         * Create two independent reports:
         *
         * Reel         -> claim -> dismiss
         * Reel comment -> claim -> resolve
         */
        const reelReport =
            await apiJson(
                "/api/reports",
                "POST",
                {
                    reelId,
                    reason: "spam",
                    details:
                        "Dismiss workflow test"
                },
                adminToken
            );

        assert.equal(
            reelReport.status,
            201,
            JSON.stringify(reelReport.body)
        );

        const reelReportId =
            reelReport.body.report.id;


        const commentReport =
            await apiJson(
                "/api/reports",
                "POST",
                {
                    reelCommentId,
                    reason: "harassment",
                    details:
                        "Resolve workflow test"
                },
                adminToken
            );

        assert.equal(
            commentReport.status,
            201,
            JSON.stringify(commentReport.body)
        );

        const commentReportId =
            commentReport.body.report.id;


        /*
         * CLAIM Reel report.
         */
        const claimReel =
            await apiJson(
                `/api/moderation/reports/${reelReportId}/claim`,
                "POST",
                {},
                adminToken
            );

        assert.equal(
            claimReel.status,
            200,
            JSON.stringify(claimReel.body)
        );

        assert.equal(
            claimReel.body.report.status,
            "reviewing"
        );

        assert.equal(
            claimReel.body.report.reelId,
            reelId
        );

        assert.equal(
            claimReel.body.report.reelCommentId,
            null
        );


        /*
         * DISMISS Reel report.
         */
        const dismiss =
            await apiJson(
                `/api/moderation/reports/${reelReportId}/dismiss`,
                "POST",
                {
                    note:
                        "No policy violation."
                },
                adminToken
            );

        assert.equal(
            dismiss.status,
            200,
            JSON.stringify(dismiss.body)
        );

        assert.equal(
            dismiss.body.report.status,
            "dismissed"
        );

        assert.equal(
            dismiss.body.report.actionTaken,
            "none"
        );


        /*
         * CLAIM Reel-comment report.
         */
        const claimComment =
            await apiJson(
                `/api/moderation/reports/${commentReportId}/claim`,
                "POST",
                {},
                adminToken
            );

        assert.equal(
            claimComment.status,
            200,
            JSON.stringify(claimComment.body)
        );

        assert.equal(
            claimComment.body.report.status,
            "reviewing"
        );

        assert.equal(
            claimComment.body.report.reelId,
            null
        );

        assert.equal(
            claimComment.body.report.reelCommentId,
            reelCommentId
        );


        /*
         * RESOLVE Reel-comment report without
         * punitive action.
         */
        const resolve =
            await apiJson(
                `/api/moderation/reports/${commentReportId}/resolve`,
                "POST",
                {
                    note:
                        "Reviewed manually."
                },
                adminToken
            );

        assert.equal(
            resolve.status,
            200,
            JSON.stringify(resolve.body)
        );

        assert.equal(
            resolve.body.report.status,
            "resolved"
        );

        assert.equal(
            resolve.body.report.actionTaken,
            "none"
        );

        const resolveTransparency = await pool.query(
            `SELECT
                report_id,
                decision_type,
                explanation,
                length(btrim(explanation)) AS explanation_length,
                affected_content_type,
                affected_content_id,
                decided_by_account_id
             FROM public.basubasa_moderation_transparency
             WHERE report_id = $1
               AND decision_type = 'report_upheld'`,
            [commentReportId]
        );

        assert.equal(resolveTransparency.rowCount, 1);
        const transparency = resolveTransparency.rows[0];
        assert.equal(transparency.report_id, commentReportId);
        assert.equal(transparency.decision_type, "report_upheld");
        assert.ok(transparency.explanation_length >= 20);
        assert.match(transparency.explanation, /Report upheld after review: Reviewed manually\./);
        assert.equal(transparency.affected_content_type, "reel_comment");
        assert.equal(transparency.affected_content_id, reelCommentId);
        assert.equal(transparency.decided_by_account_id, admin.accountId);

        const resolvedReport = await pool.query(
            `SELECT resolution_note, action_taken
             FROM reports
             WHERE id = $1`,
            [commentReportId]
        );
        assert.equal(resolvedReport.rowCount, 1);
        assert.equal(resolvedReport.rows[0].resolution_note, "Reviewed manually.");
        assert.equal(resolvedReport.rows[0].action_taken, "none");


        /*
         * Verify final report states directly.
         */
        const states =
            await pool.query(
                `SELECT
                    id,
                    status,
                    action_taken
                 FROM reports
                 WHERE id IN ($1, $2)`,
                [
                    reelReportId,
                    commentReportId
                ]
            );

        const stateMap =
            new Map(
                states.rows.map(
                    row => [row.id, row]
                )
            );

        assert.equal(
            stateMap.get(reelReportId).status,
            "dismissed"
        );

        assert.equal(
            stateMap.get(commentReportId).status,
            "resolved"
        );


        /*
         * Admin audit history for Reel report.
         */
        const reelHistory =
            await apiGet(
                `/api/moderation/actions?reportId=${reelReportId}&limit=50`,
                adminToken
            );

        assert.equal(
            reelHistory.status,
            200,
            JSON.stringify(reelHistory.body)
        );

        const reelActions =
            reelHistory.body.actions;

        assert.ok(
            Array.isArray(reelActions)
        );

        assert.ok(
            reelActions.some(
                action =>
                    action.action ===
                    "report_claimed"
            )
        );

        assert.ok(
            reelActions.some(
                action =>
                    action.action ===
                    "report_dismissed"
            )
        );

        for (
            const action of reelActions
        ) {
            assert.equal(
                action.reelId,
                reelId
            );

            assert.equal(
                action.reelCommentId,
                null
            );
        }


        /*
         * Audit history for Reel-comment report.
         */
        const commentHistory =
            await apiGet(
                `/api/moderation/actions?reportId=${commentReportId}&limit=50`,
                adminToken
            );

        assert.equal(
            commentHistory.status,
            200,
            JSON.stringify(commentHistory.body)
        );

        const commentActions =
            commentHistory.body.actions;

        assert.ok(
            commentActions.some(
                action =>
                    action.action ===
                    "report_claimed"
            )
        );

        assert.ok(
            commentActions.some(
                action =>
                    action.action ===
                    "report_resolved"
            )
        );

        for (
            const action of commentActions
        ) {
            assert.equal(
                action.reelId,
                null
            );

            assert.equal(
                action.reelCommentId,
                reelCommentId
            );
        }


        await assertTempDirectoryEmpty();
    }
);


test(
    "moderator removal soft-deletes Reel and Reel comment while preserving Reel media",
    async () => {
        const creator =
            await createVerifiedAnonymousUser();

        const admin =
            await createVerifiedNormalUser();


        /*
         * Promote admin and obtain a fresh token
         * carrying the admin role.
         */
        const promote =
            await pool.query(
                `UPDATE accounts
                 SET role = 'admin'
                 WHERE id = $1
                 RETURNING role`,
                [admin.accountId]
            );

        assert.equal(
            promote.rows[0].role,
            "admin"
        );

        const adminLogin =
            await apiJson(
                "/api/auth/login",
                "POST",
                {
                    email: admin.email,
                    password: admin.password
                }
            );

        assert.equal(
            adminLogin.status,
            200,
            JSON.stringify(adminLogin.body)
        );

        const adminToken =
            adminLogin.body.accessToken;

        assert.ok(adminToken);


        /*
         * -------------------------------------------------
         * PART 1: REMOVE AN ENTIRE REEL
         * -------------------------------------------------
         */

        const reelInput =
            path.join(
                TEST_INPUT_ROOT,
                "moderation-remove-reel-3s.mp4"
            );

        await generateVideo(
            reelInput,
            3,
            "color=c=blue:size=720x1280:rate=30"
        );

        const reelUpload =
            await uploadApprovedReel(
                reelInput,
                creator.token,
                "Reel scheduled for moderation removal"
            );

        assert.equal(
            reelUpload.status,
            201,
            JSON.stringify(reelUpload.body)
        );

        const reelId =
            reelUpload.body.reel.id;


        /*
         * Capture the associated media IDs before
         * moderation removes the Reel.
         */
        const reelBefore =
            await pool.query(
                `SELECT
                    video_media_id,
                    thumbnail_media_id,
                    deleted_at
                 FROM reels
                 WHERE id = $1`,
                [reelId]
            );

        assert.equal(
            reelBefore.rowCount,
            1
        );

        const videoMediaId =
            reelBefore.rows[0].video_media_id;

        const thumbnailMediaId =
            reelBefore.rows[0].thumbnail_media_id;

        assert.ok(videoMediaId);
        assert.ok(thumbnailMediaId);

        assert.equal(
            reelBefore.rows[0].deleted_at,
            null
        );


        /*
         * Report the Reel.
         */
        const reelReport =
            await apiJson(
                "/api/reports",
                "POST",
                {
                    reelId,
                    reason: "spam",
                    details:
                        "Automated Reel removal test"
                },
                adminToken
            );

        assert.equal(
            reelReport.status,
            201,
            JSON.stringify(reelReport.body)
        );

        const reelReportId =
            reelReport.body.report.id;


        /*
         * Claim it.
         */
        const reelClaim =
            await apiJson(
                `/api/moderation/reports/${reelReportId}/claim`,
                "POST",
                {},
                adminToken
            );

        assert.equal(
            reelClaim.status,
            200,
            JSON.stringify(reelClaim.body)
        );


        /*
         * Remove it.
         */
        const reelRemoval =
            await apiJson(
                `/api/moderation/reports/${reelReportId}/remove-content`,
                "POST",
                {
                    note:
                        "Removed by automated moderation test."
                },
                adminToken
            );

        assert.equal(
            reelRemoval.status,
            200,
            JSON.stringify(reelRemoval.body)
        );

        assert.equal(
            reelRemoval.body.removed,
            true
        );

        assert.equal(
            reelRemoval.body.target.type,
            "reel"
        );

        assert.equal(
            reelRemoval.body.target.id,
            reelId
        );

        assert.equal(
            reelRemoval.body.report.status,
            "resolved"
        );

        assert.equal(
            reelRemoval.body.report.actionTaken,
            "content_removed"
        );


        /*
         * Reel must be soft-deleted in DB.
         */
        const reelAfter =
            await pool.query(
                `SELECT deleted_at
                 FROM reels
                 WHERE id = $1`,
                [reelId]
            );

        assert.equal(
            reelAfter.rowCount,
            1
        );

        assert.ok(
            reelAfter.rows[0].deleted_at
        );


        /*
         * Public detail endpoint must no longer
         * expose the removed Reel.
         */
        const hiddenReel =
            await apiGet(
                `/api/reels/${reelId}`,
                creator.token
            );

        assert.equal(
            hiddenReel.status,
            404,
            JSON.stringify(hiddenReel.body)
        );


        /*
         * Moderation removal must NOT destroy the
         * underlying media asset records.
         */
        const mediaAfter =
            await pool.query(
                `SELECT COUNT(*)::int AS count
                 FROM media_assets
                 WHERE id IN ($1, $2)`,
                [
                    videoMediaId,
                    thumbnailMediaId
                ]
            );

        assert.equal(
            mediaAfter.rows[0].count,
            2
        );


        /*
         * Audit history must retain the Reel ID.
         */
        const reelHistory =
            await apiGet(
                `/api/moderation/actions?reportId=${reelReportId}&limit=50`,
                adminToken
            );

        assert.equal(
            reelHistory.status,
            200,
            JSON.stringify(reelHistory.body)
        );

        const reelRemovalAudit =
            reelHistory.body.actions.find(
                action =>
                    action.action ===
                    "content_removed"
            );

        assert.ok(reelRemovalAudit);

        assert.equal(
            reelRemovalAudit.reelId,
            reelId
        );

        assert.equal(
            reelRemovalAudit.reelCommentId,
            null
        );


        /*
         * -------------------------------------------------
         * PART 2: REMOVE ONLY A REEL COMMENT
         * -------------------------------------------------
         */

        const commentReelInput =
            path.join(
                TEST_INPUT_ROOT,
                "moderation-remove-comment-reel-3s.mp4"
            );

        await generateVideo(
            commentReelInput,
            3,
            "color=c=green:size=720x1280:rate=30"
        );

        const commentReelUpload =
            await uploadApprovedReel(
                commentReelInput,
                creator.token,
                "Reel whose comment will be removed"
            );

        assert.equal(
            commentReelUpload.status,
            201,
            JSON.stringify(commentReelUpload.body)
        );

        const commentReelId =
            commentReelUpload.body.reel.id;


        const comment =
            await apiJson(
                `/api/reels/${commentReelId}/comments`,
                "POST",
                {
                    content:
                        "Reel comment scheduled for moderation removal"
                },
                creator.token
            );

        assert.equal(
            comment.status,
            201,
            JSON.stringify(comment.body)
        );

        const reelCommentId =
            comment.body.comment.id;


        const commentReport =
            await apiJson(
                "/api/reports",
                "POST",
                {
                    reelCommentId,
                    reason: "harassment",
                    details:
                        "Automated Reel-comment removal test"
                },
                adminToken
            );

        assert.equal(
            commentReport.status,
            201,
            JSON.stringify(commentReport.body)
        );

        const commentReportId =
            commentReport.body.report.id;


        const commentClaim =
            await apiJson(
                `/api/moderation/reports/${commentReportId}/claim`,
                "POST",
                {},
                adminToken
            );

        assert.equal(
            commentClaim.status,
            200,
            JSON.stringify(commentClaim.body)
        );


        const commentRemoval =
            await apiJson(
                `/api/moderation/reports/${commentReportId}/remove-content`,
                "POST",
                {
                    note:
                        "Removed Reel comment during automated test."
                },
                adminToken
            );

        assert.equal(
            commentRemoval.status,
            200,
            JSON.stringify(commentRemoval.body)
        );

        assert.equal(
            commentRemoval.body.target.type,
            "reel_comment"
        );

        assert.equal(
            commentRemoval.body.target.id,
            reelCommentId
        );

        assert.equal(
            commentRemoval.body.report.actionTaken,
            "content_removed"
        );


        /*
         * Comment is soft-deleted.
         */
        const removedComment =
            await pool.query(
                `SELECT deleted_at
                 FROM reel_comments
                 WHERE id = $1`,
                [reelCommentId]
            );

        assert.equal(
            removedComment.rowCount,
            1
        );

        assert.ok(
            removedComment.rows[0].deleted_at
        );


        /*
         * Parent Reel itself must remain live.
         */
        const parentReel =
            await apiGet(
                `/api/reels/${commentReelId}`,
                creator.token
            );

        assert.equal(
            parentReel.status,
            200,
            JSON.stringify(parentReel.body)
        );


        /*
         * Removed comment must disappear from the
         * public Reel comment listing.
         */
        const publicComments =
            await apiGet(
                `/api/reels/${commentReelId}/comments?limit=50`,
                creator.token
            );

        assert.equal(
            publicComments.status,
            200,
            JSON.stringify(publicComments.body)
        );

        assert.equal(
            publicComments.body.comments.some(
                item =>
                    item.id ===
                    reelCommentId
            ),
            false
        );


        /*
         * Audit history must retain the exact
         * Reel-comment target.
         */
        const commentHistory =
            await apiGet(
                `/api/moderation/actions?reportId=${commentReportId}&limit=50`,
                adminToken
            );

        assert.equal(
            commentHistory.status,
            200,
            JSON.stringify(commentHistory.body)
        );

        const commentRemovalAudit =
            commentHistory.body.actions.find(
                action =>
                    action.action ===
                    "content_removed"
            );

        assert.ok(commentRemovalAudit);

        assert.equal(
            commentRemovalAudit.reelId,
            null
        );

        assert.equal(
            commentRemovalAudit.reelCommentId,
            reelCommentId
        );


        await assertTempDirectoryEmpty();
    }
);


test(
    "Reel moderation can restrict, suspend and ban the correct reported authors",
    async () => {
        const admin =
            await createVerifiedNormalUser();

        const restrictTarget =
            await createVerifiedNormalUser();

        const suspendReelOwner =
            await createVerifiedNormalUser();

        const suspendCommentAuthor =
            await createVerifiedNormalUser();

        const banTarget =
            await createVerifiedNormalUser();


        /*
         * Promote moderator account to admin and
         * obtain a fresh admin token.
         */
        const promote =
            await pool.query(
                `UPDATE accounts
                 SET role = 'admin'
                 WHERE id = $1
                 RETURNING role`,
                [admin.accountId]
            );

        assert.equal(
            promote.rows[0].role,
            "admin"
        );

        const adminLogin =
            await apiJson(
                "/api/auth/login",
                "POST",
                {
                    email: admin.email,
                    password: admin.password
                }
            );

        assert.equal(
            adminLogin.status,
            200,
            JSON.stringify(adminLogin.body)
        );

        const adminToken =
            adminLogin.body.accessToken;

        assert.ok(adminToken);


        /*
         * =================================================
         * 1. RESTRICT AUTHOR OF A REPORTED REEL
         * =================================================
         */

        const restrictInput =
            path.join(
                TEST_INPUT_ROOT,
                "moderation-restrict-reel-3s.mp4"
            );

        await generateVideo(
            restrictInput,
            3,
            "color=c=red:size=720x1280:rate=30"
        );

        const restrictUpload =
            await uploadApprovedReel(
                restrictInput,
                restrictTarget.token,
                "Reel restriction target"
            );

        assert.equal(
            restrictUpload.status,
            201,
            JSON.stringify(restrictUpload.body)
        );

        const restrictReelId =
            restrictUpload.body.reel.id;


        const restrictReport =
            await apiJson(
                "/api/reports",
                "POST",
                {
                    reelId: restrictReelId,
                    reason: "spam",
                    details:
                        "Automated Reel restriction test"
                },
                adminToken
            );

        assert.equal(
            restrictReport.status,
            201,
            JSON.stringify(restrictReport.body)
        );

        const restrictReportId =
            restrictReport.body.report.id;


        const restrictClaim =
            await apiJson(
                `/api/moderation/reports/${restrictReportId}/claim`,
                "POST",
                {},
                adminToken
            );

        assert.equal(
            restrictClaim.status,
            200,
            JSON.stringify(restrictClaim.body)
        );


        const restrictAction =
            await apiJson(
                `/api/moderation/reports/${restrictReportId}/restrict-account`,
                "POST",
                {
                    note:
                        "Restricted during automated Reel moderation test."
                },
                adminToken
            );

        assert.equal(
            restrictAction.status,
            200,
            JSON.stringify(restrictAction.body)
        );

        assert.equal(
            restrictAction.body.account.id,
            restrictTarget.accountId
        );

        assert.equal(
            restrictAction.body.account.status,
            "restricted"
        );

        assert.equal(
            restrictAction.body.report.status,
            "resolved"
        );

        assert.equal(
            restrictAction.body.report.actionTaken,
            "account_restricted"
        );


        const restrictedDb =
            await pool.query(
                `SELECT status
                 FROM accounts
                 WHERE id = $1`,
                [restrictTarget.accountId]
            );

        assert.equal(
            restrictedDb.rows[0].status,
            "restricted"
        );


        const restrictHistory =
            await apiGet(
                `/api/moderation/actions?reportId=${restrictReportId}&limit=50`,
                adminToken
            );

        assert.equal(
            restrictHistory.status,
            200,
            JSON.stringify(restrictHistory.body)
        );

        const restrictedAudit =
            restrictHistory.body.actions.find(
                action =>
                    action.action ===
                    "account_restricted"
            );

        assert.ok(restrictedAudit);

        assert.equal(
            restrictedAudit.targetAccountId,
            restrictTarget.accountId
        );

        assert.equal(
            restrictedAudit.reelId,
            restrictReelId
        );

        assert.equal(
            restrictedAudit.reelCommentId,
            null
        );


        /*
         * =================================================
         * 2. SUSPEND AUTHOR OF A REEL COMMENT
         *
         * Reel owner and comment author are DIFFERENT.
         * This proves moderation resolves the comment
         * author rather than the Reel owner.
         * =================================================
         */

        const suspendInput =
            path.join(
                TEST_INPUT_ROOT,
                "moderation-suspend-comment-reel-3s.mp4"
            );

        await generateVideo(
            suspendInput,
            3,
            "color=c=yellow:size=720x1280:rate=30"
        );

        const suspendUpload =
            await uploadApprovedReel(
                suspendInput,
                suspendReelOwner.token,
                "Reel owned by someone else"
            );

        assert.equal(
            suspendUpload.status,
            201,
            JSON.stringify(suspendUpload.body)
        );

        const suspendReelId =
            suspendUpload.body.reel.id;


        const suspendComment =
            await apiJson(
                `/api/reels/${suspendReelId}/comments`,
                "POST",
                {
                    content:
                        "Comment whose author will be suspended"
                },
                suspendCommentAuthor.token
            );

        assert.equal(
            suspendComment.status,
            503,
            JSON.stringify(suspendComment.body)
        );
        assert.equal(
            suspendComment.body?.error,
            "Reel Comment identity schema is not ready"
        );

        const suspendCommentFixture = await pool.query(
            `INSERT INTO reel_comments
                (reel_id, account_id, anonymous_alias_id,
                 parent_comment_id, content, author_mode)
             VALUES ($1, $2, NULL, NULL, $3, 'normal')
             RETURNING id`,
            [
                suspendReelId,
                suspendCommentAuthor.accountId,
                "Comment whose author will be suspended"
            ]
        );

        assert.equal(suspendCommentFixture.rowCount, 1);
        const suspendCommentId = suspendCommentFixture.rows[0].id;


        const suspendReport =
            await apiJson(
                "/api/reports",
                "POST",
                {
                    reelCommentId:
                        suspendCommentId,

                    reason:
                        "harassment",

                    details:
                        "Automated Reel-comment suspension test"
                },
                adminToken
            );

        assert.equal(
            suspendReport.status,
            201,
            JSON.stringify(suspendReport.body)
        );

        const suspendReportId =
            suspendReport.body.report.id;


        const suspendClaim =
            await apiJson(
                `/api/moderation/reports/${suspendReportId}/claim`,
                "POST",
                {},
                adminToken
            );

        assert.equal(
            suspendClaim.status,
            200,
            JSON.stringify(suspendClaim.body)
        );


        const suspendAction =
            await apiJson(
                `/api/moderation/reports/${suspendReportId}/suspend-account`,
                "POST",
                {
                    durationHours: 24,
                    note:
                        "Suspended during automated Reel-comment moderation test."
                },
                adminToken
            );

        assert.equal(
            suspendAction.status,
            200,
            JSON.stringify(suspendAction.body)
        );

        assert.equal(
            suspendAction.body.account.id,
            suspendCommentAuthor.accountId
        );

        assert.equal(
            suspendAction.body.account.status,
            "suspended"
        );

        assert.ok(
            suspendAction.body.account.suspendedUntil
        );

        assert.equal(
            suspendAction.body.report.actionTaken,
            "account_suspended"
        );


        /*
         * Verify the comment author was suspended,
         * while the Reel owner remains active.
         */
        const suspensionStates =
            await pool.query(
                `SELECT id, status
                 FROM accounts
                 WHERE id IN ($1, $2)`,
                [
                    suspendReelOwner.accountId,
                    suspendCommentAuthor.accountId
                ]
            );

        const suspensionMap =
            new Map(
                suspensionStates.rows.map(
                    row => [
                        row.id,
                        row.status
                    ]
                )
            );

        assert.equal(
            suspensionMap.get(
                suspendCommentAuthor.accountId
            ),
            "suspended"
        );

        assert.equal(
            suspensionMap.get(
                suspendReelOwner.accountId
            ),
            "active"
        );


        const suspendHistory =
            await apiGet(
                `/api/moderation/actions?reportId=${suspendReportId}&limit=50`,
                adminToken
            );

        assert.equal(
            suspendHistory.status,
            200,
            JSON.stringify(suspendHistory.body)
        );

        const suspendedAudit =
            suspendHistory.body.actions.find(
                action =>
                    action.action ===
                    "account_suspended"
            );

        assert.ok(suspendedAudit);

        assert.equal(
            suspendedAudit.targetAccountId,
            suspendCommentAuthor.accountId
        );

        assert.equal(
            suspendedAudit.reelId,
            null
        );

        assert.equal(
            suspendedAudit.reelCommentId,
            suspendCommentId
        );


        /*
         * =================================================
         * 3. BAN AUTHOR OF A REPORTED REEL
         * =================================================
         */

        const banInput =
            path.join(
                TEST_INPUT_ROOT,
                "moderation-ban-reel-3s.mp4"
            );

        await generateVideo(
            banInput,
            3,
            "color=c=black:size=720x1280:rate=30"
        );

        const banUpload =
            await uploadApprovedReel(
                banInput,
                banTarget.token,
                "Reel ban target"
            );

        assert.equal(
            banUpload.status,
            201,
            JSON.stringify(banUpload.body)
        );

        const banReelId =
            banUpload.body.reel.id;


        const banReport =
            await apiJson(
                "/api/reports",
                "POST",
                {
                    reelId: banReelId,
                    reason: "spam",
                    details:
                        "Automated Reel ban test"
                },
                adminToken
            );

        assert.equal(
            banReport.status,
            201,
            JSON.stringify(banReport.body)
        );

        const banReportId =
            banReport.body.report.id;


        const banClaim =
            await apiJson(
                `/api/moderation/reports/${banReportId}/claim`,
                "POST",
                {},
                adminToken
            );

        assert.equal(
            banClaim.status,
            200,
            JSON.stringify(banClaim.body)
        );


        const banAction =
            await apiJson(
                `/api/moderation/reports/${banReportId}/ban-account`,
                "POST",
                {
                    note:
                        "Banned during automated Reel moderation test."
                },
                adminToken
            );

        assert.equal(
            banAction.status,
            200,
            JSON.stringify(banAction.body)
        );

        assert.equal(
            banAction.body.account.id,
            banTarget.accountId
        );

        assert.equal(
            banAction.body.account.status,
            "banned"
        );

        assert.equal(
            banAction.body.report.status,
            "resolved"
        );

        assert.equal(
            banAction.body.report.actionTaken,
            "account_banned"
        );


        const bannedDb =
            await pool.query(
                `SELECT status
                 FROM accounts
                 WHERE id = $1`,
                [banTarget.accountId]
            );

        assert.equal(
            bannedDb.rows[0].status,
            "banned"
        );


        const banHistory =
            await apiGet(
                `/api/moderation/actions?reportId=${banReportId}&limit=50`,
                adminToken
            );

        assert.equal(
            banHistory.status,
            200,
            JSON.stringify(banHistory.body)
        );

        const bannedAudit =
            banHistory.body.actions.find(
                action =>
                    action.action ===
                    "account_banned"
            );

        assert.ok(bannedAudit);

        assert.equal(
            bannedAudit.targetAccountId,
            banTarget.accountId
        );

        assert.equal(
            bannedAudit.reelId,
            banReelId
        );

        assert.equal(
            bannedAudit.reelCommentId,
            null
        );


        await assertTempDirectoryEmpty();
    }
);


test(
    "Reel comments support KLIPY GIFs while preserving text comments and anonymous identity",
    async () => {
        const owner =
            await createVerifiedNormalUser();

        const commenter =
            await createVerifiedAnonymousUser();


        /*
         * Create a Reel owned by a normal account.
         */
        const inputPath =
            path.join(
                TEST_INPUT_ROOT,
                "gif-comment-reel-3s.mp4"
            );

        await generateVideo(
            inputPath,
            3,
            "color=c=cyan:size=720x1280:rate=30"
        );

        const upload =
            await uploadApprovedReel(
                inputPath,
                owner.token,
                "GIF comment test Reel"
            );

        assert.equal(
            upload.status,
            201,
            JSON.stringify(upload.body)
        );

        const reelId =
            upload.body.reel.id;


        /*
         * Existing text-comment behavior must
         * continue working unchanged.
         */
        const textComment =
            await apiJson(
                `/api/reels/${reelId}/comments`,
                "POST",
                {
                    content:
                        "Normal text comment still works"
                },
                commenter.token
            );

        assert.equal(
            textComment.status,
            201,
            JSON.stringify(textComment.body)
        );

        assert.equal(
            textComment.body.comment.content,
            "Normal text comment still works"
        );

        assert.equal(
            textComment.body.comment.author.type,
            "anonymous"
        );

        const alias =
            textComment.body.comment.author.alias;

        assert.ok(alias);


        /*
         * GIF-only comment.
         *
         * These URLs intentionally use an allowed
         * KLIPY delivery hostname. No network
         * request is made by the backend.
         */
        const gifData = {
            provider: "klipy",
            id: "test-gif-123",
            url:
                "https://static.klipy.com/test/gif-123.gif",
            previewUrl:
                "https://static.klipy.com/test/gif-123-preview.webp"
        };

        const gifComment =
            await apiJson(
                `/api/reels/${reelId}/comments`,
                "POST",
                {
                    gif: gifData
                },
                commenter.token
            );

        assert.equal(
            gifComment.status,
            201,
            JSON.stringify(gifComment.body)
        );

        const gifCommentId =
            gifComment.body.comment.id;

        assert.ok(gifCommentId);

        assert.equal(
            gifComment.body.comment.content,
            null
        );

        assert.deepEqual(
            gifComment.body.comment.gif,
            gifData
        );

        assert.equal(
            gifComment.body.comment.author.type,
            "anonymous"
        );

        /*
         * Same anonymous account + same Reel
         * must reuse the same contextual alias.
         */
        assert.equal(
            gifComment.body.comment.author.alias,
            alias
        );


        /*
         * Verify exact DB representation.
         */
        const stored =
            await pool.query(
                `SELECT
                    content,
                    gif_provider,
                    gif_provider_id,
                    gif_url,
                    gif_preview_url
                 FROM reel_comments
                 WHERE id = $1`,
                [gifCommentId]
            );

        assert.equal(
            stored.rowCount,
            1
        );

        assert.equal(
            stored.rows[0].content,
            null
        );

        assert.equal(
            stored.rows[0].gif_provider,
            "klipy"
        );

        assert.equal(
            stored.rows[0].gif_provider_id,
            gifData.id
        );

        assert.equal(
            stored.rows[0].gif_url,
            gifData.url
        );

        assert.equal(
            stored.rows[0].gif_preview_url,
            gifData.previewUrl
        );


        /*
         * Comment listing must expose the
         * structured public GIF object.
         */
        const listing =
            await apiGet(
                `/api/reels/${reelId}/comments?limit=50`,
                owner.token
            );

        assert.equal(
            listing.status,
            200,
            JSON.stringify(listing.body)
        );

        const listedText =
            listing.body.comments.find(
                item =>
                    item.id ===
                    textComment.body.comment.id
            );

        const listedGif =
            listing.body.comments.find(
                item =>
                    item.id ===
                    gifCommentId
            );

        assert.ok(listedText);
        assert.ok(listedGif);

        assert.equal(
            listedText.content,
            "Normal text comment still works"
        );

        assert.equal(
            listedText.gif,
            null
        );

        assert.equal(
            listedGif.content,
            null
        );

        assert.deepEqual(
            listedGif.gif,
            gifData
        );

        assert.equal(
            listedGif.author.type,
            "anonymous"
        );

        assert.equal(
            listedGif.author.alias,
            alias
        );


        /*
         * Empty comments are invalid.
         */
        const empty =
            await apiJson(
                `/api/reels/${reelId}/comments`,
                "POST",
                {},
                commenter.token
            );

        assert.equal(
            empty.status,
            400,
            JSON.stringify(empty.body)
        );


        /*
         * Text + GIF together is invalid.
         */
        const mixed =
            await apiJson(
                `/api/reels/${reelId}/comments`,
                "POST",
                {
                    content:
                        "This must not be accepted",
                    gif: gifData
                },
                commenter.token
            );

        assert.equal(
            mixed.status,
            400,
            JSON.stringify(mixed.body)
        );


        /*
         * Unsupported GIF provider is rejected.
         */
        const wrongProvider =
            await apiJson(
                `/api/reels/${reelId}/comments`,
                "POST",
                {
                    gif: {
                        provider: "other",
                        id: "abc",
                        url:
                            "https://static.klipy.com/test/a.gif"
                    }
                },
                commenter.token
            );

        assert.equal(
            wrongProvider.status,
            400,
            JSON.stringify(wrongProvider.body)
        );


        /*
         * Non-KLIPY media host is rejected.
         */
        const wrongHost =
            await apiJson(
                `/api/reels/${reelId}/comments`,
                "POST",
                {
                    gif: {
                        provider: "klipy",
                        id: "abc",
                        url:
                            "https://example.com/not-klipy.gif"
                    }
                },
                commenter.token
            );

        assert.equal(
            wrongHost.status,
            400,
            JSON.stringify(wrongHost.body)
        );


        /*
         * GIF comments are intentionally immutable.
         */
        const editGif =
            await apiJson(
                `/api/reels/comments/${gifCommentId}`,
                "PATCH",
                {
                    content:
                        "Try converting GIF to text"
                },
                commenter.token
            );

        assert.equal(
            editGif.status,
            409,
            JSON.stringify(editGif.body)
        );

        assert.equal(
            editGif.body.error,
            "GIF comments cannot be edited"
        );


        /*
         * Text comments remain editable.
         */
        const editText =
            await apiJson(
                `/api/reels/comments/${textComment.body.comment.id}`,
                "PATCH",
                {
                    content:
                        "Edited normal text comment"
                },
                commenter.token
            );

        assert.equal(
            editText.status,
            200,
            JSON.stringify(editText.body)
        );

        assert.equal(
            editText.body.comment.content,
            "Edited normal text comment"
        );

        assert.equal(
            editText.body.comment.gif,
            null
        );


        await assertTempDirectoryEmpty();
    }
);
