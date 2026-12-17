// Ejecutar con node --test scripts/test-gemini-credito.cjs después del build.
const test = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");
const { geminiJson, motivoFalloGemini } = require("../dist/services/gemini.service.js");

test("una cuota temporal no bloquea, el saldo agotado pausa y la siguiente consulta puede recuperarse", async (t) => {
  const previous = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "prueba";
  t.after(() => {
    if (previous === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previous;
  });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let calls = 0;
  t.mock.method(axios, "post", async (url, body, config) => {
    assert.ok(!url.includes("prueba"));
    assert.equal(config.headers["x-goog-api-key"], "prueba");
    calls++;
    if (calls <= 2) throw { response: { status: 429, data: { error: {
      message: calls === 1 ? "Rate limit" : "Your prepayment credits are depleted."
    } } } };
    return { data: { candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] } };
  });
  const ask = () => geminiJson({ system: "", text: "" });
  assert.equal(await ask(), null);
  assert.doesNotMatch(motivoFalloGemini(), /prepago/);
  assert.equal(await ask(), null);
  assert.match(motivoFalloGemini(), /prepago/);
  assert.equal(await ask(), null);
  assert.equal(calls, 2);
  now += 61_000;
  assert.deepEqual(await ask(), { ok: true });
});
