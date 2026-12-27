'use strict';

const crypto = require('node:crypto');
const { once } = require('node:events');
const { validateRemoteUrl } = require('../shared/security.cjs');
const { createPreviewProxyHeaders, isPreviewPlaylist, previewMimeType, requestUrlBuffer,
  rewriteHlsManifest } = require('../shared/helpers.cjs');

const SESSION_TTL_MS = 10 * 60 * 1000;
const MAX_RESOURCES = 2048;
const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;
const MAX_SEGMENT_BYTES = 256 * 1024 * 1024;

// Keep signed media URLs on the server. A player can only request the
// selected stream or a resource advertised by one of its playlists.
class LivePreview {
  constructor(streamUrl, expire) {
    this.token = crypto.randomBytes(18).toString('base64url');
    this.url = `/api/preview/${this.token}/index.m3u8`;
    this.streamUrl = streamUrl;
    this.resources = new Map();
    this.requests = new Set();
    this.timer = setTimeout(expire, SESSION_TTL_MS);
    this.timer.unref?.();
    this.expiresAt = Date.now() + SESSION_TTL_MS;
  }

  close() {
    clearTimeout(this.timer);
    for (const request of this.requests) request.abort();
    this.resources.clear();
  }

  register(url) {
    const key = crypto.createHash('sha256').update(this.token).update(url).digest('base64url').slice(0, 24);
    this.resources.delete(key);
    this.resources.set(key, url);
    if (this.resources.size > MAX_RESOURCES) this.resources.delete(this.resources.keys().next().value);
    return `/api/preview/${this.token}/${key}`;
  }

  resolve(key) {
    if (key === 'index.m3u8') return this.streamUrl;
    const url = this.resources.get(key);
    // Keep nested variant playlists active as old segments age out.
    if (url) this.register(url);
    return url;
  }

  async relay(target, request, response, cookie, fetchStream = requestUrlBuffer) {
    if (request.aborted || response.destroyed) return;
    this.timer.refresh();
    this.expiresAt = Date.now() + SESSION_TTL_MS;
    const controller = new AbortController();
    this.requests.add(controller);
    const stop = () => controller.abort();
    request.once('aborted', stop);
    response.once('close', stop);
    let stream;
    try {
      const upstream = await fetchStream(target, {
        headersForUrl: next => createPreviewProxyHeaders(next, cookie, request.headers.range),
        validateUrl: next => validateRemoteUrl(next),
        allowProxy: false, retries: 2, timeoutMs: 20000, maxRedirects: 4,
        streamResponse: true, signal: controller.signal
      });
      stream = upstream.stream;
      controller.signal.throwIfAborted();
      if (upstream.statusCode === 416) {
        const range = stream.headers['content-range'];
        response.writeHead(416, range ? { 'Content-Range': range } : {});
        response.end();
        return;
      }
      await this.sendBody(upstream, response, controller.signal);
    } finally {
      stream?.destroy();
      request.off('aborted', stop);
      response.off('close', stop);
      this.requests.delete(controller);
    }
  }

  async sendBody({ stream, url, statusCode }, response, signal) {
    const length = Number(stream.headers['content-length']);
    const looksLikePlaylist = /mpegurl/i.test(stream.headers['content-type'] || '') ||
      url.pathname.toLowerCase().endsWith('.m3u8');
    let playlist = looksLikePlaylist ? true : null;
    let received = 0;
    const chunks = [];
    const limit = () => playlist ? MAX_PLAYLIST_BYTES : MAX_SEGMENT_BYTES;
    const write = async bytes => {
      if (!response.write(bytes)) await once(response, 'drain', { signal });
    };
    const startSegment = () => {
      const headers = { 'Content-Type': previewMimeType(url.pathname), 'Cache-Control': 'no-store' };
      if (Number.isSafeInteger(length) && length >= 0) headers['Content-Length'] = String(length);
      if (stream.headers['content-range']) headers['Content-Range'] = stream.headers['content-range'];
      if (stream.headers['accept-ranges']) headers['Accept-Ranges'] = stream.headers['accept-ranges'];
      response.writeHead(statusCode, headers);
    };
    if (length > limit()) throw new Error('预览资源超过大小限制。');
    for await (const chunk of stream) {
      signal.throwIfAborted();
      received += chunk.length;
      if (received > limit()) throw new Error('预览资源超过大小限制。');
      if (playlist === false) {
        await write(chunk);
        continue;
      }
      chunks.push(chunk);
      // Extensionless CDN responses can split the EXTM3U signature between
      // packets. Buffer just enough to sniff it, then stream media directly.
      if (playlist === null && received >= 16) {
        playlist = isPreviewPlaylist(url, Buffer.concat(chunks, 16));
        if (playlist && (length > MAX_PLAYLIST_BYTES || received > MAX_PLAYLIST_BYTES)) throw new Error('预览清单超过大小限制。');
        if (!playlist) {
          startSegment();
          for (const bytes of chunks) await write(bytes);
          chunks.length = 0;
        }
      }
    }
    if (playlist === false) {
      response.end();
      return;
    }
    const body = Buffer.concat(chunks);
    if (!playlist && !isPreviewPlaylist(url, body)) {
      startSegment();
      response.end(body);
      return;
    }
    const manifest = rewriteHlsManifest(body.toString('utf8'), url, resource => this.register(resource));
    response.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(manifest);
  }
}

module.exports = { LivePreview };
