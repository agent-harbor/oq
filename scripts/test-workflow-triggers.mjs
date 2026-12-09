// Check the workflows' runner and secret policy, then execute the exact pinned
// shared trigger guard, not a local substitute for its logic.
import assert from "node:assert/strict";
import {
  existsSync,
  readFileSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { resolve, join } from "node:path";
import { spawnSync } from "node:child_process";

// Every job runs on a GitHub-hosted runner; each platform leg has one image.
const legs = {
  "linux-x64": "ubuntu-24.04",
  "linux-arm64": "ubuntu-24.04-arm",
  "macos-arm64": "macos-15",
  "windows-x64": "windows-2025",
  "windows-arm64": "windows-11-arm",
};
const allLegs = Object.keys(legs);
// The runners and matrix legs each job must have. A job missing here fails,
// so a new job states its runner policy in this test.
const expectedJobs = {
  "ci.yml": {
    test: allLegs,
    lint: "ubuntu-24.04",
    "nix-build": ["linux-x64", "linux-arm64", "macos-arm64"],
    archive: "ubuntu-24.04",
  },
  "release.yml": {
    verify: null,
    archives: allLegs,
    packages: "ubuntu-24.04",
    publish: "ubuntu-24.04",
  },
};
// The only jobs that may read secrets. The publish job reads the `release`
// environment's; the CI archive job reads the optional log-mirror
// credentials and must be skipped for pull requests and tags.
const secretJobs = {
  "release.yml": {
    publish: (job) =>
      /^ {4}environment: release$/m.test(job) ||
      "the publish job must run in the `release` environment",
  },
  "ci.yml": {
    archive: (job) => {
      const condition = job.match(/^ {4}if: (.*)$/m)?.[1] ?? "";
      return (
        (condition.includes("github.event_name != 'pull_request'") &&
          condition.includes("!startsWith(github.ref, 'refs/tags/')")) ||
        "the archive job must be skipped for pull requests and tags"
      );
    },
  },
};

// The only jobs granted more than the workflow default `contents: read`, with
// their exact grants. The publish job writes the GitHub release and requests
// the OIDC token that crates.io and npm trusted publishing exchange for
// short-lived publish tokens.
const privilegedJobs = {
  "release.yml": { publish: "      contents: write\n      id-token: write\n" },
};
// Publishing uses no stored registry token: crates.io's comes from the pinned
// auth action, and npm exchanges the OIDC token itself.
const cratesAuthAction = "rust-lang/crates-io-auth-action";
const cratesToken =
  "          CARGO_REGISTRY_TOKEN: ${{ steps.crates-io-auth.outputs.token }}";
const longLivedRegistryTokens =
  /\bsecrets\.CARGO_REGISTRY_TOKEN\b|\bNPM_TOKEN\b|\bNODE_AUTH_TOKEN\b/;
// Credentials the nix.conf token must be gone before: secrets, the crates.io
// auth action, and the token it outputs.
const usesCredentials = new RegExp(
  `${/\$\{\{[^}]*\b(?:secrets\b|steps\.[\w-]+\.outputs\.token\b)/.source}|${cratesAuthAction}@`,
);

// A secret is read only through an expression; comments may name secrets.
const readsSecrets = /\$\{\{[^}]*\bsecrets\b/;
const nixTokenStrip = "sudo sed -i '/^access-tokens *=/d' /etc/nix/nix.conf";

// The workflows use one indentation layout (two-space keys, jobs at two
// spaces, job keys at four), which this reader relies on instead of a YAML
// dependency; a layout change fails the expected-job checks.
function topLevelBlock(text, key) {
  const match = text.match(
    new RegExp(`^${key}:.*\\n((?:[ #].*\\n|\\n)*)`, "m"),
  );
  return match ? match[1] : undefined;
}
function jobsOf(text) {
  const block = topLevelBlock(text, "jobs") ?? "";
  const jobs = {};
  let name;
  for (const line of block.split("\n")) {
    const header = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (header) jobs[(name = header[1])] = "";
    else if (name) jobs[name] += `${line}\n`;
  }
  return jobs;
}
function workflowViolations(files) {
  const violations = [];
  const fail = (file, message) => violations.push(`${file}: ${message}`);
  for (const [file, text] of Object.entries(files)) {
    if (/self-hosted/i.test(text)) fail(file, "names a self-hosted runner");
    if (/pull_request_target|workflow_run/.test(text))
      fail(file, "uses a trigger that runs with secrets for fork code");
    if (/secrets:\s*inherit/.test(text))
      fail(file, "passes secrets to a called workflow");
    if (!/^permissions:\n {2}contents: read\n(?!\s)/m.test(text))
      fail(file, "must default to `permissions: contents: read` only");
    if (/write-all|read-all/.test(text))
      fail(file, "grants blanket permissions");
    if (longLivedRegistryTokens.test(text))
      fail(file, "names a long-lived registry token; publish by OIDC instead");
    for (const match of text.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)(.*)$/gm)) {
      const [, target, rest] = match;
      if (target.startsWith("./")) continue;
      if (
        !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(\/[^@\s]+)?@[0-9a-f]{40}$/.test(
          target,
        )
      )
        fail(file, `action ${target} is not pinned to a full commit SHA`);
      else if (!/^\s+#\s*\S/.test(rest))
        fail(file, `action ${target} has no version comment`);
    }
    const jobs = jobsOf(text);
    const expected = expectedJobs[file] ?? {};
    for (const name of new Set([
      ...Object.keys(jobs),
      ...Object.keys(expected),
    ])) {
      const job = jobs[name];
      if (job === undefined) {
        fail(file, `job ${name} is missing`);
        continue;
      }
      if (!(name in expected)) {
        fail(file, `job ${name} has no runner policy in this test`);
        continue;
      }
      const runsOn = job.match(/^ {4}runs-on:\s*(.*)$/m)?.[1];
      const want = expected[name];
      if (want === null) {
        if (runsOn !== undefined)
          fail(file, `job ${name} must not set runs-on`);
      } else if (typeof want === "string") {
        if (runsOn !== want)
          fail(file, `job ${name} runs on ${runsOn}, expected ${want}`);
      } else {
        if (runsOn !== "${{ matrix.runner }}")
          fail(file, `job ${name} must run on its matrix leg's runner`);
        const entries = [
          ...job.matchAll(/-\s+name:\s*(\S+)\n\s+runner:\s*(\S+)\n/g),
        ].map(([, leg, runner]) => [leg, runner]);
        if ((job.match(/^\s+runner:/gm) ?? []).length !== entries.length)
          fail(file, `job ${name} has a runner outside a named leg`);
        checkLegs(file, name, entries, want, fail);
      }
      const grant = privilegedJobs[file]?.[name];
      if (/^ {4}permissions:/m.test(job)) {
        const granted = job.match(/^ {4}permissions:\n((?: {6}.*\n)*)/m)[1];
        if (grant === undefined)
          fail(file, `job ${name} grants permissions beyond contents: read`);
        else if (granted !== grant)
          fail(file, `job ${name} must grant exactly ${JSON.stringify(grant)}`);
      } else if (grant !== undefined)
        fail(file, `job ${name} must grant exactly ${JSON.stringify(grant)}`);
      if (/\bid-token:/.test(job)) {
        // npm would fall back silently to the token setup-node's
        // registry-url writes into .npmrc; crates.io's comes only from the
        // pinned auth action, straight into the publish step.
        if (/^ {10}registry-url:/m.test(job))
          fail(
            file,
            `job ${name} configures a registry token via registry-url`,
          );
        const auth = job.match(
          new RegExp(
            `^ {6}- uses: ${cratesAuthAction}@\\S+.*\\n {8}id: crates-io-auth$`,
            "m",
          ),
        );
        if (!auth || !job.includes(`${cratesToken}\n`))
          fail(
            file,
            `job ${name} must publish crates with the ${cratesAuthAction} token`,
          );
        // Only the publish step receives the crates.io token.
        if ((job.match(/\bsteps\.[\w-]+\.outputs\.token\b/g) ?? []).length > 1)
          fail(file, `job ${name} passes the crates.io token to another step`);
      }
      if (readsSecrets.test(job)) {
        const check = secretJobs[file]?.[name];
        if (!check) fail(file, `job ${name} reads secrets`);
        else if (check(job) !== true) fail(file, check(job));
      }
      for (const step of job.split(/^ {6}- /m).slice(1))
        if (
          /^uses: actions\/checkout@/.test(step) &&
          !/^ {10}persist-credentials: false$/m.test(step)
        )
          fail(file, `job ${name} leaves its token in the checkout`);
      // install-nix-action writes the job token into nix.conf; a job whose
      // token can write must remove it before any step reads a secret or
      // obtains a registry token.
      if (/^ {4}permissions:/m.test(job)) {
        const install = job.indexOf("cachix/install-nix-action@");
        const strip = job.search(
          new RegExp(
            `^ {10}${nixTokenStrip.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}$`,
            "m",
          ),
        );
        const secret = job.search(usesCredentials);
        if (
          install !== -1 &&
          (strip < install || (secret !== -1 && strip > secret))
        )
          fail(file, `job ${name} keeps its token in nix.conf`);
      }
    }
    const outside = text.replace(topLevelBlock(text, "jobs") ?? "", "");
    if (readsSecrets.test(outside)) fail(file, "reads secrets outside a job");
  }
  const ci = topLevelBlock(files["ci.yml"] ?? "", "on") ?? "";
  if (!/^ {2}pull_request:/m.test(ci))
    fail("ci.yml", "must run for pull requests");
  return violations;
}
function checkLegs(file, job, entries, want, fail) {
  const names = entries.map(([leg]) => leg).sort();
  if (JSON.stringify(names) !== JSON.stringify([...want].sort()))
    fail(file, `job ${job} legs ${names} differ from ${want}`);
  for (const [leg, runner] of entries)
    if (legs[leg] !== runner)
      fail(
        file,
        `job ${job} leg ${leg} runs on ${runner}, expected ${legs[leg]}`,
      );
}

const workflowFiles = Object.fromEntries(
  ["ci.yml", "release.yml"].map((name) => [
    name,
    readFileSync(`.github/workflows/${name}`, "utf8"),
  ]),
);
assert.deepEqual(workflowViolations(workflowFiles), []);
// Each mutation must be reported, so the checks above cannot pass vacuously.
const mutations = [
  [
    "ci.yml",
    "runner: ubuntu-24.04-arm",
    'runner: "self-hosted"',
    /self-hosted runner/,
  ],
  [
    "release.yml",
    "runs-on: ubuntu-24.04\n",
    "runs-on: [self-hosted, linux, x64]\n",
    /self-hosted runner/,
  ],
  [
    "ci.yml",
    "runner: macos-15",
    "runner: macos-14",
    /leg macos-arm64 runs on macos-14/,
  ],
  [
    "ci.yml",
    "actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd",
    "actions/checkout@v6",
    /actions\/checkout@v6 is not pinned/,
  ],
  [
    "release.yml",
    "@382a9ed9481c7c1f94f68b72ef105b3417c73877 # v32.1.0",
    "@382a9ed9481c7c1f94f68b72ef105b3417c73877",
    /has no version comment/,
  ],
  ["ci.yml", "  pull_request:\n", "  pull_request_target:\n", /fork code/],
  [
    "release.yml",
    "    uses: ./.github/workflows/ci.yml\n",
    "    uses: ./.github/workflows/ci.yml\n    secrets: inherit\n",
    /passes secrets/,
  ],
  ["release.yml", "    environment: release\n", "", /`release` environment/],
  [
    "release.yml",
    "      - run: nix develop --command just release-crates\n",
    "      - run: nix develop --command just release-crates\n        env:\n          TOKEN: ${{ secrets.CARGO_REGISTRY_TOKEN }}\n",
    /job packages reads secrets/,
  ],
  [
    "ci.yml",
    " && github.event_name != 'pull_request'",
    "",
    /skipped for pull requests/,
  ],
  [
    "ci.yml",
    "  lint:\n    runs-on: ubuntu-24.04\n",
    "  lint:\n    runs-on: ubuntu-24.04\n    permissions:\n      contents: write\n",
    /job lint grants permissions/,
  ],
  [
    "release.yml",
    `          ${nixTokenStrip}\n`,
    "",
    /job publish keeps its token in nix.conf/,
  ],
  [
    "ci.yml",
    "          fetch-depth: 0\n          persist-credentials: false\n",
    "          fetch-depth: 0\n",
    /job lint leaves its token in the checkout/,
  ],
  [
    "release.yml",
    "permissions:\n  contents: read\n",
    "permissions: write-all\n",
    /blanket permissions/,
  ],
  [
    "release.yml",
    "permissions:\n  contents: read\n",
    "permissions:\n  contents: read\n  id-token: write\n",
    /must default to `permissions: contents: read` only/,
  ],
  [
    "ci.yml",
    "  lint:\n    runs-on: ubuntu-24.04\n",
    "  lint:\n    runs-on: ubuntu-24.04\n    permissions:\n      id-token: write\n",
    /job lint grants permissions/,
  ],
  [
    "release.yml",
    "  packages:\n    needs: verify\n",
    "  packages:\n    needs: verify\n    permissions:\n      id-token: write\n",
    /job packages grants permissions/,
  ],
  [
    "release.yml",
    "      contents: write\n      id-token: write\n",
    "      contents: write\n",
    /job publish must grant exactly/,
  ],
  [
    "release.yml",
    "      id-token: write\n",
    "      id-token: write\n      packages: write\n",
    /job publish must grant exactly/,
  ],
  [
    "release.yml",
    "          GH_TOKEN: ${{ github.token }}\n",
    "          GH_TOKEN: ${{ github.token }}\n          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}\n",
    /long-lived registry token/,
  ],
  [
    "release.yml",
    "${{ steps.crates-io-auth.outputs.token }}",
    "${{ secrets.CARGO_REGISTRY_TOKEN }}",
    /long-lived registry token/,
  ],
  [
    "release.yml",
    "${{ steps.crates-io-auth.outputs.token }}",
    "${{ secrets.CRATES_TOKEN }}",
    /must publish crates with the rust-lang\/crates-io-auth-action token/,
  ],
  [
    "release.yml",
    "        id: crates-io-auth\n",
    "",
    /must publish crates with the rust-lang\/crates-io-auth-action token/,
  ],
  [
    "release.yml",
    "rust-lang/crates-io-auth-action@3268eb413133e2960fa4ae0e963ca76380c54cd9",
    "rust-lang/crates-io-auth-action@v1",
    /crates-io-auth-action@v1 is not pinned/,
  ],
  [
    "release.yml",
    "      - name: Check the release tag\n",
    "      - uses: actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38 # v6.5.0\n        with:\n          registry-url: https://registry.npmjs.org\n      - name: Check the release tag\n",
    /job publish configures a registry token via registry-url/,
  ],
  [
    "release.yml",
    "release-upload latest\n        env:\n",
    "release-upload latest\n        env:\n          CARGO_REGISTRY_TOKEN: ${{ steps.crates-io-auth.outputs.token }}\n",
    /job publish passes the crates.io token to another step/,
  ],
  [
    "release.yml",
    "      - name: Fetch the development shell, then drop the token from nix.conf\n",
    "      - uses: rust-lang/crates-io-auth-action@3268eb413133e2960fa4ae0e963ca76380c54cd9 # v1.0.6\n        id: crates-io-auth-early\n      - name: Fetch the development shell, then drop the token from nix.conf\n",
    /job publish keeps its token in nix.conf/,
  ],
];
for (const [file, from, to, expected] of mutations) {
  assert.ok(
    workflowFiles[file].includes(from),
    `mutation source missing from ${file}: ${from}`,
  );
  const violations = workflowViolations({
    ...workflowFiles,
    [file]: workflowFiles[file].replace(from, to),
  });
  assert.ok(
    violations.some((violation) => expected.test(violation)),
    `${file} mutation ${JSON.stringify(to)} was not reported: ${JSON.stringify(violations)}`,
  );
}

const source = process.env.OQ_WORKFLOW_GUARD_SOURCE;
if (!source)
  throw new Error(
    "OQ_WORKFLOW_GUARD_SOURCE is required; enter the pinned Nix development shell",
  );
const action = join(source, "assert-workflow-triggers/index.cjs");
if (!existsSync(action))
  throw new Error(`Missing canonical workflow guard: ${action}`);
const lock = JSON.parse(readFileSync("flake.lock", "utf8"));
const revision =
  lock.nodes[lock.nodes.root.inputs["workflow-guard-source"]].locked.rev;
for (const path of [
  ".github/workflows/ci.yml",
  ".github/workflows/release.yml",
])
  assert.ok(
    readFileSync(path, "utf8").includes(
      `metacraft-labs/metacraft-github-actions/assert-workflow-triggers@${revision}`,
    ),
    `${path} must use the declared immutable guard revision`,
  );
function run(root, mainline) {
  const result = spawnSync(process.execPath, [action], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_WORKSPACE: root,
      INPUT_MAINLINE: mainline,
      INPUT_WORKFLOWS: "",
    },
  });
  console.log(
    JSON.stringify({
      action,
      workspace: root,
      mainline,
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
    }),
  );
  if (result.error) throw result.error;
  return result;
}
const actual = run(process.cwd(), "");
assert.equal(
  actual.status,
  0,
  "the canonical guard must detect origin/dev and accept current workflow filters",
);
assert.match(actual.stdout, /2 workflow\(s\) name the mainline `dev`/);
mkdirSync(".result", { recursive: true });
const temporary = mkdtempSync(resolve(".result/workflow-guard-"));
try {
  const workflows = join(temporary, ".github/workflows");
  mkdirSync(workflows, { recursive: true });
  for (const name of ["ci.yml", "release.yml"])
    writeFileSync(
      join(workflows, name),
      readFileSync(`.github/workflows/${name}`),
    );
  assert.equal(run(temporary, "dev").status, 0);
  const path = join(workflows, "ci.yml");
  const text = readFileSync(path, "utf8");
  assert.ok(text.includes("branches: [dev, stable]"));
  writeFileSync(
    path,
    text.replaceAll("branches: [dev, stable]", "branches: [agents]"),
  );
  const rejected = run(temporary, "dev");
  assert.equal(rejected.status, 1);
  assert.match(rejected.stdout, /does not name the mainline `dev`/);
  const empty = join(temporary, "missing");
  mkdirSync(empty);
  const missing = run(empty, "dev");
  assert.equal(missing.status, 2);
  assert.match(
    missing.stderr,
    /could not enumerate workflow files|no workflow files found/,
  );
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
