// Real rclone uploads to a real local S3 server (`rclone serve s3`) backed by
// a directory, real signatures from a disposable GPG key, and byte comparison
// of what the bucket holds. Nothing in the upload path is substituted.
import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { releaseVersion } from "./release-preflight.mjs";

const version = releaseVersion();
mkdirSync(".result", { recursive: true });
const temporary = mkdtempSync(resolve(".result/upload-test-"));
const home = join(temporary, "keys");
const artifacts = join(temporary, "release");
const root = join(temporary, "s3");
const bucket = join(root, "downloads-agent-harbor");
for (const path of [home, artifacts, bucket])
  mkdirSync(path, { recursive: true });
chmodSync(home, 0o700);
const accessKey = randomBytes(10).toString("hex");
const secretKey = randomBytes(20).toString("hex");
const native = [
  `oq-v${version}-linux-x64.tar.gz`,
  `oq-v${version}-win32-arm64.tar.gz`,
];
const npm = `org-query-${version}.tgz`;
const archives = [...native, npm].sort();
const aliases = [
  "oq-latest-linux-x64.tar.gz",
  "oq-latest-win32-arm64.tar.gz",
  "org-query-latest.tgz",
].sort();
const suffixes = ["", ".asc", ".sha256", ".sha256.asc"];
// The disposable key signs through a byte-identical copy of the signing
// script whose keys/ holds the disposable public key (the committed script
// signs only with the committed key). The upload script is the committed one
// and publishes the committed public key.
const keyName = "agent-harbor-release-signing-key.asc";
const committedKey = readFileSync(join("keys", keyName));
const tree = join(temporary, "tree");
for (const path of ["scripts", "keys"])
  mkdirSync(join(tree, path), { recursive: true });
copyFileSync(
  "scripts/release-sign.mjs",
  join(tree, "scripts/release-sign.mjs"),
);
const keyObjects = [join(bucket, keyName), join(bucket, "oq", keyName)];

