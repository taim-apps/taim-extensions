import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { parseArgs, isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import semver from "semver";
import { unzipSync, strFromU8 } from "fflate";
import { requireEngines, validateRegistry, validateHistory, languageDefinition } from "./validate-registry.mjs";
import {readCatalog, writeJson, importCatalogEntry, generateCatalog} from './catalog-source.mjs';
export {writeJson} from './catalog-source.mjs';

const readJson = filename => JSON.parse(fs.readFileSync(filename, "utf8"));

export async function readHostVersion(repository) {
  let version;
  if (repository) {
    const metadata = JSON.parse(execFileSync("cargo", [
      "metadata", "--no-deps", "--format-version", "1",
      "--manifest-path", path.resolve(repository, "Cargo.toml"),
    ], { cwd: path.resolve(repository), encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }));
    version = metadata.packages.find(pkg => pkg.name === "oxideterm-gpui-app")?.version;
  } else {
    const response = await fetch("https://api.github.com/repos/taim-apps/taim/releases/latest", {
      signal: AbortSignal.timeout(15000),
      headers: { Accept: "application/vnd.github+json" },
    });
    if (!response.ok) throw new Error("Cannot read the latest stable host release: HTTP " + response.status);
    const release = await response.json();
    if (release.draft || release.prerelease) throw new Error("Expected a stable host release");
    version = release.tag_name?.replace(/^v/, "");
  }
  if (!semver.valid(version)) throw new Error("Cannot determine a valid host version");
  return version;
}

export function effectiveEngines(release) {
  return release.compatibilityCorrections?.at(-1)?.engines ?? release.engines;
}

// 发布说明是面向用户的文件，固定输出中英双语：中文段只写可确认的信息
// （名称、版本、宿主要求），英文段附带 manifest 的英文描述，避免为每种语言
// 维护一份翻译。
export function releaseNotes(manifest, engines) {
  const requirement = engines ?? manifest.engines;
  const title = `${manifest.name} ${manifest.version}`;
  const chinese = [title];
  if (requirement?.taim) chinese.push("", `需要 Taim ${requirement.taim}。`);
  const english = [title];
  if (manifest.description?.trim()) english.push("", manifest.description.trim());
  if (requirement?.taim) english.push("", `Requires Taim ${requirement.taim}.`);
  return `## 中文\n\n${chinese.join("\n")}\n\n## English\n\n${english.join("\n")}\n`;
}

function hostRequirement(version) {
  // 宿主版本不再用来区分特性门槛：Taim 从 0.0.1 起提供全部插件能力，
  // 因此只声明所需的最低版本，具体能力由运行时校验决定。
  return ">=" + version;
}

export async function prepareManifest(manifest, catalog, options = {}) {
  validateRegistry(catalog);
  if (!semver.valid(manifest.version)) throw new Error("Invalid plugin version");
  if (options.hostRange && options.requiresCurrentApp) throw new Error("Choose --host-range or --requires-current-app");
  const published = catalog.plugins.find(plugin => plugin.id === manifest.id);
  const releases = published?.releases ?? (published ? [{
    version: published.version,
    engines: published.engines,
  }] : []);
  const sameVersion = releases.find(release => release.version === manifest.version);
  if (sameVersion) throw new Error("This version is already published; bump the plugin version before preparing it");
  const latest = [...releases].sort((a, b) => semver.rcompare(a.version, b.version))[0];
  if (latest && !semver.gt(manifest.version, latest.version)) throw new Error("The new plugin version must exceed its published versions");
  let engines;
  if (options.hostRange) {
    engines = { taim: options.hostRange };
  } else if (options.requiresCurrentApp) {
    engines = { taim: hostRequirement(await readHostVersion(options.hostRepository)) };
  } else if (latest) {
    engines = manifest.engines && !isDeepStrictEqual(manifest.engines, latest.engines)
      ? manifest.engines : effectiveEngines(latest);
    if (!engines) throw new Error("Published plugin has no host range; use --host-range to establish it");
  } else {
    engines = manifest.engines ?? { taim: hostRequirement(await readHostVersion(options.hostRepository)) };
  }
  requireEngines(engines, manifest.id);
  validateBackgroundPack(manifest);
  return { ...manifest, engines };
}

function validateBackgroundPack(manifest) {
  if (manifest.contributes?.backgrounds !== undefined) {
    const backgrounds = manifest.contributes.backgrounds;
    if (manifest.runtime !== undefined || manifest.main !== undefined
      || (manifest.permissions?.capabilities ?? []).length
      || Object.keys(manifest.contributes).some(key => key !== 'backgrounds')
      || !Array.isArray(backgrounds) || !backgrounds.length) {
      throw new Error('Background packs must contain only media declarations');
    }
    const names = new Set();
    for (const file of backgrounds) {
      if (typeof file !== 'string' || file.includes('\\') || file.includes(':')
        || path.posix.isAbsolute(file) || file.split('/').some(part => !part || part === '..' || part === '.')
        || !/\.(png|jpe?g|webp|gif|bmp|mp4|m4v)$/i.test(file)
        || names.has(path.posix.basename(file).toLowerCase())) {
        throw new Error('Invalid background pack media path');
      }
      names.add(path.posix.basename(file).toLowerCase());
    }
  }
}

export function recordRelease(catalog, manifest, releaseUrl, packageArguments) {
  validateRegistry(catalog);
  requireEngines(manifest.engines, manifest.id);
  validateBackgroundPack(manifest);
  const language = languageDefinition(manifest.contributes?.language);
  const base = new URL(releaseUrl);
  if (base.protocol !== "https:" || base.search || base.hash) throw new Error("Use an immutable HTTPS release asset directory");
  const packages = packageArguments.map(argument => {
    const separator = argument.indexOf("=");
    if (separator < 1) throw new Error("Package must use target=path");
    const target = argument.slice(0, separator);
    const filename = path.resolve(argument.slice(separator + 1));
    const size = fs.statSync(filename).size;
    if (size < 1 || size > 50 * 1024 * 1024) throw new Error("Invalid package size");
    const bytes = fs.readFileSync(filename);
    const archiveFiles = new Map();
    const manifests = unzipSync(bytes, { filter: file => {
      archiveFiles.set(file.name, file.originalSize);
      if (!/^(?:[^/]+\/)?plugin\.json$/.test(file.name)) return false;
      if (file.originalSize > 1024 * 1024) throw new Error("Package manifest is too large");
      return true;
    } });
    const entries = Object.values(manifests);
    if (entries.length !== 1) throw new Error("Package must contain exactly one root or single-directory plugin.json");
    const packaged = JSON.parse(strFromU8(entries[0]));
    if (packaged.id !== manifest.id || packaged.version !== manifest.version
      || !isDeepStrictEqual(packaged.engines, manifest.engines)
      || packaged.runtime?.kind !== manifest.runtime?.kind
      || !isDeepStrictEqual(languageDefinition(packaged.contributes?.language), language)
      || !isDeepStrictEqual(packaged.contributes?.backgrounds, manifest.contributes?.backgrounds)) {
      throw new Error("Packaged identity, version or host range does not match the prepared manifest");
    }
    if (manifest.contributes?.backgrounds) {
      validateBackgroundPack(packaged);
      const prefix = Object.keys(manifests)[0].slice(0, -'plugin.json'.length);
      for (const media of manifest.contributes.backgrounds) {
        if (!(archiveFiles.get(prefix + media) > 0)) throw new Error('Background pack media is missing from the archive');
      }
      if ([...archiveFiles.values()].reduce((sum, size) => sum + size, 0) > 100 * 1024 * 1024) {
        throw new Error('Background pack extracted size exceeds the host limit');
      }
    }
    return {
      target,
      downloadUrl: base.href.replace(/\/$/, "") + "/" + encodeURIComponent(path.basename(filename)),
      checksum: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
      size,
    };
  });
  const next = structuredClone(catalog);
  let plugin = next.plugins.find(plugin => plugin.id === manifest.id);
  if (!plugin) {
    plugin = {
      id: manifest.id, name: manifest.name, description: manifest.description,
      author: manifest.author, homepage: manifest.repository,
      license: manifest.license, licenseUrl: manifest.licenseUrl,
      version: manifest.version, engines: manifest.engines, packages,
      minTaimVersion:
        semver.minVersion(manifest.engines.taim.replaceAll(",", " "))?.version,
      releases: [],
    };
    next.plugins.push(plugin);
    if (manifest.tags !== undefined) {
      if (!Array.isArray(manifest.tags) || manifest.tags.some(tag => typeof tag !== "string" || !tag.trim())) {
        throw new Error("Plugin tags must be non-empty category names");
      }
      plugin.tags = [...new Set(manifest.tags.map(tag => tag.trim().toLowerCase()))];
    } else if (manifest.runtime?.kind === "language") {
      plugin.tags = ["language"];
    } else if (manifest.runtime?.kind === "acp") {
      plugin.tags = ["acp"];
    } else if (manifest.runtime?.kind === "remote-desktop") {
      plugin.tags = ["remote-connections"];
    } else if (manifest.runtime?.kind === "terminal-transport"
      || manifest.contributes?.helper?.feature === "terminal-transport") {
      plugin.tags = ["remote-connections"];
    } else if (manifest.contributes?.filePreviews?.length) {
      plugin.tags = ["preview"];
    }
  }
  if (!plugin.releases) {
    const engines = plugin.engines;
    requireEngines(engines, plugin.id);
    plugin.releases = [{ version: plugin.version, engines, packages: plugin.packages }];
  }
  const release = { version: manifest.version, engines: manifest.engines, packages };
  const existing = plugin.releases.find(item => semver.eq(item.version, manifest.version));
  if (existing) throw new Error("Release already exists; package records are immutable");
  if (plugin.releases.every(item => semver.lt(item.version, manifest.version))) {
    if (language) plugin.language = language;
    else delete plugin.language;
  }
  plugin.releases.push(release);
  plugin.updatedAt = new Date().toISOString();
  validateHistory(catalog, next);
  return next;
}

export function correctCompatibility(catalog, id, version, hostRange, reason) {
  const next = structuredClone(catalog);
  const release = next.plugins.find(plugin => plugin.id === id)?.releases?.find(release => release.version === version);
  if (!release) throw new Error("Published release not found");
  if (!reason?.trim()) throw new Error("A compatibility correction needs a reason");
  const engines = { taim: hostRange };
  requireEngines(engines, id);
  if (isDeepStrictEqual(effectiveEngines(release), engines)) throw new Error("Compatibility range is unchanged");
  (release.compatibilityCorrections ??= []).push({
    engines, reason: reason.trim(), recordedAt: new Date().toISOString(),
  });
  validateHistory(catalog, next);
  return next;
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      catalog: { type: "string" },
      "host-repo": { type: "string" },
      "host-range": { type: "string" },
      "requires-current-app": { type: "boolean", default: false },
      "release-url": { type: "string" },
      package: { type: "string", multiple: true, default: [] },
      version: { type: "string" },
      reason: { type: "string" },
      output: { type: "string" },
      "packages-dir": {type:"string"},
      "release-notes": { type: "string" },
    },
  });
  const [command, subject] = positionals;
  if (!subject || positionals.length !== 2) {
    throw new Error("Use prepare <plugin-dir> | entry/record <plugin-dir> --release-url URL --package target=zip | correct <plugin-id> --version VERSION --host-range RANGE --reason TEXT");
  }
  const catalog = readCatalog(values.catalog);
  const save = (next, id) => {
    if (values.catalog) {
      writeJson(values.catalog, next);
    } else {
      importCatalogEntry(next.plugins.find(plugin=>plugin.id===id));
      generateCatalog();
    }
  };
  if (command === "correct") {
    save(correctCompatibility(catalog, subject, values.version, values["host-range"], values.reason),subject);
  } else {
    const manifestPath = path.resolve(subject, "plugin.json");
    const sourceManifest = readJson(manifestPath);
    const manifest = command === 'entry' ? await prepareManifest(sourceManifest,catalog) : sourceManifest;
    if (command === "prepare") {
      writeJson(manifestPath, await prepareManifest(manifest, catalog, {
        hostRepository: values["host-repo"],
        hostRange: values["host-range"],
        requiresCurrentApp: values["requires-current-app"],
      }));
    } else if (command === "record" || command === "entry") {
      const packages=[...values.package];
      if(values['packages-dir']) {
        const prefix=path.basename(path.resolve(subject));
        for(const file of fs.readdirSync(values['packages-dir']).filter(file=>file.endsWith('.zip') && (file.startsWith(`${prefix}-${manifest.version}`) || file.startsWith(`${manifest.id}-${manifest.version}`)))) {
          const match=file.match(/((?:aarch64|x86_64)-(?:apple-darwin|unknown-linux-gnu|pc-windows-msvc)|(?:loongarch64|riscv64gc)-unknown-linux-gnu)\.zip$/);
          const target=match?.[1] ?? (file.endsWith('-any.zip') || manifest.runtime?.kind==='language' ? 'any' : undefined);
          if(!target) throw new Error('Cannot determine package target from filename');
          packages.push(`${target}=${path.join(values['packages-dir'],file)}`);
        }
      }
      const next=recordRelease(catalog, manifest, values["release-url"], packages);
      if (values["release-notes"]) {
        const release = next.plugins.find(plugin=>plugin.id===manifest.id)?.releases.find(release=>release.version===manifest.version);
        fs.writeFileSync(values["release-notes"], releaseNotes(manifest, effectiveEngines(release)));
      }
      if(command==='entry') {
        if(!values.output) throw new Error('entry requires --output');
        writeJson(values.output,next.plugins.find(plugin=>plugin.id===manifest.id));
      } else save(next,manifest.id);
    } else {
      throw new Error("Unknown release command: " + command);
    }
  }
  process.stdout.write(command + " completed\n");
}
