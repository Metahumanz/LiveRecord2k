'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
const test = require('node:test');
const { LiveRecordService } = require('../src/server/app/service.cjs');
const { LivePreview } = require('../src/server/app/live-preview.cjs');
const { requestUrlBuffer, withTimeout } = require('../src/server/shared/helpers.cjs');

async function listen(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return 'http://127.0.0.1:' + server.address().port;
}

test('live proxy rewrites redirected playlists, streams byte ranges and closes the upstream on disconnect',
  { timeout: 20000 }, async t => {
    const requests = [];
    const aborted = Promise.withResolvers();
    const release = Promise.withResolvers();
    const origin = await listen(t, (request, response) => {
      requests.push({ path: request.url, range: request.headers.range, cookie: request.headers.cookie });
      if (request.url === '/live?signature=test') {
        response.writeHead(302, { location: '/nested/index' });
        response.end();
      } else if (request.url === '/nested/index') {
        response.write('#EX');
        setImmediate(() => response.end('TM3U\n#EXT-X-MAP:URI="init.mp4?signature=private"\n#EXTINF:2,\nsegment.ts\n'));
      } else if (request.url === '/nested/segment.ts') {
        response.writeHead(206, { 'Accept-Ranges': 'bytes', 'Content-Length': '65536', 'Content-Range': 'bytes 32-65567/100000' });
        response.write(Buffer.alloc(32768, 3));
        response.on('close', () => { if (!response.writableEnded) aborted.resolve(); });
        release.promise.then(() => { if (!response.destroyed) response.end(Buffer.alloc(32768, 4)); });
      } else {
        response.writeHead(200, { 'Content-Type': 'video/mp4' });
        response.end('init');
      }
    });
    const service = new LiveRecordService();
    service.log = () => {};
    service.settings.cookie = 'session=local-only';
    service.rooms.set('1', { id: '1', liveStatus: 1, realRoomId: 1 });
    service.resolvePlayStream = async () => ({ url: origin + '/live?signature=test' });
    const opened = await service.startPreview('1');
    const session = service.previewSessions.values().next().value;
    t.after(() => { release.resolve(); session.close(); });
    const relay = session.relay.bind(session);
    session.relay = (...args) => relay(...args, (target, options) => requestUrlBuffer(target, {
      ...options, validateUrl: url => assert.equal(url.origin, origin)
    }));
    const base = await listen(t, (req, res) => service.servePreview(new URL(req.url, 'http://localhost'), req, res));
    const get = (resource, options = {}) => fetch(base + resource, { signal: AbortSignal.timeout(8000), ...options });
    const playlist = await (await get(opened.previewUrl)).text();
    assert.match(playlist, /^#EXTM3U/);
    assert.doesNotMatch(playlist, /signature|private|127\.0\.0\.1/);
    const initPath = /URI="([^"]+)"/.exec(playlist)[1];
    const segmentPath = playlist.trim().split('\n').at(-1);
    assert.equal(await (await get(initPath)).text(), 'init');
    const media = await get(segmentPath, { headers: { range: 'bytes=32-65567' } });
    assert.equal(media.status, 206);
    assert.equal(media.headers.get('content-range'), 'bytes 32-65567/100000');
    assert.equal(media.headers.get('content-type'), 'video/mp2t');
    const reader = media.body.getReader();
    const first = await reader.read();
    assert.ok(first.value.length > 0 && first.value[0] === 3, 'first bytes must arrive before end of upstream response');
    await reader.cancel();
    await withTimeout(aborted.promise, 4000, 'upstream stayed open after the player disconnected');
    assert.equal((await get(opened.previewUrl.replace('index.m3u8', 'unknown'))).status, 404);
    assert.deepEqual(requests.map(r => r.path), [
      '/live?signature=test', '/nested/index', '/nested/init.mp4?signature=private', '/nested/segment.ts'
    ]);
    assert.ok(requests.every(r => !r.cookie));
    assert.equal(requests.at(-1).range, 'bytes=32-65567');
  });

test('live resource history stays bounded and a delayed preview cannot revive an offline room', async () => {
  const preview = new LivePreview('https://example.test/index.m3u8', () => {});
  try {
    const early = preview.register('https://example.test/early.ts').split('/').at(-1);
    for (let i = 0; i < 3000; i++) preview.register('https://example.test/' + i + '.ts');
    assert.equal(preview.resolve(early), undefined);
    assert.equal(preview.resolve('index.m3u8'), preview.streamUrl);
  } finally { preview.close(); }
  const service = new LiveRecordService();
  const room = { id: '2', liveStatus: 1, realRoomId: 2 };
  service.rooms.set(room.id, room);
  const lookup = Promise.withResolvers();
  service.resolvePlayStream = () => lookup.promise;
  const opened = service.startPreview(room.id);
  room.liveStatus = 0;
  lookup.resolve({ url: 'https://example.test/index.m3u8' });
  await assert.rejects(opened, { code: 'PREVIEW_CANCELLED' });
  assert.equal(service.previewSessions.size, 0);
});

test('the player can select AVC HLS after an FLV-only response without changing the recording stream', async () => {
  const service = new LiveRecordService();
  service.log = () => {};
  service.settings.preferHevc = true;
  const current = { codec: 'hevc', qn: 15000, url: 'https://example.test/capture.flv' };
  const room = { id: '2', realRoomId: 2, liveStatus: 1, stream: current };
  service.rooms.set(room.id, room);
  const requests = [];
  service.fetchBiliJson = async url => {
    requests.push(new URL(url).searchParams.get('qn'));
    const hls = requests.length > 1;
    return { code: 0, data: { playurl_info: { playurl: { stream: [{
      protocol_name: hls ? 'http_hls' : 'http_stream',
      format: [{ format_name: hls ? 'fmp4' : 'flv', codec: ['avc', 'hevc'].map(codec => ({
        codec_name: codec, current_qn: 10000, base_url: '/' + codec + (hls ? '.m3u8' : '.flv'),
        url_info: [{ host: 'https://example.test' }]
      })) }]
    }] } } } };
  };
  const preview = await service.startPreview(room.id, { preferAvc: true });
  assert.equal(requests.length, 2);
  assert.equal(preview.stream.codec, 'avc');
  assert.equal(room.stream, current);
  assert.equal(service.settings.preferHevc, true);
  assert.doesNotMatch(preview.previewUrl, /example|avc/);
  for (const session of service.previewSessions.values()) session.close();
});
