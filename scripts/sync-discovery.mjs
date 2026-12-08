/** Derive discovery surfaces from the compiled-help source and one walkthrough. */
import { readFileSync, writeFileSync } from "node:fs";
const check = process.argv.includes("--check");
const help = readFileSync("crates/oq/src/help.txt", "utf8").replaceAll(
  "\r\n",
  "\n",
);
const example = readFileSync(
  "docs/fragments/validation-example.md",
  "utf8",
).replaceAll("\r\n", "\n");
const contract = readFileSync("docs/contract.md", "utf8").replaceAll(
  "\r\n",
  "\n",
);
const usage = help.split("Usage:\n")[1]?.split("\n\n")[0];
if (!usage) throw new Error("Cannot find the canonical Usage block");
const links = `## Documentation
- [README](README.md): install/start.
- [Guide](docs/index.md): index.
- [Contract](docs/contract.md): model, schema and API.
- [Validation](docs/fragments/validation-example.md): executable examples.
- [Build](docs/contributors/README.md): Git/rebuild/release setup.
- [Agents](AGENTS.md): work commands.
- [Full](llms-full.txt): complete reference.
`;
const short = `# oq
> Query, edit and validate Org documents via one Rust engine.

Install: \`cargo install --git https://github.com/agent-harbor/oq --branch dev --locked org-query-cli\`
Nix: \`nix run github:agent-harbor/oq/dev -- --help\`
Git JS needs Rust+scripts; release npm archives are prebuilt.

\`\`\`text
${usage}
\`\`\`

query emits JSON values, one per line; empty, false and null still exit 0.
set defaults to Org on stdout without changing input; -i/--in-place writes silently.
validate needs explicit --schema and emits JSON diagnostics. No oq runtime env vars
or config/schema autodiscovery. Exit 0=success/warnings, 1=document errors, 2=other errors.

## Runnable validation
${example}
${links}`;
// A conservative byte budget keeps this well below the 2,500-token limit.
if (Buffer.byteLength(short, "utf8") >= 2500)
  throw new Error(
    `llms.txt budget exceeded: ${Buffer.byteLength(short)} bytes`,
  );
const optionLines = help.split("Options:\n")[1]?.split("\n\n")[0].split("\n");
if (!optionLines) throw new Error("Cannot find canonical options");
const options = optionLines
  .map((line) => {
    const match = /^  (.*?) {2,}(.*)$/.exec(line);
    if (!match) throw new Error(`Invalid option row: ${line}`);
    return `| \`${match[1]}\` | ${match[2]} |`;
  })
  .join("\n");
const full = `# oq complete technical reference
> Query, edit and validate Org documents via one Rust engine.

## Compiled CLI contract
\`\`\`text
${help}\`\`\`

| Flag | Meaning |
| --- | --- |
${options}

## Runnable validation workflow
${example}
## Automation and security
Commands never prompt. Parse query output as a JSON stream, not one enclosing
array; a query returning an array emits that array as a single line. Use the
exit status as documented above: false/null are data, not failures.

Validation reports contain mode and diagnostics. Each diagnostic contains a
schema-defined rule_id/message, severity, and a 1-based line or null. A schema
with only version=1 is valid but has no checks; use real rules and min_matches
when selection is required. Schema syntax/evaluation failures exit 2, distinct
from document rejection at exit 1.

The CLI reads its named UTF-8 input/schema files. There is no oq environment
configuration, schema search, network service, shell execution, or module file
loader. The OS still supplies normal process startup/PATH. Build/publish tooling
has separate configuration described in the contributor guide. In-place edits
write only the named regular file after validation, via a same-directory atomic
replacement, retaining permissions and rejecting symlinks/read-only files.
Treat jq predicates as caller-supplied code: CPU/memory use is not sandboxed.

## Libraries and architecture
org-query (Rust crate oq_core) provides parse(source), query(source, expression), set(source, expression),
validate(source, schema_toml), and Schema::from_toml(schema_toml). Fallible Rust
operations return Result, never terminate the host process, and do not perform
CLI filesystem I/O. The CLI adapts these APIs to files and exit codes.

The org-query npm package exports async createOq(bytes_or_module). Await it to
get parse, query, set and validate methods. It executes the same Rust core through
WebAssembly, with no global CLI dependency or duplicate JavaScript parser. The
typed wrapper owns and frees buffers and turns structured errors into exceptions.
Git dependencies fetch prepared JS/declarations and Rust sources. Their enabled
postinstall builds WASM after fetching; Yarn verifies the locked archive checksum,
while npm Git selects the pinned commit. Provide Cargo,
Rust and wasm32-unknown-unknown. npm rebuild org-query or yarn rebuild
org-query rebuilds installed sources. Release npm archives contain WASM
and have no Rust install hook. Root npm ci/install prepares source inputs only;
contributors explicitly run npm run build or just build-bindings for local WASM.
See [source package layouts](docs/contributors/source-packages.md).
The detailed model/schema/ABI contract follows, derived from its canonical page.

${contract}
${links}`;
const start = "<!-- oq:discovery:start -->",
  end = "<!-- oq:discovery:end -->";
const region = `${start}
<!-- Generated by scripts/sync-discovery.mjs; edit help.txt or the example fragment. -->

## CLI reference

\`\`\`text
${help}\`\`\`

## Validate a note

${example}
${end}`;
let readme = readFileSync("README.md", "utf8").replaceAll("\r\n", "\n");
if (readme.includes(start)) {
  const before = readme.split(start)[0],
    after = readme.split(end)[1];
  if (after === undefined)
    throw new Error("README discovery region is unclosed");
  readme = before + region + after;
} else {
  readme = readme.replace(
    "Install from source with a Rust toolchain:",
    `${region}\n\nInstall from source with a Rust toolchain:`,
  );
  readme = readme.replace(
    "[Documentation](docs/index.md) ·",
    "[Documentation](docs/index.md) · [Agent quick reference](llms.txt) · [Full agent reference](llms-full.txt) ·",
  );
}
let failed = false;
for (const [path, contents] of [
  ["README.md", readme],
  ["llms.txt", short],
  ["llms-full.txt", full],
]) {
  if (check) {
    let actual;
    try {
      actual = readFileSync(path, "utf8").replaceAll("\r\n", "\n");
    } catch {
      actual = null;
    }
    if (actual !== contents) {
      console.error(`${path} is stale; run just sync-discovery`);
      failed = true;
    }
  } else writeFileSync(path, contents);
}
if (failed) process.exitCode = 1;
