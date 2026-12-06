/**
 * Sign every release archive and its SHA-256 checksum with detached armored
 * signatures. The key is imported into a private, temporary GnuPG home that is
 * removed afterwards; secret values are never written to output.
 *
 * GPG_SIGNING_KEY  base64 of an armored or binary secret-key export
 * GPG_KEY_ID       the signing key's full fingerprint
 * GPG_PASSPHRASE   the key's passphrase (empty for an unprotected key)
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
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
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
const home = mkdtempSync(join(directory, ".signing-"));
chmodSync(home, 0o700);
function gpg(args, input) {
  const result = spawnSync("gpg", ["--homedir", home, "--batch", ...args], {
    input,
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`gpg failed: ${result.stderr}`);
  return result.stdout;
}
// The key and passphrase travel on standard input, never in argv or a file.
// Import keeps a protected key protected; only signing needs the passphrase.
const unlock = ["--pinentry-mode", "loopback", "--passphrase-fd", "0"];
try {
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
    }
    console.log(`Signed ${file} and its checksum`);
  }
} finally {
  spawnSync("gpgconf", ["--homedir", home, "--kill", "all"]);
  rmSync(home, { recursive: true, force: true });
}
