/**
 * Upload the signed release files to the public downloads bucket with rclone.
 *
 *   node scripts/release-upload.mjs versioned [directory]
 *   node scripts/release-upload.mjs latest [directory]
 *
 * `versioned` first publishes the release public key committed at
 * keys/agent-harbor-release-signing-key.asc as
 * `agent-harbor-release-signing-key.asc` at the bucket root and under `oq/`.
 * An existing key object must already be byte-identical: replacing the
 * release key is a deliberate act, done by hand, never by a release.
 *
 * It then writes every archive with its `.asc`, `.sha256`, and
 * `.sha256.asc` to `oq/v<version>/` under its released name. An existing
 * archive or checksum must already be byte-identical (a published version is
 * never replaced); signatures are refreshed, since any valid signature by the
 * release key covers the same bytes.
 *
 * `latest` makes `oq/latest/` hold exactly this release under versionless
 * names: `oq-v1.2.3-linux-x64.tar.gz` becomes `oq-latest-linux-x64.tar.gz`
 * and `org-query-1.2.3.tgz` becomes `org-query-latest.tgz`, each with its
 * signature and its versioned checksum file and signature, byte-identical to
 * the versioned ones (so the checksum file names the version). Prereleases and
 * versions older than the current `latest` leave it unchanged.
 *
 * Both stages download every uploaded object again and compare it with the
 * local file. Credentials come from R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY,
 * and CLOUDFLARE_ACCOUNT_ID (the endpoint is
 * https://<account>.r2.cloudflarestorage.com); R2_ENDPOINT replaces that
 * endpoint, e.g. for a local S3-compatible test server. rclone receives them
 * only through its environment and never logs at a level that prints them.
 */
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { releaseVersion } from "./release-preflight.mjs";

const bucket = "downloads-agent-harbor";
const domain = "https://downloads.agent-harbor.com";
const keyName = "agent-harbor-release-signing-key.asc";
const releaseKey = fileURLToPath(
  new URL(`../keys/${keyName}`, import.meta.url),
);
/** Bucket directories that serve the release key, as `<dir>/<keyName>`. */
const keyHomes = ["", "oq"];
const stage = process.argv[2];
if (stage !== "versioned" && stage !== "latest")
  throw new Error("usage: release-upload.mjs versioned|latest [directory]");
const directory = resolve(process.argv[3] ?? ".result/release");
const version = releaseVersion();

for (const name of ["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"])
  if (!process.env[name])
    throw new Error(`Release upload requires ${name} in the environment`);
if (!process.env.R2_ENDPOINT && !process.env.CLOUDFLARE_ACCOUNT_ID)
  throw new Error(
    "Release upload requires CLOUDFLARE_ACCOUNT_ID in the environment",
  );
const endpoint =
  process.env.R2_ENDPOINT ??
  `https://${process.env.CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com`;

const escaped = version.replaceAll(".", "\\.");
const versionToken = new RegExp(`-v?${escaped}(?=[-.])`);
const files = readdirSync(directory);
const archives = files.filter((f) => /\.(tar\.gz|tgz)$/.test(f)).sort();
if (
  !archives.some((f) => f.endsWith(".tar.gz")) ||
  !archives.some((f) => f.endsWith(".tgz"))
)
  throw new Error("Native and npm release archives are required");
const publicKey = readFileSync(releaseKey);
if (
  !publicKey
    .toString("latin1")
    .startsWith("-----BEGIN PGP PUBLIC KEY BLOCK-----") ||
  publicKey.includes("PRIVATE KEY BLOCK")
)
  throw new Error(`${releaseKey} must be an armored public key alone`);
for (const archive of archives) {
  if (!versionToken.test(archive))
    throw new Error(`${archive} does not carry version ${version}`);
  for (const suffix of [".asc", ".sha256", ".sha256.asc"])
    if (!files.includes(`${archive}${suffix}`))
      throw new Error(`Missing ${archive}${suffix}`);
  const digest = createHash("sha256")
    .update(readFileSync(join(directory, archive)))
    .digest("hex");
  if (
    readFileSync(join(directory, `${archive}.sha256`), "utf8") !==
    `${digest}  ${archive}\n`
  )
    throw new Error(`${archive}.sha256 does not match the archive`);
}

