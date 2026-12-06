const {
    test,
    before,
    after
} = require("node:test");

const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs/promises");
const crypto = require("crypto");
const sharp = require("sharp");
const { Pool } = require("pg");
const { execFile } = require("child_process");
const { promisify } = require("util");

require("dotenv").config({
    path: path.join(__dirname, "..", ".env.test"),
    override: true
});

const execFileAsync = promisify(execFile);

const ROOT =
    path.join(__dirname, "..");

const BASE_URL =
    "http://127.0.0.1:3001";

const TEST_MEDIA_ROOT =
    "/var/tmp/basubasa-media-test";

if (process.env.DB_NAME !== "socialapp_test") {
    throw new Error(
        "REFUSING TO RUN: media tests must use socialapp_test"
    );
}

const pool = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 5432),
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD
});


async function api(pathname, options = {}) {
    const response = await fetch(
        `${BASE_URL}${pathname}`,
        options
    );

    let body = null;

    try {
        body = await response.json();
    } catch {}

    return {
        status: response.status,
        body
    };
}


function jsonOptions(
    method,
    body = {},
    token = null
) {
    const headers = {
        "Content-Type": "application/json"
    };

    if (token) {
        headers.Authorization =
            `Bearer ${token}`;
    }

    return {
        method,
        headers,
        body: JSON.stringify(body)
    };
}


function expectStatus(result, expected) {
    assert.equal(
        result.status,
        expected,
        `Expected ${expected}, got ${result.status}: ${
            JSON.stringify(result.body)
        }`
    );
}


async function upload(
    pathname,
    fieldName,
    buffer,
    mimeType,
    filename,
    token
) {
    const form = new FormData();

    form.append(
        fieldName,
        new Blob(
            [buffer],
            { type: mimeType }
        ),
        filename
    );

    return api(
        pathname,
        {
            method: "POST",
            headers: {
                Authorization:
                    `Bearer ${token}`
            },
            body: form
        }
    );
}


async function registerVerifyLogin(
    accountType,
    prefix
) {
    const unique =
        Date.now().toString(36) +
        crypto.randomBytes(4).toString("hex");

    const email =
        `${prefix}_${unique}@basubasa.invalid`;

    const password =
        "MediaProfileTest123!";

    const payload = {
        accountType,
        email,
        password
    };

    let username = null;

    if (accountType === "normal") {
        username =
            `${prefix}_${unique}`
                .toLowerCase()
                .replace(/[^a-z0-9_]/g, "_")
                .slice(0, 30);

        payload.username = username;
        payload.displayName =
            `${prefix} media test`;
    }

    const registered = await api(
        "/api/auth/register",
        jsonOptions(
            "POST",
            payload
        )
    );

    expectStatus(registered, 201);

    const accountId =
        registered.body?.account?.id;

    assert.ok(accountId);

    await pool.query(
        `UPDATE accounts
         SET email_verified_at = NOW()
         WHERE id = $1`,
        [accountId]
    );

    const login = await api(
        "/api/auth/login",
        jsonOptions(
            "POST",
            {
                email,
                password
            }
        )
    );

    expectStatus(login, 200);

    assert.ok(
        login.body?.accessToken
    );

    return {
        accountId,
        email,
        password,
        username,
        token:
            login.body.accessToken
    };
}


let userA;
let userB;
let anonymousUser;
let restrictedUser;

let postImageBuffer;
let avatarBuffer;

let postMediaId;
let postObjectKey;

let avatarMediaId;
let avatarObjectKey;


