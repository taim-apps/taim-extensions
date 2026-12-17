import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import semver from "semver";
import { loadCatalogSources, withdrawnPluginIds } from './catalog-source.mjs';

// Release ordering and manifest ranges use semantic versions.
const repositoryRoot = path.resolve(import.meta.dirname, "..");
const supportedTargets = new Set([
  "any",
  "aarch64-apple-darwin",
  "x86_64-apple-darwin",
  "aarch64-unknown-linux-gnu",
  "x86_64-unknown-linux-gnu",
  "loongarch64-unknown-linux-gnu",
  "riscv64gc-unknown-linux-gnu",
  "aarch64-pc-windows-msvc",
  "x86_64-pc-windows-msvc",
]);

// Keep discovery metadata independent of packaged paths and asset digests.
export function languageDefinition(contribution) {
  if (contribution === undefined) return undefined;
  if (!contribution || typeof contribution !== 'object' || Array.isArray(contribution)) {
    throw new Error('Invalid language definition');
  }
  const {id, displayName, grammarName, extensions, fileNames} = contribution;
  const identifier = value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(value);
  const text = (value, maximum) => typeof value === 'string' && value.trim()
    && Buffer.byteLength(value) <= maximum && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
  if (!identifier(id) || (grammarName !== undefined && !identifier(grammarName))
    || (displayName !== undefined && !text(displayName, 128))) throw new Error('Invalid language identifier or display name');
  for (const [values, valid] of [
    [extensions, value => text(value,64) && /^[A-Za-z0-9_+.-]+$/.test(value) && !value.startsWith('.') && !value.endsWith('.')],
    [fileNames, value => text(value,256) && !['.','..'].includes(value) && !/[\\/]/.test(value)],
  ]) {
    if (values !== undefined && (!Array.isArray(values) || values.length > 64 || values.some(value => !valid(value)))) {
      throw new Error('Invalid language file associations');
    }
  }
  return {id, ...(displayName === undefined ? {} : {displayName}),
    ...(grammarName === undefined ? {} : {grammarName}),
    ...(extensions?.length ? {extensions} : {}), ...(fileNames?.length ? {fileNames} : {})};
}

export function validateRegistry(registry) {
  if (!Array.isArray(registry.plugins)) {
    throw new Error("Catalog release records must contain a plugins array");
  }

  const pluginIds = new Set();
  for (const plugin of registry.plugins) {
    requireText(plugin.id, "plugin.id");
    requireText(plugin.name, `${plugin.id}.name`);
    // 未重新发布的条目只有展示信息，版本与包在首次发布时补齐。
    if (plugin.version !== undefined) {
      requireVersion(plugin.version, `${plugin.id}.version`);
    }
    if (plugin.minTaimVersion !== undefined) {
      requireVersion(plugin.minTaimVersion, `${plugin.id}.minTaimVersion`);
    }
    optionalText(plugin.description, `${plugin.id}.description`, 1000);
    optionalText(plugin.author, `${plugin.id}.author`, 128);
    optionalText(plugin.license, `${plugin.id}.license`, 256);
    languageDefinition(plugin.language);
    if (plugin.licenseUrl !== undefined) {
      requireHttpsUrl(plugin.licenseUrl, `${plugin.id}.licenseUrl`);
    }
    optionalTextArray(plugin.tags, `${plugin.id}.tags`, 48);
    optionalTextArray(plugin.capabilitiesSummary, `${plugin.id}.capabilitiesSummary`, 128);
    if (plugin.homepage !== undefined) {
      requireHttpsUrl(plugin.homepage, `${plugin.id}.homepage`);
    }
    if (plugin.updatedAt !== undefined && Number.isNaN(Date.parse(plugin.updatedAt))) {
      throw new Error(`${plugin.id}.updatedAt must be an ISO date-time`);
    }
    for (const field of ['listedAt', 'latestReleaseAt']) {
      if (plugin[field] !== undefined && (typeof plugin[field] !== 'string' || Number.isNaN(Date.parse(plugin[field])))) {
        throw new Error(`${plugin.id}.${field} must be an ISO date-time`);
      }
    }
    if (!/^[a-z0-9][a-z0-9.-]*$/.test(plugin.id)) {
      throw new Error(`${plugin.id}: invalid plugin id`);
    }
    if (pluginIds.has(plugin.id)) {
      throw new Error(`${plugin.id}: duplicate plugin id`);
    }
    pluginIds.add(plugin.id);

    if (plugin.engines !== undefined) requireEngines(plugin.engines, plugin.id);
    // 未重新发布的条目还没有包，首次发布时由 record 写入。
    if (plugin.packages?.length) validatePackages(plugin.id, plugin.packages);
    if (plugin.releases !== undefined) {
      if (!Array.isArray(plugin.releases)) {
        throw new Error(`${plugin.id}: releases must be an array`);
      }
      const versions = new Set();
      for (const release of plugin.releases) {
        requireVersion(release.version, `${plugin.id}.releases.version`);
        const version = release.version.split("+")[0];
        if (versions.has(version)) throw new Error(`${plugin.id}: duplicate release version`);
        versions.add(version);
        requireEngines(release.engines, `${plugin.id}@${release.version}`);
        validatePackages(plugin.id, release.packages);
        for (const correction of release.compatibilityCorrections ?? []) {
          requireEngines(correction.engines, plugin.id);
          requireText(correction.reason, "compatibility correction reason");
          if (!correction.recordedAt || Number.isNaN(Date.parse(correction.recordedAt))) {
            throw new Error("compatibility correction needs a valid recordedAt");
          }
        }
      }
      if (plugin.releases.some(release => release.version === plugin.version
        && isDeepStrictEqual(sortedPackages(release.packages), sortedPackages(plugin.packages ?? [])))) {
        continue;
      }
      // 没有已发布基线的条目在首次发布前允许只有展示信息。
      if (!plugin.version) continue;
      throw new Error(`${plugin.id}: history must retain the legacy package record`);
    }
  }
}

