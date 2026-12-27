const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { AtomicJsonStore } = require('../src/server/app/atomic-store.cjs');
const { LiveRecordService } = require('../src/server/app/service.cjs');
const { SettingsService } = require('../src/server/app/settings-service.cjs');

test('default export mode validates and persists clean and burn independently of automatic burn', async () => {
  const service = new LiveRecordService();
  service.ensureRecordingOutputRootReady = async () => true;
  service.saveStore = async () => {};
  service.refreshOutputDiskSpace = async () => {};
  service.markSettingsDirty = () => {};
  const originalAutoBurn = service.settings.autoBurnDanmaku;
  assert.equal(service.settings.defaultExportMode, 'clean');
  assert.throws(() => service.assertSettingsUpdate({ defaultExportMode: 'invalid' }), { code: 'INVALID_SETTINGS' });
  for (const mode of ['burn', 'clean']) {
    await service.saveSettings({ defaultExportMode: mode });
    assert.equal(service.settings.defaultExportMode, mode);
    assert.equal(service.normalizeSettings(service.settings).defaultExportMode, mode);
    assert.equal(service.settings.autoBurnDanmaku, originalAutoBurn);
  }
});

test('interleaved settings and recording saves preserve every committed field on restart', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-save-order-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const service = new LiveRecordService();
  service.storePath = path.join(directory, 'settings.json');
  service.stateStore = new AtomicJsonStore(service.storePath);
  service.ensureRecordingOutputRootReady = async () => true;
  service.refreshOutputDiskSpace = async () => {};
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const write = service.stateStore.writeSnapshot.bind(service.stateStore);
  service.stateStore.writeSnapshot = async (snapshot) => {
    started.resolve();
    await resume.promise;
    return write(snapshot);
  };
  const first = service.saveSettings({ preferHevc: false });
  await started.promise;
  assert.equal(service.settings.preferHevc, true);
  service.rooms.set('42', { id: '42', monitoring: true });
  const roomWrite = service.saveStore();
  const second = service.saveSettings({ pollIntervalSec: 32 });
  resume.resolve();
  await Promise.all([first, roomWrite, second]);
  const saved = JSON.parse(await fs.readFile(service.storePath, 'utf8'));
  assert.equal(saved.settings.preferHevc, false);
  assert.equal(saved.settings.pollIntervalSec, 32);
  assert.equal(saved.rooms[0].id, '42');
  assert.deepEqual(saved.settings, service.settings);
  assert.equal(JSON.parse(await fs.readFile(service.storePath + '.backup', 'utf8')).settings.preferHevc, false);
  await assert.rejects(service.saveSettings({ serverPort: 3263.5 }), { code: 'INVALID_SETTINGS' });
  await assert.rejects(service.saveSettings({ accessPassword: 'short' }), { code: 'INVALID_SETTINGS' });
  await service.saveSettings({ serverPort: 3264 });
  assert.equal(service.settings.serverPort, 3264);
});

test('missing primary restores the backup and unreadable stores never trigger default bootstrap', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-store-start-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const service = new LiveRecordService();
  service.storePath = path.join(directory, 'settings.json');
  service.stateStore = new AtomicJsonStore(service.storePath);
  const backupPath = service.storePath + '.backup';
  const backup = JSON.stringify({ settings: { serverPort: 4455 }, rooms: [{ id: '251' }] });
  await fs.writeFile(backupPath, backup);
  await service.loadStore();
  assert.equal(service.settings.serverPort, 4455);
  assert.equal(service.rooms.has('251'), true);
  assert.equal(JSON.parse(await fs.readFile(service.storePath, 'utf8')).settings.serverPort, 4455);
  assert.equal(await fs.readFile(backupPath, 'utf8'), backup);
  await fs.writeFile(service.storePath, 'null');
  await fs.writeFile(backupPath, '{bad-json');
  await assert.rejects(service.init(), /保留原文件/);
  assert.equal(await fs.readFile(service.storePath, 'utf8'), 'null');
  assert.equal(await fs.readFile(backupPath, 'utf8'), '{bad-json');
});

test('cancelled QR requests cannot restore a login or change a newer poll', async (t) => {
  const service = new LiveRecordService();
  t.after(() => service.clearLoginTimer());
  const response = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', () => response.promise);
  const generate = service.startQrLogin();
  await service.cancelQrLogin();
  response.resolve(Response.json({ code: 0, data: { url: 'https://example.org/', qrcode_key: 'old' } }));
  await generate;
  assert.equal(service.loginSession, null);

  const stale = Promise.withResolvers();
  globalThis.fetch.mock.mockImplementation(() => stale.promise);
  service.loginSession = { qrcodeKey: 'old' };
  const poll = service.pollQrLogin();
  await service.cancelQrLogin();
  const active = { qrcodeKey: 'new', polling: true };
  service.loginSession = active;
  let writes = 0;
  service.saveStore = async () => { writes++; };
  stale.resolve(Response.json({ code: 0, data: { code: 0 } }, { headers: { 'set-cookie': 'SESSDATA=old' } }));
  await poll;
  assert.equal(writes, 0);
  assert.equal(service.settings.cookie, '');
  assert.deepEqual(active, { qrcodeKey: 'new', polling: true });
});

