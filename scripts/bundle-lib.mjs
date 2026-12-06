// Helpers for scripts/bundle.mjs, split out so the offline suite can test them
// without running a build.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// shell:true is needed on Windows to resolve npm and npx, which are .cmd shims and
// are not executable on their own -- and a shell re-splits the joined argv on
// whitespace. STAGE and the packed `out` path are built from ROOT, i.e. the clone
// location, and the probe directory from the temp dir, so a clone under "My Projects" or "Google Drive" turned
// `mcpb pack <STAGE> <out>` into four arguments and failed with a message pointing
// at mcpb rather than at the path. manifest.json declares darwin, win32 and linux.
//
// Deliberately not JSON.stringify: it escapes backslashes, and cmd.exe does no
// escape processing inside double quotes, so a Windows path would arrive with every
// separator doubled.
//
// Only a word made of characters no shell treats specially goes through bare. A
// blacklist of whitespace and quotes let `;`, `&`, `|`, `(`, `<` and globs through
// unquoted, so a clone directory named `a;b` ran `b` as a command on POSIX.
export function shellQuote(arg, platform = process.platform) {
  if (/^[A-Za-z0-9_@+=:,./-]+$/.test(arg)) return arg;
  // cmd.exe: double quotes group and nothing inside them is unescaped. A Windows
  // path cannot contain a double quote, so this covers everything run() is passed.
  if (platform === "win32") return `"${arg}"`;
  // sh: single quotes are literal; close, escape, reopen to carry an embedded one.
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

// A fresh directory OUTSIDE the checkout for the unpacked bundle. Unpacked under
// ROOT, the probe's module lookups climbed into ROOT/node_modules, so a bundle
// missing a runtime dependency still started and passed. The caller removes it.
export function probeDir() {
  return mkdtempSync(join(tmpdir(), "mcp-scryfall-probe-"));
}
