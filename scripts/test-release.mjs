// Real disposable GPG key and cryptographic verification; no signing mocks.
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  chmodSync,
  writeFileSync,
  readFileSync,
  rmSync,
  readdirSync,
} from "node:fs";
import { resolve, join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
mkdirSync(".result", { recursive: true });
const temporary = mkdtempSync(resolve(".result/sign-test-"));
const home = join(temporary, "keys");
mkdirSync(home);
chmodSync(home, 0o700);
const passphrase = "disposable test passphrase 雪";
function gpg(args, expected = 0) {
  const result = spawnSync("gpg", ["--homedir", home, "--batch", ...args], {
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  assert.equal(result.status, expected, result.stderr);
  return result.stdout;
}
function sign(directory, env) {
  const result = spawnSync(
    process.execPath,
    ["scripts/release-sign.mjs", directory],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        GPG_SIGNING_KEY: "",
        GPG_KEY_ID: "",
        GPG_PASSPHRASE: "",
        ...env,
      },
    },
  );
  console.log(
    JSON.stringify({
      directory,
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
    }),
  );
  if (result.error) throw result.error;
  return result;
}
try {
  const unlock = ["--pinentry-mode", "loopback", "--passphrase", passphrase];
  gpg([
    ...unlock,
    "--quick-generate-key",
    "oq test <test@example.invalid>",
    "ed25519",
    "sign",
    "0",
  ]);
  const fingerprint = gpg(["--with-colons", "--list-secret-keys"])
    .split("\n")
    .find((l) => l.startsWith("fpr:"))
    .split(":")[9];
  const armored = spawnSync(
    "gpg",
    [
      "--homedir",
      home,
      "--batch",
      ...unlock,
      "--armor",
      "--export-secret-keys",
      fingerprint,
    ],
    { encoding: "buffer" },
  );
  const binary = spawnSync(
    "gpg",
    [
      "--homedir",
      home,
      "--batch",
      ...unlock,
      "--export-secret-keys",
      fingerprint,
    ],
    { encoding: "buffer" },
  );
  assert.equal(armored.status, 0, String(armored.stderr));
  assert.equal(binary.status, 0, String(binary.stderr));
  assert.match(armored.stdout.toString(), /BEGIN PGP PRIVATE KEY BLOCK/);
  // The release environment stores the export base64-encoded; both export
  // forms are accepted, with line wrapping as `base64` emits it.
  const encodings = {
    armored: armored.stdout.toString("base64").replace(/(.{76})/g, "$1\n"),
    binary: binary.stdout.toString("base64"),
  };
  for (const [form, key] of Object.entries(encodings)) {
    const directory = join(temporary, form);
    mkdirSync(directory);
    const artifact = join(directory, "oq-test.tar.gz");
    const npm = join(directory, "org-query-test.tgz");
    writeFileSync(artifact, `signed ${form} fixture 雪\n`);
    writeFileSync(npm, `npm ${form} fixture\n`);
    const result = sign(directory, {
      GPG_SIGNING_KEY: key,
      GPG_KEY_ID: fingerprint.toLowerCase(),
      GPG_PASSPHRASE: passphrase,
    });
    assert.equal(result.status, 0, result.stderr);
    for (const output of [result.stdout, result.stderr]) {
      assert.ok(!output.includes(passphrase), "passphrase must not be printed");
      assert.ok(!output.includes(key.slice(0, 40)), "key must not be printed");
    }
    for (const [file, name] of [
      [artifact, "oq-test.tar.gz"],
      [npm, "org-query-test.tgz"],
    ]) {
      gpg(["--verify", `${file}.asc`, file]);
      gpg(["--verify", `${file}.sha256.asc`, `${file}.sha256`]);
      assert.equal(
        readFileSync(`${file}.sha256`, "utf8"),
        `${createHash("sha256").update(readFileSync(file)).digest("hex")}  ${name}\n`,
      );
    }
    assert.deepEqual(readdirSync(directory).sort(), [
      "oq-test.tar.gz",
      "oq-test.tar.gz.asc",
      "oq-test.tar.gz.sha256",
      "oq-test.tar.gz.sha256.asc",
      "org-query-test.tgz",
      "org-query-test.tgz.asc",
      "org-query-test.tgz.sha256",
      "org-query-test.tgz.sha256.asc",
    ]);
    writeFileSync(artifact, "tampered\n");
    gpg(["--verify", `${artifact}.asc`, artifact], 1);
  }
  const directory = join(temporary, "armored");
  const valid = {
    GPG_SIGNING_KEY: encodings.binary,
    GPG_KEY_ID: fingerprint,
    GPG_PASSPHRASE: passphrase,
  };
  for (const [env, message] of [
    [{ GPG_SIGNING_KEY: "" }, /requires GPG_SIGNING_KEY/],
    [{ GPG_SIGNING_KEY: "not base64!" }, /GPG_SIGNING_KEY is not valid base64/],
    [{ GPG_KEY_ID: "" }, /requires GPG_KEY_ID/],
    [{ GPG_KEY_ID: fingerprint.slice(24) }, /requires GPG_KEY_ID/],
    [{ GPG_KEY_ID: "A".repeat(40) }, /does not match the imported key/],
    [{ GPG_PASSPHRASE: "wrong passphrase" }, /gpg failed/],
    [{ GPG_PASSPHRASE: "" }, /gpg failed/],
  ]) {
    const rejected = sign(directory, { ...valid, ...env });
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, message);
    assert.ok(!rejected.stderr.includes(passphrase));
  }
  // Every run, failed or not, removes its private GnuPG home.
  for (const form of Object.keys(encodings))
    assert.ok(
      !readdirSync(join(temporary, form)).some((f) =>
        f.startsWith(".signing-"),
      ),
    );
  console.log(
    "Real signing of armored and binary base64 keys, checksums, tamper rejection, cleanup, and credential checks passed",
  );
} finally {
  spawnSync("gpgconf", ["--homedir", home, "--kill", "all"]);
  rmSync(temporary, { recursive: true, force: true });
}