test('QR success requires a new credential and commits it only after saving', async (t) => {
  const service = new LiveRecordService();
  service.settings.cookie = 'SESSDATA=previous';
  service.loginSession = { qrcodeKey: 'key' };
  const success = { code: 0, data: { code: 0 } };
  t.mock.method(globalThis, 'fetch', async () => Response.json(success));
  await assert.rejects(service.pollQrLogin(), /没有收到登录凭证/);
  globalThis.fetch.mock.mockImplementation(async () => Response.json(success, { headers: { 'set-cookie': 'SESSDATA=updated' } }));
  service.saveStore = async () => { throw new Error('disk full'); };
  await assert.rejects(service.pollQrLogin(), /disk full/);
  assert.equal(service.settings.cookie, 'SESSDATA=previous');
  service.saveStore = async () => {};
  await service.pollQrLogin();
  assert.equal(service.settings.cookie, 'SESSDATA=updated');
  assert.equal(service.loginSession.status, 'success');
});

test('LiveRecordService 将设置默认值、归一化、校验与保存委托给 SettingsService', async () => {
  const service = new LiveRecordService();
  assert.ok(service.settingsService instanceof SettingsService);

  const defaults = service.createDefaultSettings();
  const normalized = service.normalizeSettings({ ...defaults, pollIntervalSec: 999 });
  assert.equal(normalized.pollIntervalSec, 300);
  assert.throws(() => service.assertSettingsUpdate({ unknownSetting: true }), {
    code: 'INVALID_SETTINGS'
  });

  let saveArguments;
  service.settingsService.save = async (...args) => {
    saveArguments = args;
    return { delegated: true };
  };
  assert.deepEqual(await service.saveSettings({ preferHevc: false }, { preserveCookie: true }), { delegated: true });
  assert.deepEqual(saveArguments, [{ preferHevc: false }, { preserveCookie: true }]);
});

test('Scene Graph 保留当前默认样式，并迁移既有烧录样式而不替换为侧栏样式', () => {
  const service = new LiveRecordService();
  const defaults = service.createDefaultSettings();
  assert.equal(defaults.sceneGraphDefaultStyle, 'current');
  assert.equal(defaults.burnDanmakuStylePreset, 'current');

  const migrated = service.normalizeSettings({
    ...defaults,
    sceneGraphDefaultStyle: undefined,
    burnDanmakuStylePreset: 'current'
  });
  assert.equal(migrated.sceneGraphDefaultStyle, 'current');
  assert.equal(migrated.burnDanmakuStylePreset, 'current');
  assert.equal(service.normalizeSettings({ ...defaults, sceneGraphDefaultStyle: 'bubble' }).sceneGraphDefaultStyle, 'bubble');
});

test('设置落盘失败时不会提交内存设置或触发凭据副作用', async () => {
  const service = new LiveRecordService();
  const originalSettings = service.settings;
  let clearSessionCalls = 0;
  let invalidateSseCalls = 0;
  let restartMonitorCalls = 0;
  let refreshDiskCalls = 0;
  let markSettingsDirtyCalls = 0;
  service.rooms.set('monitoring-room', { id: 'monitoring-room', monitoring: true });
  service.ensureRecordingOutputRootReady = async () => true;
  service.accessAuth.sessions.set('existing-session', { expiresAt: Date.now() + 60_000 });
  const clearSessions = service.accessAuth.clearSessions.bind(service.accessAuth);
  service.accessAuth.clearSessions = () => {
    clearSessionCalls += 1;
    clearSessions();
  };
  service.invalidateRemoteSseClients = () => {
    invalidateSseCalls += 1;
  };
  service.startMonitorTimer = () => {
    restartMonitorCalls += 1;
  };
  service.refreshOutputDiskSpace = async () => {
    refreshDiskCalls += 1;
  };
  service.markSettingsDirty = () => {
    markSettingsDirtyCalls += 1;
  };
  service.saveStore = async ({ settings } = {}) => {
    assert.equal(service.settings, originalSettings);
    assert.equal(settings.serverHost, '0.0.0.0');
    assert.ok(settings.accessPasswordHash);
    throw new Error('模拟落盘失败');
  };

  await assert.rejects(
    service.saveSettings({
      serverHost: '0.0.0.0',
      accessPassword: 'new-password',
      pollIntervalSec: originalSettings.pollIntervalSec + 1
    }),
    /模拟落盘失败/
  );

  assert.equal(service.settings, originalSettings);
  assert.equal(service.settings.serverHost, originalSettings.serverHost);
  assert.equal(service.settings.accessPasswordHash, originalSettings.accessPasswordHash);
  assert.equal(service.settings.pollIntervalSec, originalSettings.pollIntervalSec);
  assert.equal(service.accessAuth.sessions.has('existing-session'), true);
  assert.equal(clearSessionCalls, 0);
  assert.equal(invalidateSseCalls, 0);
  assert.equal(restartMonitorCalls, 0);
  assert.equal(refreshDiskCalls, 0);
  assert.equal(markSettingsDirtyCalls, 0);
});