function gpg(args, expected = 0) {
  const result = spawnSync("gpg", ["--homedir", home, "--batch", ...args], {
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  assert.equal(result.status, expected, result.stderr);
  return result.stdout;
}
function node(script, args, env) {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  console.log(
    JSON.stringify({
      script,
      args,
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
    }),
  );
  if (result.error) throw result.error;
  for (const output of [result.stdout, result.stderr])
    assert.ok(
      !output.includes(secretKey) && !output.includes(accessKey),
      "credentials must never be printed",
    );
  return result;
}
let key, fingerprint;
function sign() {
  const result = node(join(tree, "scripts/release-sign.mjs"), [artifacts], {
    GPG_SIGNING_KEY: key,
    GPG_KEY_ID: fingerprint,
    GPG_PASSPHRASE: "",
  });
  assert.equal(result.status, 0, result.stderr);
}
let server, endpoint;
async function start() {
  server = spawn(
    "rclone",
    [
      "serve",
      "s3",
      "--config",
      join(temporary, "server.conf"),
      "--addr",
      "127.0.0.1:0",
      "--auth-key",
      `${accessKey},${secretKey}`,
      root,
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let log = "";
  endpoint = await new Promise((resolve, reject) => {
    server.stderr.on("data", (chunk) => {
      log += chunk;
      const match = /Starting s3 server on \[(http:\/\/[^\]/]+)/.exec(log);
      if (match) resolve(match[1]);
    });
    server.on("exit", (code) =>
      reject(new Error(`rclone serve s3 exited ${code}: ${log}`)),
    );
  });
}
async function stop() {
  const exited = new Promise((resolve) => server.once("exit", resolve));
  server.kill();
  await exited;
}
function upload(stage, env = {}) {
  return node("scripts/release-upload.mjs", [stage, artifacts], {
    R2_ACCESS_KEY_ID: accessKey,
    R2_SECRET_ACCESS_KEY: secretKey,
    CLOUDFLARE_ACCOUNT_ID: "",
    R2_ENDPOINT: endpoint,
    ...env,
  });
}
const versioned = join(bucket, "oq", `v${version}`);
const latest = join(bucket, "oq", "latest");
function assertSame(left, right) {
  assert.ok(
    readFileSync(left).equals(readFileSync(right)),
    `${left} != ${right}`,
  );
}
function assertKeys() {
  for (const object of keyObjects)
    assert.ok(readFileSync(object).equals(committedKey), `${object} != key`);
}
function assertVersioned() {
  assertKeys();
  assert.deepEqual(
    readdirSync(versioned).sort(),
    archives.flatMap((a) => suffixes.map((s) => `${a}${s}`)).sort(),
  );
  for (const file of readdirSync(versioned))
    assertSame(join(versioned, file), join(artifacts, file));
}
function assertLatest() {
  assert.deepEqual(
    readdirSync(latest).sort(),
    aliases.flatMap((a) => suffixes.map((s) => `${a}${s}`)).sort(),
  );
  for (const archive of archives) {
    const alias = archive.replace(/-v?\d+\.\d+\.\d+(?=[-.])/, "-latest");
    for (const suffix of suffixes)
      assertSame(
        join(latest, `${alias}${suffix}`),
        join(artifacts, `${archive}${suffix}`),
      );
    // The versionless alias verifies against its own signature, and its
    // checksum file names the versioned archive.
    gpg(["--verify", join(latest, `${alias}.asc`), join(latest, alias)]);
    gpg([
      "--verify",
      join(latest, `${alias}.sha256.asc`),
      join(latest, `${alias}.sha256`),
    ]);
    assert.match(
      readFileSync(join(latest, `${alias}.sha256`), "utf8"),
      new RegExp(`  ${archive.replaceAll(".", "\\.")}\n$`),
    );
  }
}

function stagingDirectories() {
  return readdirSync(resolve(".result"))
    .filter((f) => /^upload-(versioned|latest)-/.test(f))
    .sort();
}
const staging = stagingDirectories();
try {
  gpg([
    "--passphrase",
    "",
    "--quick-generate-key",
    "oq upload test <test@example.invalid>",
    "ed25519",
    "sign",
    "0",
  ]);
  fingerprint = gpg(["--with-colons", "--list-secret-keys"])
    .split("\n")
    .find((l) => l.startsWith("fpr:"))
    .split(":")[9];
  key = Buffer.from(
    gpg(["--armor", "--export-secret-keys", fingerprint]),
  ).toString("base64");
  writeFileSync(
    join(tree, "keys", keyName),
    gpg(["--armor", "--export", fingerprint]),
  );
  for (const archive of archives)
    writeFileSync(join(artifacts, archive), `fixture ${archive} 雪\n`);
  sign();
  await start();

  for (const [env, message] of [
    [{ R2_ACCESS_KEY_ID: "" }, /requires R2_ACCESS_KEY_ID/],
    [{ R2_SECRET_ACCESS_KEY: "" }, /requires R2_SECRET_ACCESS_KEY/],
    [{ R2_ENDPOINT: "" }, /requires CLOUDFLARE_ACCOUNT_ID/],
    [
      { R2_SECRET_ACCESS_KEY: randomBytes(20).toString("hex") },
      /rclone lsf failed/,
    ],
  ]) {
    const rejected = upload("versioned", env);
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, message);
  }
  // A committed key file with secret material is never published.
  const leaky = join(temporary, "leaky");
  for (const path of ["scripts", "keys"])
    mkdirSync(join(leaky, path), { recursive: true });
  for (const script of ["release-upload.mjs", "release-preflight.mjs"])
    copyFileSync(join("scripts", script), join(leaky, "scripts", script));
  writeFileSync(
    join(leaky, "keys", keyName),
    `${committedKey}${Buffer.from(key, "base64")}`,
  );
  const leaked = node(
    join(leaky, "scripts/release-upload.mjs"),
    ["versioned", artifacts],
    {
      R2_ACCESS_KEY_ID: accessKey,
      R2_SECRET_ACCESS_KEY: secretKey,
      CLOUDFLARE_ACCOUNT_ID: "",
      R2_ENDPOINT: endpoint,
    },
  );
  assert.notEqual(leaked.status, 0);
  assert.match(leaked.stderr, /must be an armored public key alone/);
  assert.ok(!existsSync(versioned), "rejected uploads write nothing");
  assert.ok(!keyObjects.some(existsSync), "rejected uploads write no key");

  for (let run = 0; run < 2; run++) {
    // A rerun is idempotent: identical objects are accepted as they are.
    const first = upload("versioned");
    assert.equal(first.status, 0, first.stderr);
    assert.match(
      first.stdout,
      new RegExp(
        `https://downloads\\.agent-harbor\\.com/oq/v${version.replaceAll(".", "\\.")}/org-query-`,
      ),
    );
    assertVersioned();
    for (const url of [
      `https://downloads.agent-harbor.com/${keyName}`,
      `https://downloads.agent-harbor.com/oq/${keyName}`,
    ])
      assert.ok(first.stdout.split("\n").includes(url), url);
    const second = upload("latest");
    assert.equal(second.status, 0, second.stderr);
    assert.match(
      second.stdout,
      /https:\/\/downloads\.agent-harbor\.com\/oq\/latest\/oq-latest-linux-x64\.tar\.gz\n/,
    );
    assertLatest();
  }

  // A previous release left a platform this release no longer ships; the
  // refresh removes it, since `latest` holds exactly one release.
  await stop();
  writeFileSync(join(latest, "oq-latest-darwin-x64.tar.gz"), "old\n");
  writeFileSync(
    join(latest, "oq-latest-darwin-x64.tar.gz.sha256"),
    `${"0".repeat(64)}  oq-v0.0.1-darwin-x64.tar.gz\n`,
  );
  await start();
  assert.equal(upload("latest").status, 0);
  assertLatest();

  // Signing again yields new signatures over the same bytes; they replace
  // the published ones, while the archives stay as they were.
  await new Promise((r) => setTimeout(r, 1100));
  const before = readFileSync(join(versioned, `${npm}.asc`));
  sign();
  assert.ok(!readFileSync(join(artifacts, `${npm}.asc`)).equals(before));
  assert.equal(upload("versioned").status, 0);
  assertVersioned();

  // A different archive under a published name is refused, not replaced.
  writeFileSync(join(artifacts, native[0]), "a different build\n");
  sign();
  const conflict = upload("versioned");
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /immutable file modified/);
  assert.equal(
    readFileSync(join(versioned, native[0]), "utf8"),
    `fixture ${native[0]} 雪\n`,
  );
  writeFileSync(join(artifacts, native[0]), `fixture ${native[0]} 雪\n`);
  sign();
  assert.equal(upload("versioned").status, 0);

  // A different key at either key URL is refused before anything uploads,
  // and stays as it was: replacing the release key is done by hand.
  for (const object of keyObjects) {
    await stop();
    writeFileSync(object, "a different public key\n");
    rmSync(versioned, { recursive: true });
    await start();
    const replaced = upload("versioned");
    assert.notEqual(replaced.status, 0);
    assert.match(
      replaced.stderr,
      /agent-harbor-release-signing-key\.asc holds a different key than .*keys\/agent-harbor-release-signing-key\.asc/,
    );
    assert.equal(readFileSync(object, "utf8"), "a different public key\n");
    assert.ok(!existsSync(versioned), "a refused key uploads no archives");
    await stop();
    writeFileSync(object, committedKey);
    await start();
    assert.equal(upload("versioned").status, 0);
    assertVersioned();
  }

  // Incomplete or inconsistent inputs are rejected before any upload.
  rmSync(join(artifacts, `${npm}.sha256.asc`));
  const unsigned = upload("versioned");
  assert.notEqual(unsigned.status, 0);
  assert.match(unsigned.stderr, /Missing org-query-.*\.tgz\.sha256\.asc/);
  sign();
  writeFileSync(
    join(artifacts, `${npm}.sha256`),
    `${"0".repeat(64)}  ${npm}\n`,
  );
  const mismatch = upload("versioned");
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /does not match the archive/);
  sign();
  assert.equal(upload("latest").status, 0);
  assertLatest();
  await stop();

  // `latest` never moves back to an older release.
  writeFileSync(
    join(latest, "oq-latest-linux-x64.tar.gz.sha256"),
    `${"0".repeat(64)}  oq-v99.0.0-linux-x64.tar.gz\n`,
  );
  await start();
  const older = upload("latest");
  assert.equal(older.status, 0, older.stderr);
  assert.match(older.stdout, /oq\/latest unchanged: it holds 99\.0\.0/);
  assert.match(
    readFileSync(join(latest, "oq-latest-linux-x64.tar.gz.sha256"), "utf8"),
    /oq-v99\.0\.0-/,
  );
  await stop();
  assert.deepEqual(stagingDirectories(), staging, "staging is removed");
  console.log(
    "Real S3 uploads, release key publication and replacement refusal, byte verification, latest aliases, idempotent reruns, immutability, downgrade guard, and credential checks passed",
  );
} finally {
  if (server && server.exitCode === null && server.signalCode === null)
    server.kill();
  spawnSync("gpgconf", ["--homedir", home, "--kill", "all"]);
  rmSync(temporary, { recursive: true, force: true });
}
