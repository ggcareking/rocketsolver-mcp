'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {randomUUID} = require('node:crypto');

const {getConfig}=require('./config.cjs');
const formats = new Map([['solutions', '.rsl'], ['ranges', '.txt'], ['rules', '.rsr']]);

function relativeName(name, suffix) {
  if (typeof name !== 'string' || !name.toLowerCase().endsWith(suffix)) throw Error('Unexpected asset extension.');
  const parts = name.split(/[\\/]/);
  if (parts.some(part => !part || /[<>:"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part) ||
    /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) throw Error('Invalid relative asset name.');
  return path.join(...parts);
}

async function checkedPath(root, relative) {
  const actual = await fs.realpath(path.join(root, relative));
  const fromRoot = path.relative(root, actual);
  if (fromRoot === '..' || fromRoot.startsWith('..' + path.sep) || path.isAbsolute(fromRoot)) {
    throw Error('Asset path leaves its assigned directory.');
  }
  return actual;
}

async function listAssets(root, suffix) {
  const files = [];
  async function walk(relative) {
    const dir = await checkedPath(root, relative);
    for (const entry of await fs.readdir(dir, {withFileTypes: true})) {
      const name = path.join(relative, entry.name);
      if (entry.isDirectory()) await walk(name);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(suffix)) {
        const file = await checkedPath(root, name);
        const st = await fs.stat(file);
        files.push({name, path:file, bytes:st.size});
      }
    }
  }
  await walk('.');
  return files.sort((a,b) => a.name.localeCompare(b.name));
}

// Use staged copies so readers only see complete files. NTFS hard links publish
// without replacing an existing file, including a concurrent import of the same name.
async function publish(source, dest, kind, importing) {
  const sourceStat = await fs.stat(source);
  if (!sourceStat.isFile()) throw Error('Source must be a regular file.');
  const tmp = path.join(path.dirname(dest), '.library-' + randomUUID() + '.tmp');
  await fs.copyFile(source, tmp, fs.constants.COPYFILE_EXCL);
  try {
    const copied = await fs.stat(tmp), current = await fs.stat(source);
    if (sourceStat.size !== copied.size || current.size !== sourceStat.size ||
        current.mtimeMs !== sourceStat.mtimeMs) throw Error('Source changed during copy.');
    if (importing) {
      if (kind === 'ranges' && copied.size >= 1024 * 1024) throw Error('Range exceeds the RocketSolver text limit.');
      const text = new TextDecoder('utf-8', {fatal:true}).decode(await fs.readFile(tmp));
      if (text.includes('\0')) throw Error('Expected a UTF-8 text asset.');
      if (kind === 'rules') {
        const rules = JSON.parse(text);
        if (!Array.isArray(rules) || !rules.every(r => r && Array.isArray(r.betActions) &&
          Array.isArray(r.streets) && Array.isArray(r.positions))) throw Error('Invalid bet sizing rule list.');
      }
    }
    await fs.link(tmp, dest);
    return {path:dest, bytes:copied.size};
  } finally { await fs.unlink(tmp); }
}

// The optional third argument lets integration tests use an isolated user-data fixture.
async function library(q, runDir, libraryRoot = path.join(getConfig().userDataDir,'data')) {
  const root = await fs.realpath(libraryRoot);
  if (q.op === 'config') {
    const user = path.dirname(root);
    const file = await checkedPath(user, 'config.json');
    const count = JSON.parse(await fs.readFile(file, 'utf8')).threadCount;
    return {threadCount:Number.isSafeInteger(count) && count > 0 ? count : null};
  }
  const suffix = formats.get(q.kind);
  if (!suffix && !(q.op === 'list' && q.kind === undefined)) throw Error('Unknown asset kind.');
  if (q.op === 'list') {
    const result = {};
    for (const [kind, ext] of formats) {
      if (!q.kind || q.kind === kind) result[kind] = await listAssets(await checkedPath(root,kind), ext);
    }
    return result;
  }
  const dir = await checkedPath(root,q.kind);
  if (q.op === 'import') {
    if (q.kind === 'solutions') throw Error('Use ranges or rules for library imports.');
    if (!path.isAbsolute(q.source) || path.extname(q.source).toLowerCase() !== suffix) throw Error('Unexpected import source.');
    const name = relativeName(q.name ?? path.basename(q.source), suffix);
    const parent = await checkedPath(dir, path.dirname(name));
    return publish(q.source, path.join(parent,path.basename(name)), q.kind, true);
  }
  if (q.op === 'export') {
    const name = relativeName(q.name, suffix);
    const file = await checkedPath(dir, name);
    const out = await fs.realpath(runDir);
    return publish(file, path.join(out,path.basename(name)), q.kind, false);
  }
  throw Error('Unknown library operation.');
}

module.exports = {library};
