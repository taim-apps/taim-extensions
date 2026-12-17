import assert from "node:assert/strict";
import test from "node:test";
import { validateHistory, validateRegistry } from "./validate-registry.mjs";

// 夹具自包含，不依赖目录里当前是否已有发布记录。
function catalog() {
  return {
    plugins: [{
      id: "com.taim.example",
      name: "Example",
      description: "Example plugin",
      version: "1.0.0",
      minTaimVersion: "0.0.1",
      engines: { taim: ">=0.0.1" },
      packages: [{
        target: "any",
        downloadUrl: "https://example.com/plugin/1.0.0/plugin.zip",
        checksum: "a".repeat(64),
        size: 1234,
      }],
      releases: [{
        version: "1.0.0",
        engines: { taim: ">=0.0.1" },
        packages: [{
          target: "any",
          downloadUrl: "https://example.com/plugin/1.0.0/plugin.zip",
          checksum: "a".repeat(64),
          size: 1234,
        }],
      }],
    }],
  };
}

function withUpdate() {
  const published = catalog();
  published.plugins[0].releases.push({
    version: "2.0.0",
    engines: { taim: ">=0.0.1, <2.0.0" },
    packages: [{
      target: "any",
      downloadUrl: "https://example.com/plugin/2.0.0/plugin.zip",
      checksum: "b".repeat(64),
      size: 2345,
    }],
  });
  return published;
}

test("display metadata only entries are accepted before the first release", () => {
  validateRegistry({ plugins: [{ id: "com.taim.unpublished", name: "Unpublished" }] });
});

test("history adoption and later releases preserve the published record", () => {
  const published = catalog();
  const updated = withUpdate();
  updated.plugins[0].description = "Revised marketplace description";
  updated.plugins[0].releases.reverse();
  validateHistory(published, updated);
  assert.equal(updated.plugins[0].version, published.plugins[0].version);
  assert.equal(updated.plugins[0].releases[0].version, "2.0.0");
});

test("published versions, requirements, packages and legacy fields cannot be replaced", () => {
  const previous = withUpdate();
  for (const [name, mutate] of [
    ["release removal", p => p.releases.pop()],
    ["host range", p => { p.releases[1].engines.taim = ">=0.0.2"; }],
    ["download URL", p => { p.releases[1].packages[0].downloadUrl = "https://example.com/replaced.zip"; }],
    ["checksum", p => { p.releases[1].packages[0].checksum = "c".repeat(64); }],
    ["size", p => { p.releases[1].packages[0].size += 1; }],
    ["top-level minimum", p => { p.minTaimVersion = "0.0.2"; }],
  ]) {
    const next = structuredClone(previous);
    mutate(next.plugins[0]);
    assert.throws(() => validateHistory(previous, next), /published release|snapshot/, name);
  }
  assert.throws(() => validateHistory(previous, { plugins: [] }), /history was removed/);
});

test("release metadata rejects ambiguous versions, invalid ranges and unusable packages", () => {
  for (const [name, mutate, error] of [
    ["duplicate precedence", p => p.releases.push({ ...p.releases[1], version: "2.0.0+build" }), /duplicate release/],
    ["invalid semver", p => { p.releases[1].version = "01.0.0"; }, /semantic version/],
    ["missing host range", p => { delete p.releases[1].engines; }, /engines.taim/],
    ["npm-only range", p => { p.releases[1].engines.taim = ">=0.0.1 || <1.0.0"; }, /explicit host comparators/],
    ["missing package", p => { p.releases[1].packages = []; }, /at least one package/],
    ["checksum", p => { p.releases[1].packages[0].checksum = "bad"; }, /SHA-256/],
  ]) {
    const next = withUpdate();
    mutate(next.plugins[0]);
    assert.throws(() => validateRegistry(next), error, name);
  }
});