before(async () => {
    const db = await pool.query(
        "SELECT current_database() AS database"
    );

    assert.equal(
        db.rows[0].database,
        "socialapp_test"
    );

    await pool.query(
        "TRUNCATE TABLE accounts CASCADE"
    );

    await fs.rm(
        TEST_MEDIA_ROOT,
        {
            recursive: true,
            force: true
        }
    );

    await fs.mkdir(
        TEST_MEDIA_ROOT,
        {
            recursive: true,
            mode: 0o700
        }
    );

    postImageBuffer =
        await sharp({
            create: {
                width: 640,
                height: 360,
                channels: 3,
                background: {
                    r: 50,
                    g: 100,
                    b: 150
                }
            }
        })
            .png()
            .toBuffer();

    avatarBuffer =
        await sharp({
            create: {
                width: 700,
                height: 400,
                channels: 3,
                background: {
                    r: 120,
                    g: 80,
                    b: 160
                }
            }
        })
            .jpeg()
            .toBuffer();

    userA =
        await registerVerifyLogin(
            "normal",
            "mediaa"
        );

    userB =
        await registerVerifyLogin(
            "normal",
            "mediab"
        );

    anonymousUser =
        await registerVerifyLogin(
            "anonymous",
            "mediaanon"
        );

    restrictedUser =
        await registerVerifyLogin(
            "normal",
            "mediarestricted"
        );

    await pool.query(
        `UPDATE accounts
         SET status = 'restricted'
         WHERE id = $1`,
        [restrictedUser.accountId]
    );
});


