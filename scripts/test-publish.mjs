// The registry lookups that make publishing idempotent, against a local HTTP
// server answering as crates.io and the npm registry do. The publishing steps
// themselves upload to public registries and run only in the release job.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import {
  crates,
  crateUrl,
  npmPackage,
  npmUrl,
  published,
  releaseAssets,
  releaseKey,
  trustedPublishingProblems,
} from "./publish.mjs";

const manifest = (path) => readFileSync(path, "utf8");
// Dependency order: the CLI requires the library from the registry.
assert.deepEqual(crates, ["org-query", "org-query-cli"]);
assert.match(manifest("crates/oq-core/Cargo.toml"), /name = "org-query"\n/);
assert.match(manifest("crates/oq/Cargo.toml"), /name = "org-query-cli"\n/);
assert.match(manifest("crates/oq/Cargo.toml"), /\norg-query\.workspace = true/);
assert.equal(JSON.parse(readFileSync("package.json", "utf8")).name, npmPackage);
assert.equal(
  crateUrl("org-query", "1.2.3"),
  "https://crates.io/api/v1/crates/org-query/1.2.3",
);
assert.equal(
  npmUrl("org-query", "1.2.3"),
  "https://registry.npmjs.org/org-query/1.2.3",
);

// Publishing runs only with trusted-publishing credentials: the crates.io
// token from the auth action, the job's OIDC request variables for npm, and
// npm/Node versions that perform the OIDC exchange. Long-lived npm tokens are
// refused, since npm would fall back to one silently.
const oidcEnv = {
  CARGO_REGISTRY_TOKEN: "short-lived",
  GH_TOKEN: "job-token",
  GITHUB_ACTIONS: "true",
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.example/",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request",
};
const supported = { npm: "11.11.0\n", node: "v24.14.1" };
assert.deepEqual(trustedPublishingProblems(oidcEnv, supported), []);
assert.deepEqual(
  trustedPublishingProblems(oidcEnv, { npm: "11.5.1", node: "v22.14.0" }),
  [],
);
for (const [change, versions, expected] of [
  [{ CARGO_REGISTRY_TOKEN: "" }, supported, /CARGO_REGISTRY_TOKEN is missing/],
  [{ GH_TOKEN: undefined }, supported, /GH_TOKEN is missing/],
  [{ GITHUB_ACTIONS: undefined }, supported, /only in GitHub Actions/],
  [{ ACTIONS_ID_TOKEN_REQUEST_URL: "" }, supported, /id-token: write/],
  [{ ACTIONS_ID_TOKEN_REQUEST_TOKEN: undefined }, supported, /id-token: write/],
  [{ NODE_AUTH_TOKEN: "npm_x" }, supported, /NODE_AUTH_TOKEN is set/],
  [{ NPM_TOKEN: "npm_x" }, supported, /NPM_TOKEN is set/],
  [{}, { npm: "11.5.0", node: "v24.14.1" }, /npm 11.5.0 is older/],
  [{}, { npm: "10.9.2", node: "v24.14.1" }, /npm 10.9.2 is older/],
  [{}, { npm: "", node: "v24.14.1" }, /npm \(unknown\) is older/],
  [{}, { npm: "11.11.0", node: "v22.13.1" }, /Node v22.13.1 is older/],
  [{}, { npm: "11.11.0", node: "v20.19.0" }, /Node v20.19.0 is older/],
]) {
  const problems = trustedPublishingProblems(
    { ...oidcEnv, ...change },
    versions,
  );
  assert.equal(problems.length, 1, JSON.stringify(problems));
  assert.match(problems[0], expected);
}

// The GitHub release carries the committed release public key beside the
// signed archives, under the name users fetch it by.
assert.equal(releaseKey, resolve("keys/agent-harbor-release-signing-key.asc"));
mkdirSync(".result", { recursive: true });
const release = mkdtempSync(resolve(".result/publish-test-"));
try {
  const signed = ["oq-v1.2.3-linux-x64.tar.gz", "org-query-1.2.3.tgz"];
  for (const archive of signed)
    for (const suffix of ["", ".asc", ".sha256", ".sha256.asc"])
      writeFileSync(join(release, `${archive}${suffix}`), "fixture\n");
  const { artifacts, npm } = releaseAssets(release);
  assert.equal(npm, join(release, "org-query-1.2.3.tgz"));
  assert.deepEqual(
    artifacts.map((f) => basename(f)).sort(),
    [
      "agent-harbor-release-signing-key.asc",
      ...signed.flatMap((a) =>
        ["", ".asc", ".sha256", ".sha256.asc"].map((s) => `${a}${s}`),
      ),
    ].sort(),
  );
  assert.ok(artifacts.includes(releaseKey));
  // A key file among the release files would shadow the committed one.
  writeFileSync(join(release, "agent-harbor-release-signing-key.asc"), "x\n");
  assert.throws(() => releaseAssets(release), /must not hold/);
  rmSync(join(release, "agent-harbor-release-signing-key.asc"));
  rmSync(join(release, "org-query-1.2.3.tgz.sha256.asc"));
  assert.throws(() => releaseAssets(release), /Missing signatures/);
} finally {
  rmSync(release, { recursive: true, force: true });
}

const flaky = new Map();
const agents = [];
const server = createServer((request, response) => {
  agents.push(request.headers["user-agent"]);
  const send = (status, body) => {
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(body));
  };
  const path = request.url;
  if (path === "/api/v1/crates/org-query/1.0.0")
    return send(200, { version: { num: "1.0.0", yanked: false } });
  if (path === "/api/v1/crates/org-query/0.9.0")
    return send(200, { version: { num: "0.9.0", yanked: true } });
  if (path === "/org-query/1.0.0") return send(200, { version: "1.0.0" });
  if (path === "/api/v1/crates/flaky/1.0.0") {
    flaky.set(path, (flaky.get(path) ?? 0) + 1);
    return flaky.get(path) < 3
      ? send(503, {})
      : send(200, { version: { yanked: false } });
  }
  if (path === "/forbidden/1.0.0") return send(403, {});
  return send(404, { errors: [{ detail: "Not Found" }] });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const yanked = (body) => body?.version?.yanked === true;
try {
  assert.equal(
    await published(crateUrl("org-query", "1.0.0", base), yanked),
    true,
  );
  assert.equal(
    await published(crateUrl("org-query", "1.0.1", base), yanked),
    false,
  );
  assert.equal(
    await published(crateUrl("org-query-cli", "1.0.0", base), yanked),
    false,
  );
  await assert.rejects(
    published(crateUrl("org-query", "0.9.0", base), yanked),
    /is yanked/,
  );
  assert.equal(await published(npmUrl("org-query", "1.0.0", base)), true);
  assert.equal(await published(npmUrl("org-query", "1.0.1", base)), false);
  // Transient registry errors are retried; other answers are never guessed.
  assert.equal(await published(crateUrl("flaky", "1.0.0", base), yanked), true);
  assert.equal(flaky.get("/api/v1/crates/flaky/1.0.0"), 3);
  await assert.rejects(published(`${base}/forbidden/1.0.0`), /HTTP 403/);
  assert.ok(agents.every((agent) => /^oq-release /.test(agent)));
  console.log(
    "Trusted-publishing preconditions, release assets with the release key, and registry lookups for idempotent publishing passed",
  );
} finally {
  server.close();
}