mkdirSync(".result", { recursive: true });
const temporary = mkdtempSync(resolve(`.result/upload-${stage}-`));
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("RCLONE_")),
);
writeFileSync(join(temporary, "rclone.conf"), "");
Object.assign(env, {
  RCLONE_CONFIG: join(temporary, "rclone.conf"),
  RCLONE_CONFIG_OQRELEASE_TYPE: "s3",
  RCLONE_CONFIG_OQRELEASE_PROVIDER: "Cloudflare",
  RCLONE_CONFIG_OQRELEASE_ACCESS_KEY_ID: process.env.R2_ACCESS_KEY_ID,
  RCLONE_CONFIG_OQRELEASE_SECRET_ACCESS_KEY: process.env.R2_SECRET_ACCESS_KEY,
  RCLONE_CONFIG_OQRELEASE_ENDPOINT: endpoint,
  RCLONE_CONFIG_OQRELEASE_ACL: "private",
  RCLONE_CONFIG_OQRELEASE_NO_CHECK_BUCKET: "true",
});
function rclone(args, capture = false, encoding = "utf8") {
  const result = spawnSync("rclone", args, {
    env,
    encoding,
    stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`rclone ${args[0]} failed`);
  return result.stdout;
}
function directoryOf(home) {
  return `oqrelease:${bucket}${home ? `/${home}` : ""}`;
}
/**
 * Publish the release key to every key home, refusing to replace an existing
 * object with different bytes, then download it again and compare.
 */
function uploadKey(staged) {
  mkdirSync(staged);
  copyFileSync(releaseKey, join(staged, keyName));
  const only = ["--max-depth", "1", "--include", `/${keyName}`];
  for (const home of keyHomes) {
    const target = directoryOf(home);
    const url = `${domain}/${home ? `${home}/` : ""}${keyName}`;
    if (rclone(["lsf", "--files-only", ...only, target], true).trim()) {
      const existing = rclone(["cat", ...only, target], true, "buffer");
      if (!existing.equals(publicKey))
        throw new Error(
          `${url} holds a different key than ${releaseKey}; replacing the release key is a deliberate act: replace that object by hand first`,
        );
    }
  }
  for (const home of keyHomes) {
    const target = directoryOf(home);
    rclone([
      "copy",
      "--checksum",
      "--immutable",
      "--header-upload",
      revalidate,
      "--header-upload",
      "Content-Type: application/pgp-keys",
      staged,
      target,
    ]);
    rclone(["check", "--one-way", "--download", ...only, staged, target]);
    console.log(`${domain}/${home ? `${home}/` : ""}${keyName}`);
  }
}
function remote(prefix) {
  return `oqrelease:${bucket}/oq/${prefix}`;
}
function semver(text) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(text);
  return match && match.slice(1).map(Number);
}
function newer(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}
const immutable = "Cache-Control: public, max-age=31536000, immutable";
const revalidate = "Cache-Control: no-cache, max-age=0, must-revalidate";

try {
  const staged = join(temporary, stage);
  mkdirSync(staged);
  if (stage === "versioned") {
    uploadKey(join(temporary, "key"));
    for (const archive of archives)
      for (const suffix of ["", ".asc", ".sha256", ".sha256.asc"])
        copyFileSync(
          join(directory, `${archive}${suffix}`),
          join(staged, `${archive}${suffix}`),
        );
    const target = remote(`v${version}`);
    const common = ["--checksum", "--header-upload", immutable];
    rclone([
      "copy",
      ...common,
      "--immutable",
      "--exclude",
      "*.asc",
      staged,
      target,
    ]);
    rclone(["copy", ...common, "--include", "*.asc", staged, target]);
    rclone(["check", "--one-way", "--download", staged, target]);
    for (const file of readdirSync(staged).sort())
      console.log(`${domain}/oq/v${version}/${file}`);
  } else {
    const current = semver(version);
    if (!current) {
      console.log(`oq/latest unchanged: ${version} is a prerelease`);
    } else {
      const target = remote("latest");
      const published = rclone(["cat", "--include", "*.sha256", target], true);
      const previous = [
        ...published.matchAll(/-v?(\d+\.\d+\.\d+)(?=[-.])/g),
      ].map((m) => semver(m[1]));
      const newest = previous.reduce(
        (a, b) => (a && !newer(b, a) ? a : b),
        null,
      );
      if (newest && newer(newest, current)) {
        console.log(
          `oq/latest unchanged: it holds ${newest.join(".")}, newer than ${version}`,
        );
      } else {
        for (const archive of archives) {
          const alias = archive.replace(versionToken, "-latest");
          for (const suffix of ["", ".asc", ".sha256", ".sha256.asc"])
            copyFileSync(
              join(directory, `${archive}${suffix}`),
              join(staged, `${alias}${suffix}`),
            );
        }
        rclone([
          "sync",
          "--checksum",
          "--header-upload",
          revalidate,
          staged,
          target,
        ]);
        rclone(["check", "--download", staged, target]);
        for (const file of readdirSync(staged).sort())
          console.log(`${domain}/oq/latest/${file}`);
      }
    }
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
