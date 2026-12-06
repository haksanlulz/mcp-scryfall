// server.ts reads its SCRYFALL_* knobs once, at import. A shell that sets one (a
// developer's SCRYFALL_CACHE_TTL_MS=0, say) would otherwise change what the
// default-behaviour tests measure, so every test file starts from the defaults.
// Tests that exercise a knob set it themselves (vi.stubEnv, then re-import).
for (const key of Object.keys(process.env)) {
  if (key.startsWith("SCRYFALL_")) delete process.env[key];
}
