// The registry lookups that make publishing idempotent, against a local HTTP
// server answering as crates.io and the npm registry do. The publishing steps
// themselves upload to public registries and run only in the release job.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { crates, crateUrl, npmPackage, npmUrl, published } from "./publish.mjs";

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
  console.log("Registry lookups for idempotent publishing passed");
} finally {
  server.close();
}
