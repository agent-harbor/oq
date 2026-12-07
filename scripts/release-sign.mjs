/**
 * Sign every release archive and its SHA-256 checksum with detached armored
 * signatures. The key is imported into a private, temporary GnuPG home that is
 * removed afterwards; secret values are never written to output.
 *
 * GPG_SIGNING_KEY  base64 of an armored or binary secret-key export
 * GPG_KEY_ID       the signing key's full fingerprint
 * GPG_PASSPHRASE   the key's passphrase (empty for an unprotected key)
 *
 * The release key is the public key committed at
 * keys/agent-harbor-release-signing-key.asc, the one users verify downloads
 * with. Signing is refused unless GPG_KEY_ID is that key's fingerprint, and
 * every signature must verify in a second temporary GnuPG home that holds only
 * that public key.
 */
import {
  readFileSync,
  writeFileSync,
  readdirSync,
  mkdtempSync,
  chmodSync,
  rmSync,
} from "node:fs";
import { resolve, join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
const releaseKey = fileURLToPath(
  new URL("../keys/agent-harbor-release-signing-key.asc", import.meta.url),
);
const directory = resolve(process.argv[2] ?? ".result/release");
const encoded = (process.env.GPG_SIGNING_KEY ?? "").replace(/\s+/g, "");
const fingerprint = (process.env.GPG_KEY_ID ?? "").toUpperCase();
const passphrase = process.env.GPG_PASSPHRASE ?? "";
if (!encoded)
  throw new Error("Release signing requires GPG_SIGNING_KEY (base64 key)");
if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded))
  throw new Error("GPG_SIGNING_KEY is not valid base64");
if (!/^([A-F0-9]{40}|[A-F0-9]{64})$/.test(fingerprint))
  throw new Error(
    "Release signing requires GPG_KEY_ID, the key's full 40- or 64-digit fingerprint",
  );
const key = Buffer.from(encoded, "base64");
const files = readdirSync(directory).filter((f) => /\.(tar\.gz|tgz)$/.test(f));
if (files.length === 0) throw new Error("No release archives to sign");
// Both homes share the prefix the workflow's cleanup step removes.
const home = mkdtempSync(join(directory, ".signing-"));
const verifier = mkdtempSync(join(directory, ".signing-"));
for (const path of [home, verifier]) chmodSync(path, 0o700);
function run(homedir, args, input) {
  return spawnSync("gpg", ["--homedir", homedir, "--batch", ...args], {
    input,
    encoding: "utf8",
  });
}
function gpg(args, input) {
  const result = run(home, args, input);
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`gpg failed: ${result.stderr}`);
  return result.stdout;
}
function primaryFingerprints(listing) {
  const lines = listing.split("\n");
  return lines.flatMap((line, i) =>
    /^(pub|sec):/.test(line) && lines[i + 1]?.startsWith("fpr:")
      ? [lines[i + 1].split(":")[9]]
      : [],
  );
}
/** Verify `input` against its signature with only the committed key known. */
function verifyRelease(signature, input) {
  const result = run(verifier, [
    "--status-fd",
    "1",
    "--verify",
    signature,
    input,
  ]);
  if (result.error) throw result.error;
  // VALIDSIG's last field is the primary key's fingerprint, whichever of its
  // (sub)keys made the signature. GOODSIG is absent when the key has expired
  // or been revoked, which VALIDSIG alone does not rule out.
  const status = result.stdout.split("\n");
  const valid =
    status.some((line) => line.startsWith("[GNUPG:] GOODSIG ")) &&
    status.some(
      (line) =>
        line.startsWith("[GNUPG:] VALIDSIG ") &&
        line.trim().split(" ").at(-1) === committed,
    );
  if (result.status !== 0 || !valid)
    throw new Error(
      `${basename(signature)} does not verify against ${releaseKey}: ${result.stderr}`,
    );
}
let committed;
// The key and passphrase travel on standard input, never in argv or a file.
// Import keeps a protected key protected; only signing needs the passphrase.
const unlock = ["--pinentry-mode", "loopback", "--passphrase-fd", "0"];
try {
  const armored = readFileSync(releaseKey, "latin1");
  if (
    !armored.startsWith("-----BEGIN PGP PUBLIC KEY BLOCK-----") ||
    armored.includes("PRIVATE KEY BLOCK")
  )
    throw new Error(`${releaseKey} must be an armored public key alone`);
  const imported = run(verifier, ["--import", releaseKey]);
  if (imported.error) throw imported.error;
  if (imported.status !== 0)
    throw new Error(`Cannot import ${releaseKey}: ${imported.stderr}`);
  const keys = primaryFingerprints(
    run(verifier, ["--with-colons", "--list-keys"]).stdout,
  );
  if (keys.length !== 1)
    throw new Error(`${releaseKey} must hold exactly one public key`);
  committed = keys[0];
  if (fingerprint !== committed)
    throw new Error(
      `GPG_KEY_ID is not the committed release key ${committed} (${releaseKey})`,
    );
  gpg(["--import"], key);
  const listed = gpg(["--with-colons", "--list-secret-keys"]);
  if (
    !listed
      .split("\n")
      .some(
        (line) => line.startsWith("fpr:") && line.split(":")[9] === fingerprint,
      )
  )
    throw new Error("GPG_KEY_ID does not match the imported key");
  for (const file of files) {
    const path = join(directory, file);
    writeFileSync(
      `${path}.sha256`,
      `${createHash("sha256").update(readFileSync(path)).digest("hex")}  ${basename(path)}\n`,
    );
    for (const input of [path, `${path}.sha256`]) {
      gpg(
        [
          ...unlock,
          "--yes",
          "--local-user",
          fingerprint,
          "--armor",
          "--detach-sign",
          "--output",
          `${input}.asc`,
          input,
        ],
        passphrase,
      );
      gpg(["--verify", `${input}.asc`, input]);
      verifyRelease(`${input}.asc`, input);
    }
    console.log(`Signed ${file} and its checksum`);
  }
} finally {
  for (const path of [home, verifier]) {
    spawnSync("gpgconf", ["--homedir", path, "--kill", "all"]);
    rmSync(path, { recursive: true, force: true });
  }
}
