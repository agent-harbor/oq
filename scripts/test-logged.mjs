// Real subprocess tests of scripts/logged.mjs's failure tail, and a check that
// no workflow step holding a secret can print one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

const logged = resolve("scripts/logged.mjs");
const workflows = Object.fromEntries(
  ["ci.yml", "release.yml"].map((name) => [
    name,
    readFileSync(`.github/workflows/${name}`, "utf8"),
  ]),
);
const justfile = readFileSync("Justfile", "utf8");

// A secret is read only through an expression; comments may name secrets.
// A step's `token` output is one too: the crates.io trusted-publishing token.
const readsSecrets =
  /\$\{\{[^}]*\b(?:secrets\b|github\.token\b|steps\.[\w-]+\.outputs\.token\b)/;
function steps(text) {
  return text.split(/^ {6}- /m).slice(1);
}
/** Variables any workflow step fills from a secret or the job token. */
function secretVariablesOf(files) {
  const names = new Set();
  for (const text of Object.values(files))
    for (const [, name, value] of text.matchAll(
      /^[ \t]+([A-Za-z_][A-Za-z0-9_]*):[ \t]*(.*)$/gm,
    ))
      if (readsSecrets.test(value)) names.add(name);
  return [...names].sort();
}
/** Justfile recipe bodies and dependencies, by name. */
function recipesOf(text) {
  const recipes = {};
  let current;
  for (const line of text.split("\n")) {
    const header = line.match(/^([A-Za-z0-9_-]+)(?:\s+[^:=]*)?:(?!=)(.*)$/);
    if (header) {
      current = recipes[header[1]] = {
        dependencies: header[2].trim().split(/\s+/).filter(Boolean),
        body: [],
      };
    } else if (current && /^\s+\S/.test(line)) current.body.push(line);
    else if (!/^\s*(#.*)?$/.test(line)) current = undefined;
  }
  return recipes;
}
/** Secret-bearing steps that could run logged.mjs with its tail enabled. */
function tailViolations(files, just) {
  const recipes = recipesOf(just);
  const violations = [];
  const tailing = (line) =>
    /scripts\/logged\.mjs/.test(line) &&
    !/logged\.mjs --no-console-tail /.test(line);
  function checkRecipe(name, seen, where) {
    if (seen.has(name)) return;
    seen.add(name);
    const recipe = recipes[name];
    if (!recipe) {
      violations.push(`${where}: runs unknown recipe ${name}`);
      return;
    }
    for (const dependency of recipe.dependencies)
      checkRecipe(dependency, seen, where);
    for (const line of recipe.body)
      if (tailing(line))
        violations.push(`${where}: recipe ${name} tails a log: ${line.trim()}`);
  }
  for (const [file, text] of Object.entries(files))
    for (const step of steps(text)) {
      if (!readsSecrets.test(step)) continue;
      const where = `${file} step ${step.split("\n")[0]}`;
      for (const line of step.split("\n")) {
        if (tailing(line))
          violations.push(`${where}: tails a log: ${line.trim()}`);
        for (const [, recipe] of line.matchAll(/\bjust\s+([A-Za-z0-9_-]+)/g))
          checkRecipe(recipe, new Set(), where);
      }
    }
  return violations;
}

const workflowSecrets = secretVariablesOf(workflows);
for (const name of [
  "GPG_SIGNING_KEY",
  "GPG_PASSPHRASE",
  "R2_SECRET_ACCESS_KEY",
  "CARGO_REGISTRY_TOKEN",
  "GH_TOKEN",
  "AWS_SECRET_ACCESS_KEY",
])
  assert.ok(
    workflowSecrets.includes(name),
    `secret variable discovery missed ${name}: ${workflowSecrets}`,
  );
// Variables publishing tools read even when no workflow names them today.
// The runner sets ACTIONS_ID_TOKEN_REQUEST_TOKEN in every step of a job with
// `id-token: write` (the release publish job), so no step there prints a tail.
const secretVariables = [
  ...new Set([
    ...workflowSecrets,
    "GITHUB_TOKEN",
    "NODE_AUTH_TOKEN",
    "NPM_TOKEN",
    "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  ]),
].sort();

assert.deepEqual(tailViolations(workflows, justfile), []);
// Each mutation must be reported, so the check cannot pass vacuously.
for (const [from, to, expected] of [
  [
    "logged.mjs --no-console-tail release-signing",
    "logged.mjs release-signing",
    /recipe release-sign tails a log/,
  ],
  [
    "logged.mjs --no-console-tail release-upload-",
    "logged.mjs release-upload-",
    /recipe release-upload tails a log/,
  ],
]) {
  assert.ok(justfile.includes(from), `mutation source missing: ${from}`);
  const violations = tailViolations(workflows, justfile.replace(from, to));
  assert.ok(
    violations.some((violation) => expected.test(violation)),
    `mutation ${JSON.stringify(to)} was not reported: ${JSON.stringify(violations)}`,
  );
}
{
  const publish = "run: nix develop --command node scripts/publish.mjs";
  assert.ok(workflows["release.yml"].includes(publish));
  const violations = tailViolations(
    {
      ...workflows,
      "release.yml": workflows["release.yml"].replace(
        publish,
        "run: nix develop --command just test-release",
      ),
    },
    justfile,
  );
  assert.ok(
    violations.some((violation) =>
      /recipe test-release tails a log/.test(violation),
    ),
    `a secret step running a tailing recipe was not reported: ${JSON.stringify(violations)}`,
  );
}

mkdirSync(".result", { recursive: true });
const temporary = mkdtempSync(resolve(".result/logged-test-"));
const clean = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !secretVariables.includes(key)),
);
function run(args, env = {}) {
  const result = spawnSync(process.execPath, [logged, ...args], {
    cwd: temporary,
    env: { ...clean, ...env },
    encoding: "utf8",
  });
  console.log(
    JSON.stringify({
      args,
      env: Object.keys(env),
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
    }),
  );
  if (result.error) throw result.error;
  return result;
}
try {
  const logs = join(temporary, ".result/logs");
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, "inner.log"), "INNER-LOG-CONTENT\n");
  writeFileSync(join(temporary, "outside.log"), "OUTSIDE-LOG-CONTENT\n");
  const linked = process.platform !== "win32";
  if (linked) symlinkSync("../../outside.log", join(logs, "linked.log"));
  const failing = [
    process.execPath,
    "-e",
    [
      "for (let i = 1; i <= 100; i++) console.log(`line ${i}`);",
      "console.error('error: details in .result/logs/inner.log');",
      "console.error('error: details in ../outside.log and outside.log');",
      `console.error(${JSON.stringify(`error: details in ${join(temporary, "outside.log")}`)});`,
      "console.error('error: details in .result/logs/linked.log');",
      "process.exit(3);",
    ].join("\n"),
  ];
  const tailMarker = /^line 100$/m;

  const passed = run([
    "ok",
    process.execPath,
    "-e",
    "console.log('SUCCESS-OUTPUT'); console.error('error: .result/logs/inner.log')",
  ]);
  assert.equal(passed.status, 0);
  assert.match(passed.stdout, /^ok: passed \(/);
  assert.doesNotMatch(
    passed.stdout + passed.stderr,
    /SUCCESS-OUTPUT|INNER-LOG/,
  );

  const failed = run(["tail", ...failing]);
  assert.equal(failed.status, 3);
  assert.match(failed.stderr, /tail: failed; full output: /);
  assert.match(failed.stderr, tailMarker);
  assert.match(failed.stderr, /^line 45$/m, "the last 60 lines are printed");
  assert.doesNotMatch(failed.stderr, /^line 44$/m, "only the last 60 lines");
  assert.match(failed.stderr, /INNER-LOG-CONTENT/);
  assert.doesNotMatch(failed.stderr, /OUTSIDE-LOG-CONTENT/);

  const optedOut = run(["--no-console-tail", "quiet", ...failing]);
  assert.equal(optedOut.status, 3);
  assert.match(optedOut.stderr, /quiet: failed; full output: /);
  assert.doesNotMatch(optedOut.stderr, /line \d|INNER-LOG|OUTSIDE-LOG/);

  const empty = run(["empty-secret", ...failing], { GPG_PASSPHRASE: "" });
  assert.match(empty.stderr, tailMarker, "an empty variable holds no secret");

  for (const name of secretVariables) {
    const guarded = run(["guarded", ...failing], { [name]: "value" });
    assert.equal(guarded.status, 3);
    assert.match(guarded.stderr, /guarded: failed; full output: /);
    assert.match(
      guarded.stderr,
      new RegExp(`no console tail while ${name} is set`),
    );
    assert.doesNotMatch(
      guarded.stderr,
      /line \d|INNER-LOG|OUTSIDE-LOG|value/,
      `${name} must suppress the tail`,
    );
  }
  console.log(
    JSON.stringify({ passed: true, secretVariables, symlinkChecked: linked }),
  );
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
