'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {performance} = require('node:perf_hooks');
const {setTimeout: sleep} = require('node:timers/promises');
const {isDeepStrictEqual} = require('node:util');

async function exists(file) {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function saveVerified(solver, output, stopped, expected) {
  const staging = await fs.mkdtemp(path.join(path.dirname(output), '.rocket-save-'));
  const pending = path.join(staging, 'checkpoint.rsl');
  try {
    // River / Everything, no tree-only parameters and no queued job.
    await solver.saveSolution(pending, '3', 'null', 'null');
    if (!(await fs.stat(pending)).size) throw new Error('Native save produced an empty file.');
    await solver.unload();
    await solver.loadSolution(pending);
    const reloaded = solver.solverStatus();
    if (reloaded?.isRunning !== false || reloaded.lastStreet !== stopped.lastStreet ||
        reloaded.iterations !== stopped.iterations || solver.nodeCount() !== expected.count ||
        !isDeepStrictEqual(solver.treeParams(), expected.tree) ||
        !isDeepStrictEqual(JSON.parse(solver.solverParams()), expected.params)) {
      throw new Error('Reloaded RSL differs in iterations, streets, node count, tree or solver settings.');
    }
    await fs.link(pending, output); // Atomic no-replace publication on local NTFS.
    await fs.unlink(pending);
    await fs.rmdir(staging);
    return reloaded;
  } catch (error) {
    throw new Error(`Save/verification failed. Inspect ${staging}. ${error.message}`, {cause: error});
  }
}

function stoppedStatus(solver, minimumIterations) {
  const status = solver.solverStatus();
  if (status?.isRunning !== false || !Number.isSafeInteger(status.iterations) ||
      status.iterations < minimumIterations) throw new Error('Invalid stopped solver state.');
  return status;
}

// The caller supplies a private solver instance. Loading an RSL changes its state.
async function solve(solver, options) {
  const {input, output, seconds, threads, stopFile, onStatus, target = 0, checkpointSeconds = 600,
    minFreeBytes = Math.min(8 * 2**30, Math.max(2 * 2**30, Math.ceil(os.totalmem() * .05)))} = options;
  for (const file of [input, output]) {
    if (!path.isAbsolute(file) || path.extname(file).toLowerCase() !== '.rsl') {
      throw new Error('Input and output must be absolute .rsl paths.');
    }
  }
  if (stopFile && !path.isAbsolute(stopFile)) throw new Error('stopFile must be absolute.');
  if (onStatus !== undefined && typeof onStatus !== 'function') throw new Error('Invalid onStatus callback.');
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('seconds must be positive.');
  if (!Number.isFinite(checkpointSeconds) || checkpointSeconds <= 0) throw new Error('Invalid checkpoint interval.');
  if (!Number.isFinite(target) || target < 0) throw new Error('Invalid native target.');
  if (!Number.isSafeInteger(minFreeBytes) || minFreeBytes < 0) throw new Error('Invalid memory reserve.');
  if (!Number.isInteger(threads) || threads < 1 || threads > solver.maxThreadCount()) {
    throw new Error('Thread count outside the native solver range.');
  }
  if (!(await fs.stat(input)).isFile()) throw new Error('Input is not a file.');
  if (await exists(output)) throw new Error('Output already exists.');
  const parent = path.dirname(output);
  if (!(await fs.stat(parent)).isDirectory()) throw new Error('Output parent is not a directory.');

  if (os.freemem() < minFreeBytes) throw new Error('Insufficient available physical memory to load input.');
  await solver.loadSolution(input);
  const before = solver.solverStatus();
  if (before?.lastStreet !== 3 || before.isRunning !== false ||
      !Number.isSafeInteger(before.iterations) || before.iterations < 0) {
    throw new Error('Expected a stopped, initialized RSL saved through River.');
  }
  const expected = {tree: solver.treeParams(), params: JSON.parse(solver.solverParams()), count: solver.nodeCount()};
  const accuracy = expected.tree.players?.length === 2 && expected.tree.initialStreet !== 0;
  if (target > (accuracy ? .05 : 20)) throw new Error(accuracy
    ? 'Accuracy target must be a native fraction from 0 to 0.05.' : 'Entropy target must be between 0 and 20.');
  const stopRequested = () => stopFile ? exists(stopFile) : false;
  const end = performance.now() + seconds * 1000;
  let after = before, checkpointDirectory = null, latestCheckpoint = null, sequence = 0;
  let oldPriority;
  try {
    if (seconds >= 600 && os.getPriority() < os.constants.priority.PRIORITY_BELOW_NORMAL) {
      const previous = os.getPriority();
      os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
      oldPriority = previous;
    }
    let reason;
    for (;;) {
      if (await stopRequested()) { reason = 'stop-request'; break; }
      if (os.freemem() < minFreeBytes) { reason = 'memory-reserve'; break; }
      if (performance.now() >= end) { reason = 'time-limit'; break; }
      const checkpointAt = performance.now() + checkpointSeconds * 1000;
      try {
        solver.run(threads, target);
        for (;;) {
          const status = solver.solverStatus();
          if (!status || typeof status.isRunning !== 'boolean') throw new Error('Lost solver status.');
          if (onStatus) await onStatus(status);
          if (await stopRequested()) { reason = 'stop-request'; break; }
          if (os.freemem() < minFreeBytes) { reason = 'memory-reserve'; break; }
          if (!status.isRunning) { reason = 'native-stopped'; break; }
          const now = performance.now();
          if (now >= end) { reason = 'time-limit'; break; }
          if (now >= checkpointAt) break;
          await sleep(Math.min(1000, end - now, checkpointAt - now));
        }
      } finally {
        await solver.stop();
      }
      after = stoppedStatus(solver, after.iterations);
      if (reason) break;
      if (!checkpointDirectory) checkpointDirectory = await fs.mkdtemp(output + '.checkpoints-');
      const file = path.join(checkpointDirectory, 'checkpoint-' + (++sequence) + '.rsl');
      await saveVerified(solver, file, after, expected);
      latestCheckpoint = file;
    }
    if (after.iterations === before.iterations && reason !== 'stop-request' && reason !== 'memory-reserve' &&
        !(reason === 'native-stopped' && target > 0)) throw new Error('No iteration progress.');
    const reloaded = await saveVerified(solver, output, after, expected);
    return {before, after, reloaded, output, reason, threads, seconds, target, checkpointDirectory, latestCheckpoint};
  } catch (error) {
    if (latestCheckpoint) throw new Error(`${error.message} Latest verified checkpoint: ${latestCheckpoint}`, {cause: error});
    throw error;
  } finally {
    if (oldPriority !== undefined) os.setPriority(oldPriority);
  }
}

module.exports = {solve};