test('一次保存可以同时启用公网监听并设置新密码', async () => {
  const service = new LiveRecordService();
  let saveCalls = 0;
  let persistedSettings;
  service.ensureRecordingOutputRootReady = async () => true;
  service.saveStore = async ({ settings } = {}) => {
    saveCalls += 1;
    persistedSettings = settings;
    assert.equal(service.settings.accessPasswordHash, '');
  };
  service.refreshOutputDiskSpace = async () => {};
  service.markSettingsDirty = () => {};
  service.invalidateRemoteSseClients = () => {};

  await service.saveSettings({
    serverHost: '0.0.0.0',
    accessPassword: 'new-password'
  });

  assert.equal(saveCalls, 1);
  assert.equal(persistedSettings.serverHost, '0.0.0.0');
  assert.ok(persistedSettings.accessPasswordHash);
  assert.equal(service.accessAuth.isConfigured(persistedSettings), true);
  assert.equal(service.settings.serverHost, '0.0.0.0');
  assert.equal(service.accessAuth.isConfigured(service.settings), true);
});

test('远程凭据保存成功后会清除会话并断开远程 SSE', async () => {
  const service = new LiveRecordService();
  const effects = [];
  service.ensureRecordingOutputRootReady = async () => true;
  service.accessAuth.sessions.set('existing-session', { expiresAt: Date.now() + 60_000 });
  const clearSessions = service.accessAuth.clearSessions.bind(service.accessAuth);
  service.accessAuth.clearSessions = () => {
    effects.push('clear-sessions');
    clearSessions();
  };
  service.invalidateRemoteSseClients = () => {
    effects.push('close-remote-sse');
  };
  service.saveStore = async () => {
    effects.push('persist');
  };
  service.refreshOutputDiskSpace = async () => {};
  service.markSettingsDirty = () => {};

  await service.saveSettings({
    accessUsername: 'operator',
    accessPassword: 'new-password'
  });

  assert.deepEqual(effects, ['persist', 'clear-sessions', 'close-remote-sse']);
  assert.equal(service.accessAuth.sessions.has('existing-session'), false);
});

test('轮询间隔变化时只重启正在监听的房间', async () => {
  const service = new LiveRecordService();
  const restartedRoomIds = [];
  service.rooms.set('monitoring-room', { id: 'monitoring-room', monitoring: true });
  service.rooms.set('idle-room', { id: 'idle-room', monitoring: false });
  service.ensureRecordingOutputRootReady = async () => true;
  service.saveStore = async () => {};
  service.startMonitorTimer = (roomId) => {
    restartedRoomIds.push(roomId);
  };
  service.refreshOutputDiskSpace = async () => {};
  service.markSettingsDirty = () => {};

  await service.saveSettings({ pollIntervalSec: service.settings.pollIntervalSec + 1 });

  assert.deepEqual(restartedRoomIds, ['monitoring-room']);
});

test('输出目录校验失败时不会保存候选设置，并向 UI 返回可显示的业务错误', async () => {
  const service = new LiveRecordService();
  const originalSettings = service.settings;
  let saveCalls = 0;
  service.ensureRecordingOutputRootReady = async () => {
    throw new Error('输出目录不可用');
  };
  service.saveStore = async () => {
    saveCalls += 1;
  };

  await assert.rejects(
    service.saveSettings({ outputDir: 'X:\\unavailable-recordings' }),
    {
      code: 'OUTPUT_DIR_NOT_WRITABLE',
      statusCode: 400,
      message: /输出目录不可用/
    }
  );

  assert.equal(saveCalls, 0);
  assert.equal(service.settings, originalSettings);
  assert.equal(service.settings.outputDir, originalSettings.outputDir);
});
