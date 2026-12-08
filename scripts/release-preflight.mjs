/** Release preconditions shared by the upload and publishing steps. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

/** The workspace version, which the npm package must share. */
export function releaseVersion() {
  const version = /\[workspace.package\]\s*version = "([^"]+)"/.exec(
    readFileSync("Cargo.toml", "utf8"),
  )?.[1];
  if (!version) throw new Error("Cannot read the workspace version");
  if (JSON.parse(readFileSync("package.json", "utf8")).version !== version)
    throw new Error("Cargo and npm versions differ");
  return version;
}

/** A release runs only for a tag that names the version and is on `stable`. */
export function checkReleaseRef(version) {
  if (process.env.GITHUB_REF_NAME !== `v${version}`)
    throw new Error("Release tag must match the workspace version");
  const result = spawnSync(
    "git",
    ["merge-base", "--is-ancestor", "HEAD", "origin/stable"],
    { stdio: "inherit" },
  );
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error("Release commit must be reachable from origin/stable");
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const version = releaseVersion();
  checkReleaseRef(version);
  console.log(`Releasing oq ${version}`);
}
