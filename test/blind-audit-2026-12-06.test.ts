import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, clearScryfallCache } from "../server.js";
import { httpStackOffenders } from "./helpers.js";
import { probeDir, shellQuote } from "../scripts/bundle-lib.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function connect(): Promise<Client> {
  const server = createServer();
  const client = new Client({ name: "test", version: "1.0.0" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

function res(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function bodyOf(r: any) {
  return JSON.parse(r.content[1].text);
}

// Shapes as Scryfall serves them: a transform card keeps P/T on its faces only,
// and a reversible card keeps type_line, cmc and oracle_id on its faces only.
const DELVER = {
  object: "card",
  name: "Delver of Secrets // Insectile Aberration",
  layout: "transform",
  oracle_id: "edd531b9-f615-4399-8c8c-1c5e18c4acbf",
  type_line: "Creature — Human Wizard // Creature — Human Insect",
  cmc: 1,
  card_faces: [
    { name: "Delver of Secrets", mana_cost: "{U}", type_line: "Creature — Human Wizard", power: "1", toughness: "1" },
    { name: "Insectile Aberration", mana_cost: "", type_line: "Creature — Human Insect", power: "3", toughness: "2" },
  ],
};
const THUMB_ORACLE = "a97c8482-775c-4f11-9872-25b4f9bfcb1a";
const THUMB = {
  object: "card",
  name: "Krark's Thumb // Krark's Thumb",
  layout: "reversible_card",
  set: "sld",
  set_name: "Secret Lair Drop",
  reprint: true,
  card_faces: [
    { name: "Krark's Thumb", oracle_id: THUMB_ORACLE, mana_cost: "{2}", type_line: "Legendary Artifact", cmc: 2 },
    { name: "Krark's Thumb", oracle_id: THUMB_ORACLE, mana_cost: "{2}", type_line: "Legendary Artifact", cmc: 2 },
  ],
};

beforeEach(() => clearScryfallCache());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("compact summaries read per-face values", () => {
  it("carries face power/toughness, and a reversible card's face type_line and cmc", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => res({ object: "list", total_cards: 2, has_more: false, data: [DELVER, THUMB] })));
    const client = await connect();
    const out = bodyOf(await client.callTool({ name: "card_search", arguments: { q: "x" } }));
    const [delver, thumb] = out.data;
    expect(delver.power).toBe("1 // 3");
    expect(delver.toughness).toBe("1 // 2");
    expect(delver.type_line).toBe(DELVER.type_line);
    expect(thumb.type_line).toBe("Legendary Artifact // Legendary Artifact");
    expect(thumb.cmc).toBe(2);
    expect(thumb.power).toBeNull();
  });
});

