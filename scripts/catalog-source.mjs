import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import semver from 'semver';
import { validateRegistry, validateHistory } from './validate-registry.mjs';

export const repository = path.resolve(import.meta.dirname, '..');
export const sourceDirectory = path.join(repository, 'registry/plugins');
const json = value => JSON.stringify(value, null, 2) + '\n';
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function withdrawnPluginIds() {
  const file = path.join(repository, 'registry/withdrawn-plugins.json');
  if (!fs.existsSync(file)) return new Set();
  const entries = read(file);
  if (!Array.isArray(entries)) throw new Error('Invalid plugin withdrawals');
  const ids = new Set();
  for (const entry of entries) {
    if (!/^[a-z0-9][a-z0-9.-]*$/.test(entry.id ?? '') || ids.has(entry.id)
      || typeof entry.reason !== 'string' || !entry.reason.trim()
      || typeof entry.withdrawnAt !== 'string' || Number.isNaN(Date.parse(entry.withdrawnAt))) {
      throw new Error('Invalid plugin withdrawal');
    }
    ids.add(entry.id);
  }
  return ids;
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, json(value), { flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

function writeImmutable(file, value) {
  if (fs.existsSync(file)) {
    if (!isDeepStrictEqual(read(file), value)) throw new Error(`Immutable catalog record changed: ${file}`);
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, json(value), { flag: 'wx' });
}

function metadataFor(entry, order) {
  const { releases, packages, ...metadata } = entry;
  return { ...metadata, order };
}

function writeRelease(root, release, publishedAt) {
  const { compatibilityCorrections = [], ...original } = release;
  const file = path.join(root, 'releases', `${release.version}.json`);
  if (fs.existsSync(file)) {
    if (!isDeepStrictEqual(read(file).release, original)) throw new Error('Published release changed');
  } else {
    writeImmutable(file, { release: original, ...(publishedAt ? { publishedAt } : {}) });
  }
  compatibilityCorrections.forEach((correction, index) => {
    writeImmutable(path.join(root, 'corrections', release.version, `${String(index + 1).padStart(6, '0')}.json`), correction);
  });
}

export function migrateCatalog(catalog, directory = sourceDirectory) {
  validateRegistry(catalog);
  if (fs.existsSync(directory) && fs.readdirSync(directory).length) throw new Error('Catalog sources already exist');
  for (const [order, entry] of catalog.plugins.entries()) {
    const root = path.join(directory, entry.id);
    writeJson(path.join(root, 'metadata.json'), metadataFor(entry,order));
    const releases = entry.releases ?? [{ version: entry.version, engines: entry.engines, packages: entry.packages }];
    for (const release of releases) writeRelease(root, release);
  }
  validateHistory(catalog, loadCatalogSources(directory));
}

export function loadCatalogSources(directory = sourceDirectory) {
  const withdrawn = withdrawnPluginIds();
  const categories = new Set(read(path.join(repository,'registry/categories.json')));
  const plugins = fs.readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory()).sort((a,b) => a.name.localeCompare(b.name)).map(entry => {
    const root = path.join(directory, entry.name);
    const metadata = read(path.join(root, 'metadata.json'));
    if (withdrawn.has(metadata.id)) throw new Error('Withdrawn plugin remains in catalog sources');
    if (metadata.id !== entry.name || !/^[a-z0-9][a-z0-9.-]*$/.test(metadata.id)) throw new Error('Catalog directory and identity differ');
    if (metadata.tags?.length > 2 || metadata.tags?.some(tag=>!categories.has(tag))) throw new Error('Use at most two registered marketplace categories');
    const { order, ...display } = metadata;
    const publicationDates = new Map();
    if (!Number.isSafeInteger(order) || order < 0) throw new Error('Invalid catalog order');
    const releaseDirectory = path.join(root, 'releases');
    const releases = !fs.existsSync(releaseDirectory) ? [] : fs.readdirSync(releaseDirectory).filter(file => file.endsWith('.json')).map(file => {
      const record = read(path.join(root, 'releases', file));
      if (file !== `${record.release.version}.json`) throw new Error('Release filename and version differ');
      const release = structuredClone(record.release);
      if (release.compatibilityCorrections !== undefined) throw new Error('Corrections belong in separate records');
      const corrections = path.join(root, 'corrections', release.version);
      if (fs.existsSync(corrections)) {
        const files = fs.readdirSync(corrections).sort();
        files.forEach((file, index) => { if (file !== `${String(index + 1).padStart(6, '0')}.json`) throw new Error('Correction sequence is incomplete'); });
        if (files.length) release.compatibilityCorrections = files.map(file => read(path.join(corrections,file)));
      }
      if (record.publishedAt) {
        if (Number.isNaN(Date.parse(record.publishedAt))) throw new Error('Invalid release publication time');
        if (!display.updatedAt || Date.parse(record.publishedAt) > Date.parse(display.updatedAt)) display.updatedAt = record.publishedAt;
        publicationDates.set(record.release.version, record.publishedAt);
      }
      return release;
    }).sort((a,b) => semver.compare(a.version,b.version));
    if (!display.latestReleaseAt && publicationDates.has(releases.at(-1)?.version)) {
      display.latestReleaseAt = publicationDates.get(releases.at(-1).version);
    }
    const baseline = releases.find(release => release.version === display.version)
      ?? releases.at(-1);
    // 只有展示信息的条目没有可绑定的发布记录；有发布记录时以最新一版作为顶层兼容记录，
    // 宿主按顶层 version 与 packages 解析历史文件，缺字段会直接判定为无效 JSON。
    if (!baseline) return { order, plugin: { ...display, packages: [], releases } };
    return { order, plugin: { ...display, version: baseline.version, packages: baseline.packages, releases } };
  }).sort((a,b)=>a.order-b.order || a.plugin.id.localeCompare(b.plugin.id)).map(record=>record.plugin);
  const catalog = { plugins };
  validateRegistry(catalog);
  return catalog;
}

// registry/plugins 是唯一的事实来源；--catalog 仅用于指向一份导出的目录副本。
export function readCatalog(file) {
  return file ? read(file) : loadCatalogSources();
}

export function importCatalogEntry(entry, directory = sourceDirectory) {
  if (withdrawnPluginIds().has(entry.id)) throw new Error('Cannot import a withdrawn plugin');
  const previous = loadCatalogSources(directory);
  const current = previous.plugins.find(plugin => plugin.id === entry.id);
  validateRegistry({ plugins: [entry] });
  const categories = new Set(read(path.join(repository,'registry/categories.json')));
  if (entry.tags?.length > 2 || entry.tags?.some(tag=>!categories.has(tag))) throw new Error('Unregistered marketplace category');
  const merged = structuredClone(current ?? entry);
  if (current) {
    // 尚未发布的条目只有展示信息，没有可比较的旧版本；此时任何新版本都是“更新”。
    const latest = [...current.releases].sort((a,b)=>semver.rcompare(a.version,b.version))[0];
    if (entry.releases?.some(release => !latest || semver.gt(release.version,latest.version))) {
      if (entry.language) merged.language = entry.language;
      else delete merged.language;
    }
    const probe = { plugins: [{...entry, releases: current.releases}] };
    // 尚未发布的条目没有不可变历史可保护；此时探针里的新包会与空快照冲突。
    if (current.releases.length) validateHistory({plugins:[current]}, probe);
    for (const incoming of entry.releases ?? []) {
      const stored = merged.releases.find(release => release.version === incoming.version);
      if (!stored) merged.releases.push(incoming);
      else {
        const {compatibilityCorrections:a=[], ...originalA} = stored;
        const {compatibilityCorrections:b=[], ...originalB} = incoming;
        if (!isDeepStrictEqual(originalA,originalB) || !isDeepStrictEqual(a.slice(0,Math.min(a.length,b.length)),b.slice(0,Math.min(a.length,b.length)))) throw new Error('Conflicting immutable release or correction');
        if (b.length > a.length) stored.compatibilityCorrections = b;
      }
    }
  }
  const next = {plugins:previous.plugins.filter(plugin=>plugin.id!==entry.id).concat(merged)};
  validateHistory(previous,next);
  const root = path.join(directory,entry.id);
  if (!current) writeImmutable(path.join(root,'metadata.json'),metadataFor({
    ...entry, listedAt: new Date().toISOString(),
    ...(entry.updatedAt ? {latestReleaseAt: entry.updatedAt} : {}),
  },previous.plugins.length));
  else {
    const file=path.join(root,'metadata.json');
    const metadata=read(file);
    const original = structuredClone(metadata);
    if (!isDeepStrictEqual(current.language,merged.language)) {
      if (merged.language) metadata.language=merged.language;
      else delete metadata.language;
    }
    const latest = releases => [...releases].sort((a,b)=>semver.rcompare(a.version,b.version))[0]?.version;
    const latestMerged = latest(merged.releases);
    const latestCurrent = latest(current.releases);
    if (entry.updatedAt && latestMerged && (!latestCurrent || semver.gt(latestMerged, latestCurrent))) metadata.latestReleaseAt=entry.updatedAt;
    if (!isDeepStrictEqual(original,metadata)) writeJson(file,metadata);
  }
  for (const release of merged.releases) writeRelease(root,release,entry.updatedAt);
  return loadCatalogSources(directory);
}

export const catalogBaseUrl = 'https://raw.githubusercontent.com/taim-apps/taim-extensions/develop/registry/';

export function catalogOutputs(catalog, baseUrl = catalogBaseUrl) {
  validateRegistry(catalog);
  const files = new Map();
  // 只有展示信息的条目没有可引用的历史，等首次发布后再进入索引。
  const plugins = catalog.plugins.filter(entry => entry.releases.length).map(entry => {
    const bytes = json(entry);
    if (Buffer.byteLength(bytes) > 8*1024*1024) throw new Error(`Plugin history exceeds the client 8 MiB limit: ${entry.id}`);
    const hash = digest(bytes);
    const file = `history/${entry.id}/${hash}.json`;
    files.set(file,bytes);
    const latest = [...entry.releases].sort((a,b)=>semver.rcompare(a.version,b.version))[0];
    const { packages, releases, minTaimVersion, downloadUrl, checksum, size, ...summary } = entry;
    return {
      ...summary, version: latest.version,
      engines: latest.compatibilityCorrections?.at(-1)?.engines ?? latest.engines,
      history: {downloadUrl: new URL(file,baseUrl).href, checksum:`sha256:${hash}`, size:Buffer.byteLength(bytes)},
    };
  });
  files.set('index.json',json({plugins}));
  return files;
}

export function generateCatalog({ directory = sourceDirectory, output = path.join(repository,'registry'), check = false } = {}) {
  const files = catalogOutputs(loadCatalogSources(directory));
  if (Buffer.byteLength(files.get('index.json')) > 2*1024*1024) throw new Error('Summary catalog exceeds the client 2 MiB limit');
  for (const [name,bytes] of files) {
    const file = path.join(output,name);
    if (check) {
      if (!fs.existsSync(file) || fs.readFileSync(file,'utf8') !== bytes) throw new Error(`Generated catalog is stale: ${name}`);
    } else {
      if (name !== 'index.json' && fs.existsSync(file) && fs.readFileSync(file,'utf8') !== bytes) throw new Error('Immutable history artifact changed');
      fs.mkdirSync(path.dirname(file),{recursive:true});
      fs.writeFileSync(file,bytes);
    }
  }
  return files;
}
