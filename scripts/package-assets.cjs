'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

// Linux ARM64 places its native executables and GPU plugins in bin/ and
// gst-plugins/. They are build inputs, not a second set of runtime assets.
// The small decoder samples, emoji artwork and licenses are shared by all
// platforms and must remain available to the installed service.
async function copyRuntimeAssets(root, destination) {
  const assets = path.join(root, 'assets');
  const platformInputs = new Set(['ffmpeg', 'scene-renderer']);
  await fs.cp(assets, path.join(destination, 'assets'), {
    recursive: true,
    filter: source => !platformInputs.has(path.relative(assets, source))
  });
}

module.exports = { copyRuntimeAssets };
