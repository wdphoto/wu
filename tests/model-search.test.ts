import assert from "node:assert/strict";
import test from "node:test";
import { fuzzySearch, modelSearchPenalty, modelSearchText } from "../dist/model-search.js";

test("model search text keeps the full name and label alongside provider and alias", () => {
  const text = modelSearchText({
    provider: "acme",
    id: "nova",
    alias: "nova",
    name: "Nova +",
    label: "preview",
  });
  assert.match(text, /acme/);
  assert.match(text, /acme\/nova/);
  assert.match(text, /Nova \+/);
  assert.match(text, /preview/);
});

test("fuzzy search ranks exact and near matches above scattered matches", () => {
  const models = [
    { provider: "openrouter", id: "openai/gpt-oss-120b", name: "OpenAI: gpt-oss-120b" },
    { provider: "openrouter", id: "anthropic/claude-sonnet-4.5" },
    { provider: "anthropic", id: "claude-sonnet-4-5" },
    { provider: "anthropic", id: "claude-opus-4-1" },
  ];
  const result = fuzzySearch(models, "opus", (m) =>
    modelSearchText({ provider: m.provider, id: m.id, name: m.name }),
  ).map((m) => m.id);
  assert.equal(result[0], "claude-opus-4-1");
});

test("multi-token, alias, label and slash queries honor rank penalty", () => {
  const ranked = { provider: "openai", id: "gpt-6-luna", rank: 1 };
  const preferred = { provider: "openai", id: "gpt-6-luna", rank: 0 };
  const aliased = { provider: "openai", id: "gpt-6.2-sol", alias: "sun", label: "preview" };
  const models = [ranked, preferred, aliased];
  const search = (query: string) =>
    fuzzySearch(
      models,
      query,
      (m) => modelSearchText(m),
      (m) => modelSearchPenalty({ rank: "rank" in m ? m.rank : undefined }),
    );
  assert.equal(search("oa luna")[0], preferred);
  assert.equal(search("oa luna")[1], ranked);
  assert.equal(search("openai luna")[0], preferred);
  assert.deepEqual(search("oa/luna").slice(0, 2), [preferred, ranked]);
  assert.equal(search("sun preview")[0], aliased);
  assert.equal(search("preview")[0], aliased);
  assert.equal(modelSearchPenalty({ rank: 2 }), 10);
  assert.equal(modelSearchPenalty({}), 0);
});

test("full display names keep punctuation and reordered words searchable", () => {
  const models = [
    { provider: "local", id: "nova", name: "Nova +" },
    { provider: "local", id: "alpha-beta", name: "Beta Alpha" },
  ];
  const search = (query: string) =>
    fuzzySearch(models, query, (m) =>
      modelSearchText({ provider: m.provider, id: m.id, name: m.name }),
    ).map((m) => m.id);
  assert.equal(search("nova +")[0], "nova");
  assert.equal(search("beta alpha")[0], "alpha-beta");
});
