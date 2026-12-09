/**
 * Publish a release: the `org-query` and `org-query-cli` crates, the
 * `org-query` npm package, and the GitHub release with the signed archives.
 *
 * Every step first asks its registry whether this version is already there and
 * skips it if so, so a rerun after a partial publish completes the remaining
 * steps instead of failing on the published ones.
 */
import { readdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { checkReleaseRef, releaseVersion } from "./release-preflight.mjs";

/** Crates in dependency order: the CLI depends on the library. */
export const crates = ["org-query", "org-query-cli"];
export const npmPackage = "org-query";
/** The committed release public key, attached to every GitHub release. */
export const releaseKey = fileURLToPath(
  new URL("../keys/agent-harbor-release-signing-key.asc", import.meta.url),
);
const userAgent = "oq-release (https://github.com/agent-harbor/oq)";

/**
 * Whether `url` names a published version: 200 means published, 404 means
 * not; anything else is an error rather than a guess.
 */
export async function published(url, isYanked = () => false) {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url, {
      headers: { "User-Agent": userAgent, Accept: "application/json" },
    });
    if (response.status === 404) return false;
    if (response.ok) {
      if (isYanked(await response.json()))
        throw new Error(`${url} is yanked; release a new version instead`);
      return true;
    }
    if (attempt === 5 || response.status < 500)
      throw new Error(`${url} answered HTTP ${response.status}`);
    await new Promise((r) => setTimeout(r, attempt * 2000));
  }
}

export function crateUrl(name, version, base = "https://crates.io") {
  return `${base}/api/v1/crates/${name}/${version}`;
}

export function npmUrl(name, version, base = "https://registry.npmjs.org") {
  return `${base}/${name}/${version}`;
}

/**
 * Why this environment cannot publish by trusted publishing, if it cannot.
 *
 * Crates publish with the short-lived token rust-lang/crates-io-auth-action
 * obtains; npm exchanges the job's GitHub OIDC token itself, which needs the
 * job's `id-token: write` permission and npm >= 11.5.1 on Node >= 22.14.0.
 * A long-lived npm token is refused rather than ignored: npm falls back to it
 * silently when the OIDC exchange fails, which would publish without
 * provenance through a credential the release no longer manages.
 */
export function trustedPublishingProblems(env, versions) {
  const problems = [];
  if (!env.CARGO_REGISTRY_TOKEN)
    problems.push(
      "CARGO_REGISTRY_TOKEN is missing; the release job obtains it from rust-lang/crates-io-auth-action",
    );
  if (!env.GH_TOKEN) problems.push("GH_TOKEN is missing");
  if (env.GITHUB_ACTIONS !== "true")
    problems.push("npm trusted publishing runs only in GitHub Actions");
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN)
    problems.push(
      "No GitHub OIDC token is available; the publish job needs `permissions: id-token: write`",
    );
  for (const name of ["NODE_AUTH_TOKEN", "NPM_TOKEN"])
    if (env[name])
      problems.push(
        `${name} is set; npm publishes by OIDC trusted publishing only`,
      );
  const shown = (version) => String(version ?? "").trim() || "(unknown)";
  if (!atLeast(versions.npm, [11, 5, 1]))
    problems.push(`npm ${shown(versions.npm)} is older than 11.5.1`);
  if (!atLeast(versions.node, [22, 14, 0]))
    problems.push(`Node ${shown(versions.node)} is older than 22.14.0`);
  return problems;
}