after(async () => {
    try {
        await pool.query(
            "TRUNCATE TABLE accounts CASCADE"
        );

        await fs.rm(
            TEST_MEDIA_ROOT,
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
    "post image upload becomes validated WebP in isolated storage",
    async () => {
        const result = await upload(
            "/api/media/image",
            "image",
            postImageBuffer,
            "image/png",
            "post.png",
            userA.token
        );

        expectStatus(result, 201);

        assert.equal(
            result.body?.media?.mimeType,
            "image/webp"
        );

        assert.equal(
            result.body?.media?.width,
            640
        );

        assert.equal(
            result.body?.media?.height,
            360
        );

        postMediaId =
            result.body.media.id;

        const db = await pool.query(
            `SELECT
                owner_account_id,
                object_key,
                media_type,
                purpose,
                mime_type,
                status,
                deleted_at
             FROM media_assets
             WHERE id = $1`,
            [postMediaId]
        );

        assert.equal(
            db.rowCount,
            1
        );

        const media =
            db.rows[0];

        assert.equal(
            media.owner_account_id,
            userA.accountId
        );

        assert.equal(
            media.media_type,
            "image"
        );

        assert.equal(
            media.purpose,
            "post"
        );

        assert.equal(
            media.mime_type,
            "image/webp"
        );

        assert.equal(
            media.status,
            "ready"
        );

        assert.equal(
            media.deleted_at,
            null
        );

        postObjectKey =
            media.object_key;

        const diskPath =
            path.join(
                TEST_MEDIA_ROOT,
                postObjectKey
            );

        const metadata =
            await sharp(diskPath)
                .metadata();

        assert.equal(
            metadata.format,
            "webp"
        );
    }
);


test(
    "avatar becomes square WebP and profile returns avatarMediaId",
    async () => {
        const result = await upload(
            "/api/media/avatar",
            "avatar",
            avatarBuffer,
            "image/jpeg",
            "avatar.jpg",
            userA.token
        );

        expectStatus(result, 201);

        assert.equal(
            result.body?.media?.purpose,
            "avatar"
        );

        assert.equal(
            result.body?.media?.mimeType,
            "image/webp"
        );

        assert.equal(
            result.body?.media?.width,
            512
        );

        assert.equal(
            result.body?.media?.height,
            512
        );

        avatarMediaId =
            result.body.media.id;

        const media = await pool.query(
            `SELECT object_key
             FROM media_assets
             WHERE id = $1`,
            [avatarMediaId]
        );

        avatarObjectKey =
            media.rows[0].object_key;

        // Public profile delivery is fail-closed until the synthetic fixture
        // records the reviewed delivery approval required by the route.
        await pool.query(
            `UPDATE media_assets
             SET public_delivery_status = 'approved',
                 public_delivery_approved_at = NOW()
             WHERE id = $1`,
            [avatarMediaId]
        );

        const updateProfile =
            await api(
                "/api/profiles/me",
                jsonOptions(
                    "PATCH",
                    {
                        avatarMediaId
                    },
                    userA.token
                )
            );

        expectStatus(
            updateProfile,
            200
        );

        const publicProfile =
            await api(
                `/api/profiles/${userA.username}`
            );

        expectStatus(
            publicProfile,
            200
        );

        assert.equal(
            publicProfile.body
                ?.profile
                ?.avatarMediaId,
            avatarMediaId
        );

        assert.match(
            publicProfile.body
                ?.profile
                ?.avatarUrl || "",
            /\/media\/avatars\/.+\.webp$/
        );
    }
);


test(
    "owner can use post media but another account cannot",
    async () => {
        const ownPost =
            await api(
                "/api/posts",
                jsonOptions(
                    "POST",
                    {
                        content:
                            "Own media security test",
                        mediaId:
                            postMediaId
                    },
                    userA.token
                )
            );

        expectStatus(
            ownPost,
            201
        );

        assert.equal(
            ownPost.body
                ?.post
                ?.mediaId,
            postMediaId
        );

        const stolenPost =
            await api(
                "/api/posts",
                jsonOptions(
                    "POST",
                    {
                        content:
                            "Attempt stolen media",
                        mediaId:
                            postMediaId
                    },
                    userB.token
                )
            );

        expectStatus(
            stolenPost,
            400
        );


        const stolenAvatar =
            await api(
                "/api/profiles/me",
                jsonOptions(
                    "PATCH",
                    {
                        avatarMediaId
                    },
                    userB.token
                )
            );

        expectStatus(
            stolenAvatar,
            400
        );
    }
);


test(
    "external avatar URLs are rejected",
    async () => {
        const result = await api(
            "/api/profiles/me",
            jsonOptions(
                "PATCH",
                {
                    avatarUrl:
                        "https://example.invalid/avatar.jpg"
                },
                userA.token
            )
        );

        expectStatus(result, 400);
    }
);


test(
    "fake images and disallowed MIME types are rejected",
    async () => {
        const fakeImage =
            Buffer.from(
                "this is not an image"
            );

        const spoofed = await upload(
            "/api/media/image",
            "image",
            fakeImage,
            "image/png",
            "fake.png",
            userA.token
        );

        expectStatus(
            spoofed,
            400
        );


        const wrongMime = await upload(
            "/api/media/image",
            "image",
            postImageBuffer,
            "text/plain",
            "image.txt",
            userA.token
        );

        expectStatus(
            wrongMime,
            400
        );
    }
);


test(
    "oversized post images and avatars are rejected",
    async () => {
        const hugePost =
            Buffer.alloc(
                10 * 1024 * 1024 + 1024
            );

        const postResult =
            await upload(
                "/api/media/image",
                "image",
                hugePost,
                "image/png",
                "huge.png",
                userA.token
            );

        expectStatus(
            postResult,
            413
        );


        const hugeAvatar =
            Buffer.alloc(
                8 * 1024 * 1024 + 1024
            );

        const avatarResult =
            await upload(
                "/api/media/avatar",
                "avatar",
                hugeAvatar,
                "image/jpeg",
                "huge.jpg",
                userA.token
            );

        expectStatus(
            avatarResult,
            413
        );
    }
);


test(
    "anonymous users cannot upload avatars",
    async () => {
        const result = await upload(
            "/api/media/avatar",
            "avatar",
            avatarBuffer,
            "image/jpeg",
            "anonymous.jpg",
            anonymousUser.token
        );

        expectStatus(result, 403);
    }
);


test(
    "restricted accounts cannot consume media upload storage",
    async () => {
        const image = await upload(
            "/api/media/image",
            "image",
            postImageBuffer,
            "image/png",
            "restricted.png",
            restrictedUser.token
        );

        expectStatus(image, 403);


        const avatar = await upload(
            "/api/media/avatar",
            "avatar",
            avatarBuffer,
            "image/jpeg",
            "restricted.jpg",
            restrictedUser.token
        );

        expectStatus(avatar, 403);
    }
);


test(
    "retired legacy cleanup remains fenced without changing media",
    async () => {
        const orphanId =
            crypto.randomUUID();

        const videoId =
            crypto.randomUUID();

        const thumbnailId =
            crypto.randomUUID();

        const reelId =
            crypto.randomUUID();

        const orphanKey =
            `posts/images/${orphanId}.webp`;

        const videoKey =
            `reels/videos/${videoId}.mp4`;

        const thumbnailKey =
            `reels/thumbnails/${thumbnailId}.webp`;

        const orphanPath =
            path.join(
                TEST_MEDIA_ROOT,
                orphanKey
            );

        const videoPath =
            path.join(
                TEST_MEDIA_ROOT,
                videoKey
            );

        const thumbnailPath =
            path.join(
                TEST_MEDIA_ROOT,
                thumbnailKey
            );

        await fs.mkdir(
            path.dirname(orphanPath),
            {
                recursive: true,
                mode: 0o700
            }
        );

        await fs.mkdir(
            path.dirname(videoPath),
            {
                recursive: true,
                mode: 0o700
            }
        );

        await fs.mkdir(
            path.dirname(thumbnailPath),
            {
                recursive: true,
                mode: 0o700
            }
        );

        await fs.writeFile(
            orphanPath,
            Buffer.from("orphan")
        );

        await fs.writeFile(
            videoPath,
            Buffer.from("protected video")
        );

        await fs.writeFile(
            thumbnailPath,
            Buffer.from("protected thumbnail")
        );


        await pool.query(
            `INSERT INTO media_assets (
                id,
                owner_account_id,
                storage_provider,
                object_key,
                media_type,
                purpose,
                mime_type,
                size_bytes,
                width,
                height,
                status,
                created_at
             )
             VALUES (
                $1,$2,'local',$3,
                'image','post','image/webp',
                6,1,1,'ready',
                NOW() - INTERVAL '2 days'
             )`,
            [
                orphanId,
                userA.accountId,
                orphanKey
            ]
        );


        await pool.query(
            `INSERT INTO media_assets (
                id,
                owner_account_id,
                storage_provider,
                object_key,
                media_type,
                purpose,
                mime_type,
                size_bytes,
                width,
                height,
                status,
                created_at
             )
             VALUES
             (
                $1,$3,'local',$4,
                'video','reel','video/mp4',
                15,720,1280,'ready',
                NOW() - INTERVAL '2 days'
             ),
             (
                $2,$3,'local',$5,
                'image','reel','image/webp',
                19,360,640,'ready',
                NOW() - INTERVAL '2 days'
             )`,
            [
                videoId,
                thumbnailId,
                userA.accountId,
                videoKey,
                thumbnailKey
            ]
        );


        await pool.query(
            `INSERT INTO reels (
                id,
                account_id,
                video_media_id,
                thumbnail_media_id,
                caption,
                duration_ms,
                width,
                height
             )
             VALUES (
                $1,$2,$3,$4,
                'Cleanup protection test',
                1000,720,1280
             )`,
            [
                reelId,
                userA.accountId,
                videoId,
                thumbnailId
            ]
        );


        await assert.rejects(
            execFileAsync(
                process.execPath,
                [
                    path.join(
                        ROOT,
                        "scripts",
                        "cleanup-unused-media.js"
                    )
                ],
                {
                    cwd: ROOT,
                    env: {
                        ...process.env,
                        NODE_ENV: "test"
                    }
                }
            ),
            error => {
                assert.equal(error.code, 1);
                assert.match(
                    error.stderr,
                    /BASUBASA LEGACY CLEANUP DISABLED/
                );
                return true;
            }
        );


        const rows =
            await pool.query(
                `SELECT id, deleted_at
                 FROM media_assets
                 WHERE id = ANY($1::uuid[])`,
                [[
                    orphanId,
                    videoId,
                    thumbnailId
                ]]
            );

        const byId =
            new Map(
                rows.rows.map(
                    row => [
                        row.id,
                        row
                    ]
                )
            );

        assert.equal(
            byId.get(orphanId)
                .deleted_at,
            null
        );

        assert.equal(
            byId.get(videoId)
                .deleted_at,
            null
        );

        assert.equal(
            byId.get(thumbnailId)
                .deleted_at,
            null
        );


        await fs.access(orphanPath);
        await fs.access(videoPath);
        await fs.access(thumbnailPath);
    }
);
