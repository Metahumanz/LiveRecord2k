const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const {
  LiveRecordService,
  DEV_MODE,
  OPEN_BROWSER,
  writeJson,
  getRuntimeHost,
  getRuntimePort,
  openUrl
} = require('./service.cjs');
const { createViteMiddleware, handleRequest } = require('./routes.cjs');

async function start() {
  const desktopParent = process.ppid;
  const service = new LiveRecordService();
  const desktopSession = process.platform === 'darwin' && process.env.BILI_RECORD_DESKTOP_SESSION_DIR;
  await service.init({ deferBackground: true });
  const vite = DEV_MODE ? await createViteMiddleware() : null;
  const port = getRuntimePort(service.settings.serverPort);
  const host = getRuntimeHost(service.settings.serverHost);
  service.currentPort = port;
  service.currentHost = host;

  const server = http.createServer((request, response) => {
    handleRequest(service, vite, port, request, response).catch((error) => {
      // A client may disconnect while an expensive Scene Graph request is
      // still being built.  Its handler can already have started or
      // completed a response by the time this outer safety net runs; a
      // second writeHead would otherwise throw ERR_HTTP_HEADERS_SENT and
      // take the entire managed service down.
      if (response.headersSent || response.writableEnded || response.destroyed) {
        response.destroy();
        return;
      }
      writeJson(response, error.statusCode || 500, { error: error.message || String(error) });
    });
  });

  const browserHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const url = `http://${browserHost}:${port}`;
  const listenLabel = `${host}:${port}`;
  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') {
      if (OPEN_BROWSER) {
        openUrl(url);
      }
      console.log(`监听地址 ${listenLabel} 已被占用，已尝试打开现有 WebUI: ${url}`);
      process.exit(desktopSession ? 1 : 0);
      return;
    }
    throw error;
  });

  server.listen(port, host, () => {
    // Only the instance that owns the port may resume monitoring, inspect
    // interrupted captures or launch the hardware probe.
    service.startBackgroundWork();
    console.log(`哔哩录播 2K WebUI 已启动: ${url}`);
    console.log(`实际监听: ${listenLabel}`);
    if (host === '0.0.0.0' || host === '::') {
      console.log(`局域网访问: http://本机局域网IP:${port}`);
    }
    console.log('浏览器关闭后，保持这个 Node 进程运行即可继续监听/录制。');
    if (desktopSession) {
      const readyPath = path.join(desktopSession, 'ready.json');
      fs.writeFileSync(`${readyPath}.tmp`, JSON.stringify({ url, openBrowser: service.settings.openBrowserOnStart }));
      fs.renameSync(`${readyPath}.tmp`, readyPath);
    }
    if (OPEN_BROWSER && service.settings.openBrowserOnStart) {
      setTimeout(() => openUrl(url), 300);
    }
  });

  let shutdownPromise = null;
  const shutdown = (reason = 'signal') => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      const serverClosed = new Promise((resolve) => server.close(resolve));
      await service.beginShutdown(reason);
      for (const response of service.clients.keys()) response.end();
      await vite?.close?.();
      await Promise.race([serverClosed, new Promise((resolve) => setTimeout(resolve, 5000))]);
      process.exit(0);
    })().catch((error) => {
      console.error(`优雅退出失败：${error.stack || error.message || error}`);
      process.exit(1);
    });
    const watchdog = setTimeout(() => process.exit(1), 125000);
    watchdog.unref();
    return shutdownPromise;
  };
  service.setShutdownHandler(shutdown);
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  if (desktopSession) {
    setInterval(() => {
      if (process.ppid !== desktopParent) shutdown('macOS 菜单栏应用已退出');
    }, 2000).unref();
  }
}

module.exports = { start };