function atLeast(version, minimum) {
  const parts = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? "").trim());
  if (!parts) return false;
  for (let i = 0; i < 3; i++) {
    const part = Number(parts[i + 1]);
    if (part !== minimum[i]) return part > minimum[i];
  }
  return true;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args[0]} failed`);
  return result;
}

/**
 * The GitHub release assets: every signed archive in `directory` with its
 * checksum and signatures, and the release public key that verifies them.
 */
export function releaseAssets(directory) {
  const artifacts = readdirSync(directory)
    .filter((f) => /\.(tar\.gz|tgz|sha256|asc)$/.test(f))
    .map((f) => join(directory, f));
  const npm = artifacts.filter((f) => f.endsWith(".tgz"));
  if (npm.length !== 1 || !artifacts.some((f) => f.endsWith(".tar.gz")))
    throw new Error("Native archives and one npm release archive are required");
  for (const artifact of artifacts.filter((f) => /\.(tar\.gz|tgz)$/.test(f))) {
    if (
      !artifacts.includes(`${artifact}.asc`) ||
      !artifacts.includes(`${artifact}.sha256.asc`)
    )
      throw new Error(`Missing signatures for ${artifact}`);
  }
  if (artifacts.some((f) => basename(f) === basename(releaseKey)))
    throw new Error(`${directory} must not hold ${basename(releaseKey)}`);
  return { artifacts: [...artifacts, releaseKey], npm: npm[0] };
}

async function main() {
  const version = releaseVersion();
  checkReleaseRef(version);
  const tag = `v${version}`;
  const npmVersion = spawnSync("npm", ["--version"], { encoding: "utf8" });
  if (npmVersion.error) throw npmVersion.error;
  const problems = trustedPublishingProblems(process.env, {
    npm: npmVersion.stdout,
    node: process.version,
  });
  if (problems.length > 0)
    throw new Error(
      `Cannot publish by trusted publishing:\n- ${problems.join("\n- ")}`,
    );
  const { artifacts, npm } = releaseAssets(".result/release");

  // One multi-package publish uploads the missing crates in dependency order
  // and waits for each to reach the crates.io index before publishing the
  // crates that depend on it. The release workflow's unprivileged `packages`
  // job already built both crates from their packaged sources
  // (`just release-crates`), so this job runs no dependency build scripts.
  const missing = [];
  for (const name of crates) {
    if (
      await published(
        crateUrl(name, version),
        (body) => body?.version?.yanked === true,
      )
    )
      console.log(`crates.io already has ${name} ${version}; skipping`);
    else missing.push(name);
  }
  if (missing.length > 0)
    run("cargo", [
      "publish",
      "--locked",
      "--no-verify",
      ...missing.flatMap((name) => ["-p", name]),
    ]);

  if (await published(npmUrl(npmPackage, version)))
    console.log(`npm already has ${npmPackage} ${version}; skipping`);
  // `npm publish` (not `npm stage publish`): the package's trusted publisher
  // must allow it. --provenance makes a publish that cannot attest fail
  // instead of silently publishing without provenance.
  else run("npm", ["publish", "--access", "public", "--provenance", npm]);

  writeFileSync(
    ".result/release-notes.txt",
    `oq ${version}\n\nNative Org document tools and the shared Rust/WebAssembly package. SHA-256 checksums and detached signatures accompany the archives, which are also available from https://downloads.agent-harbor.com/oq/${tag}/. The signatures verify with the Agent Harbor release key, attached as agent-harbor-release-signing-key.asc and published at https://downloads.agent-harbor.com/agent-harbor-release-signing-key.asc.\n`,
  );
  const view = spawnSync("gh", ["release", "view", tag, "--json", "tagName"], {
    encoding: "utf8",
  });
  if (view.error) throw view.error;
  if (view.status === 0) {
    console.log(`GitHub release ${tag} exists; uploading its assets again`);
    run("gh", ["release", "upload", tag, "--clobber", ...artifacts]);
  } else if (/release not found/i.test(view.stderr)) {
    run("gh", [
      "release",
      "create",
      tag,
      "--verify-tag",
      "--title",
      `oq ${version}`,
      "--notes-file",
      ".result/release-notes.txt",
      ...artifacts,
    ]);
  } else {
    throw new Error(`gh release view failed: ${view.stderr}`);
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await main();
