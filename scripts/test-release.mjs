// Real disposable GPG key and cryptographic verification; no signing mocks.
import assert from "node:assert/strict";
import {
  copyFileSync,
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
// The signing script trusts only the public key committed beside it, so the
// disposable key signs through a byte-identical copy of the script in a tree
// whose keys/ holds the disposable public key. The committed script is run
// only to show that it refuses every key but the committed one.
const tree = join(temporary, "tree");
const treeScript = join(tree, "scripts", "release-sign.mjs");
const treeKey = join(tree, "keys", "agent-harbor-release-signing-key.asc");
const committedKey = "keys/agent-harbor-release-signing-key.asc";
for (const path of [join(tree, "scripts"), join(tree, "keys")])
  mkdirSync(path, { recursive: true });
copyFileSync("scripts/release-sign.mjs", treeScript);
function gpg(args, expected = 0, homedir = home) {
  const result = spawnSync("gpg", ["--homedir", homedir, "--batch", ...args], {
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  assert.equal(result.status, expected, result.stderr);
  return result.stdout;
}
function fingerprintOf(homedir, secret = true) {
  return gpg(
    ["--with-colons", secret ? "--list-secret-keys" : "--list-keys"],
    0,
    homedir,
  )
    .split("\n")
    .find((l) => l.startsWith("fpr:"))
    .split(":")[9];
}
/** A home holding only `publicKey`, as a user who imported it has. */
function verifierFor(publicKey) {
  const verifier = mkdtempSync(join(temporary, "verifier-"));
  chmodSync(verifier, 0o700);
  gpg(["--import", publicKey], 0, verifier);
  return verifier;
}
function sign(directory, env, script = treeScript) {
  const result = spawnSync(process.execPath, [script, directory], {
    encoding: "utf8",
    env: {
      ...process.env,
      GPG_SIGNING_KEY: "",
      GPG_KEY_ID: "",
      GPG_PASSPHRASE: "",
      ...env,
    },
  });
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
  const fingerprint = fingerprintOf(home);
  writeFileSync(treeKey, gpg(["--armor", "--export", fingerprint]));
  const users = verifierFor(treeKey);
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
      // A user holding only the committed public key verifies both.
      gpg(["--verify", `${file}.asc`, file], 0, users);
      gpg(["--verify", `${file}.sha256.asc`, `${file}.sha256`], 0, users);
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
    gpg(["--verify", `${artifact}.asc`, artifact], 1, users);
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
    [{ GPG_KEY_ID: "A".repeat(40) }, /is not the committed release key/],
    [{ GPG_PASSPHRASE: "wrong passphrase" }, /gpg failed/],
    [{ GPG_PASSPHRASE: "" }, /gpg failed/],
  ]) {
    const rejected = sign(directory, { ...valid, ...env });
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, message);
    assert.ok(!rejected.stderr.includes(passphrase));
  }

  // The committed key file must hold one public key and nothing secret.
  const published = readFileSync(treeKey);
  gpg([
    "--passphrase",
    "",
    "--quick-generate-key",
    "oq second",
    "ed25519",
    "sign",
    "0",
  ]);
  for (const [contents, message] of [
    [gpg(["--armor", "--export"]), /must hold exactly one public key/],
    [
      gpg([...unlock, "--armor", "--export-secret-keys", fingerprint]),
      /must be an armored public key alone/,
    ],
    [
      `${published}${gpg([...unlock, "--armor", "--export-secret-keys", fingerprint])}`,
      /must be an armored public key alone/,
    ],
  ]) {
    writeFileSync(treeKey, contents);
    const refused = sign(directory, valid);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, message);
  }
  writeFileSync(treeKey, published);

  // The committed script refuses the disposable key: GPG_KEY_ID must be the
  // fingerprint of the committed public key, derived from that file.
  const releaseFingerprint = fingerprintOf(verifierFor(committedKey), false);
  assert.notEqual(releaseFingerprint, fingerprint);
  const foreign = sign(directory, valid, "scripts/release-sign.mjs");
  assert.notEqual(foreign.status, 0);
  assert.match(
    foreign.stderr,
    new RegExp(
      `GPG_KEY_ID is not the committed release key ${releaseFingerprint}`,
    ),
  );

  // Naming the committed key does not let another secret key sign for it.
  const other = join(temporary, "other");
  mkdirSync(other);
  chmodSync(other, 0o700);
  gpg(
    [
      "--passphrase",
      "",
      "--quick-generate-key",
      "oq other <other@example.invalid>",
      "ed25519",
      "sign",
      "0",
    ],
    0,
    other,
  );
  const impostor = sign(directory, {
    GPG_SIGNING_KEY: Buffer.from(
      gpg(["--armor", "--export-secret-keys"], 0, other),
    ).toString("base64"),
    GPG_KEY_ID: fingerprint,
    GPG_PASSPHRASE: "",
  });
  assert.notEqual(impostor.status, 0);
  assert.match(impostor.stderr, /does not match the imported key/);

  // A signing subkey the committed public key lacks makes signatures users
  // cannot verify; signing fails instead of producing them.
  gpg([...unlock, "--quick-add-key", fingerprint, "ed25519", "sign", "0"]);
  const unpublished = sign(directory, {
    ...valid,
    GPG_SIGNING_KEY: Buffer.from(
      gpg([...unlock, "--armor", "--export-secret-keys", fingerprint]),
    ).toString("base64"),
  });
  assert.notEqual(unpublished.status, 0);
  assert.match(
    unpublished.stderr,
    /oq-test\.tar\.gz\.asc does not verify against .*agent-harbor-release-signing-key\.asc/,
  );
  // Every run, failed or not, removes its private GnuPG home.
  for (const form of Object.keys(encodings))
    assert.ok(
      !readdirSync(join(temporary, form)).some((f) =>
        f.startsWith(".signing-"),
      ),
    );
  console.log(
    "Real signing of armored and binary base64 keys, verification against the committed key, checksums, tamper rejection, cleanup, and credential checks passed",
  );
} finally {
  for (const homedir of readdirSync(temporary))
    spawnSync("gpgconf", [
      "--homedir",
      join(temporary, homedir),
      "--kill",
      "all",
    ]);
  rmSync(temporary, { recursive: true, force: true });
}
