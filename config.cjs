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

function resolvePaths(settings) {
  if (settings.schemaVersion !== 1 || !/^[a-f0-9]{64}$/.test(settings.nodeSha256 ?? '')) {
    throw Error('Invalid local configuration. Run node setup.cjs to prepare this computer.');
  }
  const absolute = field => {
    const value = settings[field];
    if (typeof value !== 'string' || !path.isAbsolute(value)) throw Error(field + ' must be an absolute path.');
    return path.resolve(value);
  };
  const appDir = absolute('appDir'), workspaceDir = absolute('workspaceDir'), userDataDir = absolute('userDataDir');
  const runtimeDir = path.join(workspaceDir, 'McpRuntime', build.archiveSha256.slice(0,12) + '-' + settings.nodeSha256.slice(0,16));
  return {appDir, workspaceDir, userDataDir, runtimeDir, nodeSha256:settings.nodeSha256,
    runsDir:path.join(workspaceDir,'BridgeRuns'), dataDir:path.join(appDir,'data'),
    exe:path.join(appDir,'RocketSolver.exe'), archive:path.join(appDir,'resources','app.asar'),
    runtime:path.join(runtimeDir,'node.exe'), addon:path.join(runtimeDir,'index.node')};
}

function getConfig(option) {
  const file = configPath(option);
  if (!fs.existsSync(file)) throw Error('Local setup required. Run node setup.cjs. Config file: ' + file);
  return resolvePaths(JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,'')));
}

if (require.main === module) {
  try { console.log(JSON.stringify(getConfig())); }
  catch (e) { console.error(e.message); process.exitCode=1; }
}
module.exports = {build, configPath, resolvePaths, getConfig, sha256, hashFile};
