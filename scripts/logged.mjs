/**
 * Preserve full subprocess output uniquely while keeping successful runs quiet.
 * A failure also prints the end of its log, and of each subprocess log an error
 * line names, so a CI console explains itself. Steps that hold secrets pass
 * --no-console-tail: their output then stays in the log file only. As a second
 * line of defence, no tail is printed while any release or CI secret variable
 * is set, whatever the flags say.
 */
import { spawn } from "node:child_process";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
// Every variable a workflow step fills from a secret or the job token, plus
// the tokens publishing tools read. scripts/test-logged.mjs fails when a
// workflow passes a secret through a variable missing here. CI test jobs set
// none of them, so their failures still print tails.
const secretVariables = [
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "CARGO_REGISTRY_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_API_TOKEN",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GPG_KEY_ID",
  "GPG_PASSPHRASE",
  "GPG_SIGNING_KEY",
  "NODE_AUTH_TOKEN",
  "NPM_TOKEN",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
];
const argv = process.argv.slice(2);
const tailRequested = argv[0] !== "--no-console-tail";
if (!tailRequested) argv.shift();
const secretsPresent = secretVariables.filter((key) => process.env[key]);
const [name, command, ...args] = argv;
if (!name || !command)
  throw new Error(
    "usage: logged.mjs [--no-console-tail] <name> <command> [args...]",
  );
const tailLines = 60;
const logs = resolve(".result/logs");
mkdirSync(logs, { recursive: true });
const path = join(
  ".result/logs",
  `${name}-${new Date().toISOString().replaceAll(":", "-")}-${process.pid}.log`,
);
const log = createWriteStream(path);
// Windows ships npm as npm.cmd, which spawn cannot start without a shell;
// run npm's JS entry point, installed next to node, directly instead.
const windowsNpm = process.platform === "win32" && command === "npm";
const child = spawn(
  windowsNpm ? process.execPath : command,
  windowsNpm
    ? [
        join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"),
        ...args,
      ]
    : args,
  { stdio: ["inherit", "pipe", "pipe"] },
);
child.stdout.pipe(log, { end: false });
child.stderr.pipe(log, { end: false });
child.on("error", (error) => log.write(`${error.stack}\n`));

function tail(file) {
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines.slice(-tailLines);
}

/**
 * Logs that error lines name, limited to files whose real path is under
 * .result/logs, so neither a relative path nor a symbolic link reaches out.
 */
function namedLogs(lines) {
  const root = realpathSync(logs);
  const own = realpathSync(path);
  const found = new Set();
  for (const line of lines.filter((line) => /error/i.test(line)))
    for (const [match] of line.matchAll(/[^\s"'`()]+\.log\b/g)) {
      if (!existsSync(match)) continue;
      const file = realpathSync(match);
      const inside = relative(root, file);
      if (
        inside &&
        !isAbsolute(inside) &&
        inside.split(sep)[0] !== ".." &&
        file !== own &&
        statSync(file).isFile()
      )
        found.add(file);
    }
  return [...found];
}

function printFailure() {
  const lines = tail(path);
  console.error(`----- last ${lines.length} lines of ${path} -----`);
  console.error(lines.join("\n"));
  for (const file of namedLogs(lines)) {
    const named = tail(file);
    console.error(`----- last ${named.length} lines of ${file} -----`);
    console.error(named.join("\n"));
  }
  console.error(`----- end of ${name} failure output -----`);
}

child.on("close", (code) =>
  log.end(() => {
    if (code === 0) console.log(`${name}: passed (${path})`);
    else {
      console.error(
        `${name}: failed; full output: ${path} (${statSync(path).size} bytes)`,
      );
      if (secretsPresent.length)
        console.error(
          `${name}: no console tail while ${secretsPresent.join(", ")} is set`,
        );
      else if (tailRequested) printFailure();
    }
    process.exitCode =
      Number.isInteger(code) && code >= 0 && code < 256 ? code : 1;
  }),
);