function validatePackages(id, packages) {
  const plugin = { id, packages };
  if (!Array.isArray(plugin.packages) || plugin.packages.length === 0) {
    throw new Error(`${plugin.id}: at least one package is required`);
  }
  const targets = new Set();
  for (const pluginPackage of plugin.packages) {
    requireText(pluginPackage.target, `${plugin.id}.packages.target`);
    if (!supportedTargets.has(pluginPackage.target)) {
      throw new Error(`${plugin.id}: unsupported package target ${pluginPackage.target}`);
    }
    requireHttpsUrl(pluginPackage.downloadUrl, `${plugin.id}.${pluginPackage.target}.downloadUrl`);
    if (!/^(?:sha256:)?[0-9a-fA-F]{64}$/.test(pluginPackage.checksum ?? "")) {
      throw new Error(`${plugin.id}.${pluginPackage.target}: invalid SHA-256`);
    }
    if (!Number.isSafeInteger(pluginPackage.size) || pluginPackage.size <= 0 || pluginPackage.size > 50 * 1024 * 1024) {
      throw new Error(`${plugin.id}.${pluginPackage.target}: invalid package size`);
    }
    if (targets.has(pluginPackage.target)) {
      throw new Error(`${plugin.id}: duplicate package target ${pluginPackage.target}`);
    }
    targets.add(pluginPackage.target);
  }
}

