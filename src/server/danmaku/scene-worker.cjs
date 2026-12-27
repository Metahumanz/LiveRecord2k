'use strict';
const fs = require('node:fs/promises');
const { buildSceneGraph, clipSceneGraph } = require('./scene-graph.cjs');
const { writeGraph, readGraphLines } = require('./scene-graph-io.cjs');
const { writeSceneAssFile } = require('./scene-ass.cjs');

async function compileSceneTrackFiles(request) {
  const { events, options, selectedStyle, tracks, startTime, endTime, shiftTime } = request;
  const result = { tracks: [] };
  const presets = new Set([...tracks.map(track => track.preset), selectedStyle]);
  // Only the selected graph is persisted. Release each other layout before
  // compiling the next style so their full animation graphs do not stack up.
  for (const preset of presets) {
    let graph = buildSceneGraph(events, { ...options, stylePreset: preset });
    if (endTime > startTime) graph = clipSceneGraph(graph, startTime, endTime, { shiftTime });
    const track = tracks.find(item => item.preset === preset);
    if (track) {
      const summary = await writeSceneAssFile(track.temporaryPath, graph);
      result.tracks.push({ preset, assPath: track.assPath, ...summary });
    }
    if (preset === selectedStyle) {
      result.canvas = graph.canvas;
      if (request.sceneFile) await writeGraph(request.sceneFile, graph, false, 0o660);
      if (request.graphResult) await writeGraph(request.graphResult, graph, true);
      else if (request.includeGraph) result.graph = graph;
    }
  }
  return result;
}

async function runSceneWorker() {
  const request = JSON.parse(await fs.readFile(process.argv.at(-1), 'utf8'));
  if (request.task === 'compile-tracks') {
    const result = await compileSceneTrackFiles(request);
    process.stdout.write(JSON.stringify(result));
    return;
  }
  let graph;
  try { graph = await readGraphLines(request.cachePath, request.clipStart, request.clipEnd); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    graph = buildSceneGraph(request.events, request.options);
    const temporary = request.cachePath + '.' + process.pid + '.tmp';
    await writeGraph(temporary, graph, true);
    await fs.rename(temporary, request.cachePath);
    await fs.rename(temporary + '.index.json', request.cachePath + '.index.json');
  }
  if (Number.isFinite(request.clipStart) && Number.isFinite(request.clipEnd)) {
    graph = clipSceneGraph(graph, request.clipStart, request.clipEnd, { shiftTime: false });
  }
  await writeGraph(request.outputPath, graph, request.resultFormat === 'jsonl');
}
module.exports = { runSceneWorker, compileSceneTrackFiles };