describe("card_search page", () => {
  it("refuses a page past the safe-integer range before any request", async () => {
    const fetchMock = vi.fn(async () => res({ object: "list", data: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const client = await connect();
    const r: any = await client.callTool({ name: "card_search", arguments: { q: "x", page: 1e21 } });
    expect(r.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("printings for a reversible card", () => {
  it("looks the printings up by the faces' oracle id when the card has none at top level", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: any) => {
        urls.push(String(url));
        return urls.length === 1
          ? res(THUMB)
          : res({ object: "list", total_cards: 1, has_more: false, data: [{ set: "sld", set_name: "Secret Lair Drop", released_at: "2022-04-22" }] });
      }),
    );
    const client = await connect();
    const out = bodyOf(await client.callTool({ name: "card_named", arguments: { name: "Krark's Thumb", set: "sld" } }));
    expect(urls[1]).toContain(encodeURIComponent(`oracleid:${THUMB_ORACLE}`));
    expect(out.printings_count).toBe(1);
  });
});

describe("retry classification", () => {
  it("retries a 5xx whose body is not JSON, such as a gateway's HTML page", async () => {
    let n = 0;
    const fetchMock = vi.fn(async () =>
      ++n === 1
        ? new Response("<html>502 Bad Gateway</html>", { status: 502, headers: { "content-type": "text/html" } })
        : res({ object: "list", data: [] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const client = await connect();
    const r: any = await client.callTool({ name: "bulk_default", arguments: {} });
    expect(r.isError).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("still does not retry a non-JSON body on a 2xx", async () => {
    const fetchMock = vi.fn(async () => new Response("<html>ok?</html>", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = await connect();
    const r: any = await client.callTool({ name: "bulk_default", arguments: {} });
    expect(r.isError).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("per-endpoint rate limits", () => {
  // Scryfall's documented hard limits: /cards/search, /cards/named, /cards/random
  // and /cards/collection at 2 per second (500 ms); everything else 10 per second.
  let clockBase = 0;
  function startClock(): void {
    vi.useFakeTimers();
    clockBase = Math.max(Date.now(), clockBase) + 10 * 60_000;
    vi.setSystemTime(clockBase);
  }
  function stamping(responses: (n: number) => Response) {
    const at: number[] = [];
    let n = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      at.push(Date.now());
      return responses(++n);
    }));
    return at;
  }

  it("spaces a named lookup and its printings search 500 ms apart", async () => {
    const client = await connect();
    startClock();
    const at = stamping((n) => (n === 1 ? res(DELVER) : res({ object: "list", total_cards: 0, data: [] })));
    const call = client.callTool({ name: "card_named", arguments: { name: "Delver of Secrets" } });
    await vi.advanceTimersByTimeAsync(5_000);
    await call;
    expect(at).toHaveLength(2);
    expect(at[1] - at[0]).toBe(500);
  });

  it("spaces chunked collection POSTs 500 ms apart", async () => {
    const client = await connect();
    startClock();
    const at = stamping(() => res({ object: "list", data: [], not_found: [] }));
    const ids = Array.from({ length: 100 }, (_, i) => `Card ${i}`);
    const call = client.callTool({ name: "card_collection", arguments: { identifiers: ids } });
    await vi.advanceTimersByTimeAsync(5_000);
    await call;
    expect(at).toHaveLength(2);
    expect(at[1] - at[0]).toBe(500);
  });

  it("holds a retry on a 2/s endpoint to 500 ms even when the backoff is shorter", async () => {
    const client = await connect();
    startClock();
    const at = stamping((n) => (n === 1 ? res({ object: "error", details: "slow" }, 429) : res({ object: "card", name: "Opt" })));
    const call = client.callTool({ name: "card_random", arguments: {} });
    await vi.advanceTimersByTimeAsync(5_000);
    await call;
    expect(at[1] - at[0]).toBe(500);
  });

  it("keeps other endpoints at 100 ms", async () => {
    const client = await connect();
    startClock();
    const at = stamping(() => res({ object: "list", data: [] }));
    const a = client.callTool({ name: "card_rulings", arguments: { id: "a" } });
    const b = client.callTool({ name: "card_rulings", arguments: { id: "b" } });
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all([a, b]);
    expect(at[1] - at[0]).toBe(100);
  });
});

describe("pacing clock", () => {
  it("a backward wall-clock step does not stall the queue past one delay", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => res({ object: "list", data: [] })));
    const client = await connect();
    await client.callTool({ name: "card_rulings", arguments: { id: "first" } });
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() - 60_000);
    const t0 = performance.now();
    await client.callTool({ name: "card_rulings", arguments: { id: "second" } });
    expect(performance.now() - t0).toBeLessThan(1_500);
  }, 5_000);
});

describe("cache", () => {
  it("serves a queued identical GET from the entry the request ahead of it stored", async () => {
    const fetchMock = vi.fn(async () => res({ object: "list", data: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const client = await connect();
    await Promise.all([
      client.callTool({ name: "bulk_default", arguments: {} }),
      client.callTool({ name: "bulk_default", arguments: {} }),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("protocol errors", () => {
  it("an unknown tool is an invalid-params error (-32602), not an internal one", async () => {
    const client = await connect();
    const err: any = await client.callTool({ name: "no_such_tool", arguments: {} }).then(
      () => null,
      (e) => e,
    );
    expect(err?.code).toBe(-32602);
    expect(String(err?.message)).toContain("Unknown tool");
  });
});

describe("bulk_default description", () => {
  it("describes the List envelope and the non-card datasets", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const desc = tools.find((t) => t.name === "bulk_default")!.description!;
    expect(desc).not.toMatch(/Returns an array/);
    expect(desc).not.toMatch(/one card object per line/);
    expect(desc).toMatch(/rulings/);
  });
});

describe("bundle script helpers", () => {
  it("quotes a POSIX path holding shell metacharacters", () => {
    const p = "/tmp/cards;pwd;/build/bundle";
    expect(shellQuote(p, "linux")).toBe(`'${p}'`);
    expect(shellQuote("a&b|c", "linux")).toBe("'a&b|c'");
    expect(shellQuote("tsc", "linux")).toBe("tsc");
    expect(shellQuote("@anthropic-ai/mcpb@2.1.2", "linux")).toBe("@anthropic-ai/mcpb@2.1.2");
    expect(shellQuote("C:\\My Projects\\x", "win32")).toBe('"C:\\My Projects\\x"');
    if (process.platform !== "win32") {
      const r = spawnSync(`printf %s ${shellQuote(p)}`, { shell: true, encoding: "utf8" });
      expect(r.stdout).toBe(p);
    }
  });

  it("unpacks the probe outside the checkout, so it cannot borrow the checkout's node_modules", () => {
    const dir = probeDir();
    try {
      expect(dir.startsWith(ROOT + sep)).toBe(false);
      const paths = createRequire(join(dir, "dist", "index.js")).resolve.paths("@modelcontextprotocol/sdk") ?? [];
      expect(paths).not.toContain(join(ROOT, "node_modules"));
    } finally {
      spawnSync(process.execPath, ["-e", `require("fs").rmSync(${JSON.stringify(dir)},{recursive:true,force:true})`]);
    }
  });
});

describe("HTTP-stack source guard", () => {
  it("catches side-effect imports, dynamic imports and require calls", () => {
    expect(httpStackOffenders("f.ts", `import "hono";`)).not.toEqual([]);
    expect(httpStackOffenders("f.ts", `await import("hono");`)).not.toEqual([]);
    expect(httpStackOffenders("f.ts", `const e = require("express");`)).not.toEqual([]);
    expect(httpStackOffenders("f.ts", `import { x } from "@modelcontextprotocol/sdk/server/sse.js";`)).not.toEqual([]);
    expect(httpStackOffenders("f.ts", `import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";`)).toEqual([]);
  });
});

describe("test environment", () => {
  it("runs with the SCRYFALL_* configuration unset, so defaults are what the suite measures", () => {
    expect(Object.keys(process.env).filter((k) => k.startsWith("SCRYFALL_"))).toEqual([]);
  });
});

describe("printings list includes variations", () => {
  it("asks the prints search for variations too", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: any) => {
        urls.push(String(url));
        return urls.length === 1 ? res(DELVER) : res({ object: "list", total_cards: 0, data: [] });
      }),
    );
    const client = await connect();
    await client.callTool({ name: "card_named", arguments: { name: "Delver of Secrets" } });
    expect(urls[1]).toContain("unique=prints");
    expect(urls[1]).toContain("include_variations=true");
  });
});

describe("cancellation", () => {
  it("a cancelled card_collection issues no further chunk POSTs", async () => {
    let posts = 0;
    const ac = new AbortController();
    vi.stubGlobal("fetch", vi.fn(async () => {
      // cancel while the first chunk's POST is in flight
      if (++posts === 1) setTimeout(() => ac.abort(), 20);
      await new Promise((r) => setTimeout(r, 50));
      return res({ data: [], not_found: [] });
    }));
    const client = await connect();
    const ids = Array.from({ length: 151 }, (_, i) => `Card ${i}`);
    const call = client
      .callTool({ name: "card_collection", arguments: { identifiers: ids } }, undefined, { signal: ac.signal })
      .catch((e) => e);
    await call;
    const atCancel = posts;
    await new Promise((r) => setTimeout(r, 1_500));
    expect(atCancel).toBe(1);
    expect(posts).toBe(1);
  });

  it("aborts the in-flight request and does not retry it", async () => {
    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn((_url: any, init: any) => {
      signals.push(init.signal);
      return new Promise<Response>((resolve, reject) => {
        const t = setTimeout(() => resolve(res({ object: "list", data: [] })), 300);
        init.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(init.signal.reason);
        });
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = await connect();
    const ac = new AbortController();
    const call = client
      .callTool({ name: "card_rulings", arguments: { id: "x" } }, undefined, { signal: ac.signal })
      .catch((e) => e);
    setTimeout(() => ac.abort(), 20);
    await call;
    await new Promise((r) => setTimeout(r, 1_500));
    expect(signals[0]?.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
