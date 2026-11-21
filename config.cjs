'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');

// Exact build exercised with the native solver and the original desktop controls.
// These are compatibility identifiers, not publisher signatures.
const build = Object.freeze({
  version: '1.15.0',
  archiveSha256: 'c91f99549076cbfd7bf00275d5e1e46eaf03fa020e57582fe26f93ad04598df3',
  addonSha256: '37ccdc6fef9689eee0e304fcb15f19d6d18d5217ee7221bb01205b7fe7ab6e8a',
});
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
function hashFile(file) { return sha256(fs.readFileSync(file)); }

function configPath(option) {
  const selected = option ?? process.env.ROCKETSOLVER_MCP_CONFIG;
  if (selected && !path.isAbsolute(selected)) throw Error('The configuration file path must be absolute.');
  return selected ?? path.join(__dirname, 'rocketsolver.local.json');
}

// The target may not exist yet. Resolve its deepest existing ancestor before
// creating anything, including through directory junctions and drive aliases.
function assertResultPath(value) {
  function requireLocalDataDrive(candidate) {
    if (!/^[a-z]:[\\/]/i.test(candidate) || /^c:/i.test(candidate) || candidate.slice(2).includes(':')) {
      throw Error('Choose an absolute result path on a local data drive outside C: (for example E:\\RocketSolver).');
    }
  }
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw Error('Result path must be absolute.');
  if (process.platform === 'win32') requireLocalDataDrive(value);
  const target = path.resolve(value);
  let ancestor = target;
  while (!fs.lstatSync(ancestor, {throwIfNoEntry:false})) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) throw Error('Result drive does not exist: ' + target);
    ancestor = parent;
  }
  const physical = fs.realpathSync.native(ancestor);
  if (process.platform === 'win32') {
    requireLocalDataDrive(physical);
    const cDrive = fs.statSync('C:\\', {bigint:true, throwIfNoEntry:false});
    if (cDrive && fs.statSync(physical, {bigint:true}).dev === cDrive.dev) {
      throw Error('Result path resolves to the C: volume. Choose a separate data drive.');
    }
  }
  return path.join(physical, path.relative(ancestor, target));
}

function resolvePaths(settings) {
  if (settings.schemaVersion !== 1 || !/^[a-f0-9]{64}$/.test(settings.nodeSha256 ?? '')) {
    throw Error('Invalid local configuration. Run node setup.cjs to prepare this computer.');
  }
  const absolute = field => {
    const value = settings[field];
    if (typeof value !== 'string' || !path.isAbsolute(value)) throw Error(field + ' must be an absolute path.');
    return path.resolve(value);
  };
  const appDir = absolute('appDir'), userDataDir = absolute('userDataDir');
  const workspaceDir = assertResultPath(settings.workspaceDir);
  const runtimeDir = assertResultPath(path.join(workspaceDir, 'McpRuntime', build.archiveSha256.slice(0,12) + '-' + settings.nodeSha256.slice(0,16)));
  return {appDir, workspaceDir, userDataDir, runtimeDir, nodeSha256:settings.nodeSha256,
    runsDir:assertResultPath(path.join(workspaceDir,'BridgeRuns')), dataDir:path.join(appDir,'data'),
    exe:path.join(appDir,'RocketSolver.exe'), archive:path.join(appDir,'resources','app.asar'),
    runtime:path.join(runtimeDir,'node.exe'), addon:path.join(runtimeDir,'index.node')};
}

function getConfig(option) {
  const file = configPath(option);
  if (!fs.existsSync(file)) throw Error('Local setup required. Run node setup.cjs. Config file: ' + file);
  return resolvePaths(JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,'')));
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    if (args.length === 0) console.log(JSON.stringify(getConfig()));
    else if (args.length === 2 && args[0] === '--check-output') console.log(JSON.stringify(assertResultPath(args[1])));
    else throw Error('Usage: node config.cjs [--check-output ABSOLUTE_PATH]');
  }
  catch (e) { console.error(e.message); process.exitCode=1; }
}
module.exports = {build, configPath, resolvePaths, getConfig, sha256, hashFile, assertResultPath};