function requireText(value, field) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${field} must be a non-empty string`);
  }
}

function requireVersion(value, field) {
  requireText(value, field);
  const parsed = semver.parse(value);
  if (!parsed || parsed.raw !== value || !/^\d+\.\d+\.\d/.test(value)) {
    throw new Error(`${field} must be a semantic version`);
  }
}

function optionalText(value, field, maximumLength) {
  if (value === undefined) {
    return;
  }
  requireText(value, field);
  if (value.length > maximumLength) {
    throw new Error(`${field} must not exceed ${maximumLength} characters`);
  }
}

function optionalTextArray(value, field, maximumItemLength) {
  if (value === undefined) {
    return;
  }
  if (!Array.isArray(value) || new Set(value).size !== value.length) {
    throw new Error(`${field} must be an array of unique strings`);
  }
  for (const item of value) {
    optionalText(item, `${field} item`, maximumItemLength);
  }
}

function requireHttpsUrl(value, field) {
  requireText(value, field);
  const url = new URL(value);
  if (url.protocol !== "https:") {
    throw new Error(`${field} must use HTTPS`);
  }
}

export function requireEngines(engines, field) {
  requireText(engines?.taim, `${field}.engines.taim`);
  // Use explicit comparators shared with Rust semver, avoiding npm-only range syntax.
  const comparators = engines.taim.split(",").map(value => value.trim());
  if (!comparators.every(value =>
    /^(?:>=|<=|>|<|=|~|\^)\s*\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value)
    && semver.validRange(value))) {
    throw new Error(`${field}: use explicit host comparators such as >=0.0.1, <1.0.0`);
  }
}

function sortedPackages(packages) {
  return [...packages].sort((a, b) => a.target.localeCompare(b.target));
}

function legacySnapshot(plugin) {
  return {
    version: plugin.version,
    minTaimVersion: plugin.minTaimVersion,
    engines: plugin.engines,
    packages: sortedPackages(plugin.packages),
  };
}

export function validateHistory(previous, current) {
  validateRegistry(previous);
  validateRegistry(current);
  for (const before of previous.plugins) {
    const after = current.plugins.find(plugin => plugin.id === before.id);
    if (!after) throw new Error(`${before.id}: published plugin history was removed`);
    if (!isDeepStrictEqual(legacySnapshot(before), legacySnapshot(after))) {
      throw new Error(`${before.id}: preserve the legacy snapshot; append a release instead`);
    }
    for (const release of before.releases ?? []) {
      const retained = after.releases?.find(item => item.version === release.version);
      const { compatibilityCorrections: corrections = [], ...original } = release;
      const { compatibilityCorrections: retainedCorrections = [], ...retainedOriginal } = retained ?? {};
      if (!retained || !isDeepStrictEqual(
        { ...original, packages: sortedPackages(release.packages) },
        { ...retainedOriginal, packages: sortedPackages(retained.packages) },
      ) || !isDeepStrictEqual(corrections, retainedCorrections.slice(0, corrections.length))) {
        throw new Error(`${before.id}@${release.version}: published release changed or removed`);
      }
    }
  }
}

function publishedCatalogAt(base, withdrawn) {
  const options = { cwd: repositoryRoot, encoding: "utf8", maxBuffer: 16*1024*1024 };
  const index = JSON.parse(execFileSync('git', ['show', `${base}:registry/index.json`], options));
  if (!Array.isArray(index.plugins)) throw new Error('Invalid published catalog');
  const plugins = index.plugins.filter(summary => !withdrawn.has(summary.id)).map(summary => {
    const hash = summary.history?.checksum?.slice('sha256:'.length);
    if (!/^[a-z0-9][a-z0-9.-]*$/.test(summary.id) || !/^[0-9a-f]{64}$/.test(hash ?? '')) throw new Error('Invalid published history reference');
    // Old history artifacts remain served for cached roots, so their verified
    // bytes also provide the immutable baseline without rebuilding old sources.
    const bytes = fs.readFileSync(path.join(repositoryRoot, 'registry/history', summary.id, `${hash}.json`));
    if (bytes.length !== summary.history.size || createHash('sha256').update(bytes).digest('hex') !== hash) throw new Error('Published history artifact changed');
    const plugin = JSON.parse(bytes);
    if (plugin.id !== summary.id) throw new Error('Published history identity differs');
    return plugin;
  });
  return {plugins};
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const registry = loadCatalogSources();
  validateRegistry(registry);
  const base = process.env.REGISTRY_BASE_REF;
  if (base && !/^0+$/.test(base)) {
    const withdrawn = withdrawnPluginIds();
    if (!/^[0-9a-f]{40}$/.test(base)) throw new Error("REGISTRY_BASE_REF must be a full commit SHA");
    const removedHistories = execFileSync('git', ['diff', '--name-only', '--diff-filter=D', base, '--', 'registry/history'], {cwd:repositoryRoot,encoding:'utf8'}).trim();
    if (removedHistories.split('\n').some(file => file && !withdrawn.has(file.split('/')[2]))) {
      throw new Error('Published history artifacts cannot be deleted');
    }
    validateHistory(publishedCatalogAt(base, withdrawn), registry);
  }
  process.stdout.write(`Validated ${registry.plugins.length} Taim plugin entries.\n`);
}
