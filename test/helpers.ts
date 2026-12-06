// A failed tool call is a result with isError (MCP security audit 2026-11-25), not a rejection.
// toolError turns that result back into a rejection carrying its text, so a test can keep
// `await expect(toolError(client.callTool(...))).rejects.toThrow(/reason/)`. A promise that
// rejects on its own (a direct scryfallRequest, an unknown tool) passes through unchanged.
export async function toolError<T>(p: Promise<T>): Promise<T> {
  const r = (await p) as { isError?: boolean; content?: { text?: string }[] };
  if (r && r.isError) throw new Error((r.content ?? []).map((c) => c.text ?? "").join("\n"));
  return r as T;
}

// The SDK transport paths this server may import. Shared by the source guard in
// no-http-stack.test.ts and the fixtures that prove the guard can go red.
const TRANSPORT_IMPORT = /@modelcontextprotocol\/sdk\/server\/(\w+)\.js/g;
const ALLOWED_TRANSPORTS = new Set(["stdio", "index"]);

/** Every HTTP-stack import in one source file, as `file: what` lines. */
export function httpStackOffenders(file: string, src: string): string[] {
  const offenders: string[] = [];
  for (const m of src.matchAll(TRANSPORT_IMPORT)) {
    if (!ALLOWED_TRANSPORTS.has(m[1])) offenders.push(`${file}: ${m[0]}`);
  }
  // The HTTP transports are also reachable by these names, through every form that
  // loads a module: `from "x"`, a side-effect `import "x"`, a dynamic `import("x")`
  // and `require("x")`. Matching only `from` let the other three through.
  for (const bad of ["streamableHttp", "sse", "express", "hono"]) {
    if (new RegExp(`(?:\\bfrom|\\bimport\\s*\\(?|\\brequire\\s*\\()\\s*["'][^"']*${bad}`, "i").test(src)) {
      offenders.push(`${file}: imports ${bad}`);
    }
  }
  return offenders;
}
