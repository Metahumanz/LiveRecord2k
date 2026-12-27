const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');
const { buildSync } = require('esbuild');
const { LiveRecordService } = require('../src/server/app/service.cjs');

function transpile(filename) {
  return ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX }
  }).outputText;
}
function evaluate(code, requireModule) {
  const module = { exports: {} };
  new Function('require', 'exports', 'module', code)(requireModule, module.exports, module);
  return module.exports;
}
const root = path.join(__dirname, '../src/client');
const utils = evaluate(buildSync({ entryPoints: [path.join(root, 'utils.ts')], bundle: true,
  platform: 'node', format: 'cjs', write: false }).outputFiles[0].text, require);
const queue = evaluate(transpile(path.join(root, 'settings-save-queue.ts')), require);
const appCode = transpile(path.join(root, 'App.tsx'));

// Delay every state updater until an explicit render, as React is allowed to
// do during a click. Invoke the real App handlers rather than a copy of them.
function createApp(server) {
  const states = [], refs = [], effects = [], updates = [];
  let stateIndex, refIndex, effectIndex, subscriber;
  const pendingEffects = [];
  const hook = {
    useState(initial) {
      const index = stateIndex++;
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial;
      return [states[index], update => updates.push(() => {
        states[index] = typeof update === 'function' ? update(states[index]) : update;
      })];
    },
    useRef(initial) {
      const index = refIndex++;
      return refs[index] || (refs[index] = { current: initial });
    },
    useEffect(effect) {
      const index = effectIndex++;
      if (!(index in effects)) { effects[index] = true; pendingEffects.push(effect); }
    },
    useMemo: callback => callback(), lazy: () => function LazyPage() {}, Suspense: 'suspense'
  };
  const recorder = {
    getInitialState: async () => server.initialState || structuredClone(server.state),
    onStateChanged: callback => { subscriber = callback; return () => {}; },
    saveSettings: async patch => {
      server.patches.push(structuredClone(patch));
      server.state.settings = { ...server.state.settings, ...patch };
      return structuredClone(server.state);
    }
  };
  const component = evaluate(appCode, name => {
    if (name === 'react') return hook;
    if (name === './recorderClient') return { recorder, RecorderApiError: class extends Error {} };
    if (name === './utils') return utils;
    if (name === './settings-save-queue') return queue;
    if (name === 'lucide-react' || name.startsWith('./components/')) return new Proxy({}, { get: (_, key) => String(key) });
    return require(name);
  }).default;
  return {
    render() {
      while (updates.length) updates.shift()();
      stateIndex = refIndex = effectIndex = 0;
      const tree = component();
      while (pendingEffects.length) pendingEffects.shift()();
      return tree;
    },
    pushState: state => subscriber(structuredClone(state))
  };
}
function find(node, predicate) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const child of node) { const match = find(child, predicate); if (match) return match; } return; }
  if (predicate(node)) return node;
  return find(node.props?.children, predicate);
}
async function openExport(app) {
  app.render();
  await Promise.resolve();
  const tree = app.render();
  const button = find(tree, node => node.type === 'button' && find(node.props.children, child => child.props?.children === '剪辑导出'));
  button.props.onClick();
  return find(app.render(), node => typeof node.props?.saveStyleAsDefault === 'function').props;
}
function fixture() {
  return { patches: [], state: { settings: new LiveRecordService().settings, rooms: [], logs: [],
    recordings: [{ cleanPath: '/recordings/a.clean.mp4', durationSec: 60 }, { cleanPath: '/recordings/b.clean.mp4', durationSec: 90 }] } };
}
function withWindow(callback) {
  const original = global.window;
  global.window = { localStorage: { getItem: () => null, setItem() {} }, setTimeout: () => 1, clearTimeout() {} };
  return Promise.resolve().then(callback).finally(() => { global.window = original; });
}

test('set default saves burn and all current style values before React commits its settings update', () => withWindow(async () => {
  const server = fixture();
  const app = createApp(server);
  let page = await openExport(app);
  page.selectRecording(server.state.recordings[0]);
  page = find(app.render(), node => typeof node.props?.saveStyleAsDefault === 'function').props;
  page.setDraft({ ...page.draft, mode: 'burn', stylePreset: 'bubble', styleLayout: { panelLeft: 123 },
    overlayMode: 'danmaku', danmakuArea: 'quarter', avatarMode: 'limited' });
  page = find(app.render(), node => typeof node.props?.saveStyleAsDefault === 'function').props;
  await page.saveStyleAsDefault(); // No render between updateSettingsDraft and the save request.
  assert.equal(server.patches.length, 1);
  assert.deepEqual(server.patches[0], { defaultExportMode: 'burn', burnDanmakuStylePreset: 'bubble',
    sceneGraphDefaultStyle: 'bubble', burnDanmakuStyleLayout: { panelLeft: 123 }, burnAvatarMode: 'limited',
    burnOverlayMode: 'danmaku', burnDanmakuArea: 'quarter' });
  page = find(app.render(), node => typeof node.props?.saveStyleAsDefault === 'function').props;
  page.selectRecording(server.state.recordings[1]);
  page = find(app.render(), node => typeof node.props?.saveStyleAsDefault === 'function').props;
  assert.equal(page.draft.mode, 'burn');
  assert.equal(page.draft.stylePreset, 'bubble');
  const refreshedApp = createApp(server);
  let refreshed = await openExport(refreshedApp);
  assert.equal(refreshed.draft.mode, 'burn');
  refreshed.selectRecording(server.state.recordings[0]);
  refreshed = find(refreshedApp.render(), node => typeof node.props?.saveStyleAsDefault === 'function').props;
  assert.equal(refreshed.draft.mode, 'burn');
  // Saving clean later must override burn as well, rather than hard-coding it.
  refreshed.setDraft({ ...refreshed.draft, mode: 'clean' });
  refreshed = find(refreshedApp.render(), node => typeof node.props?.saveStyleAsDefault === 'function').props;
  await refreshed.saveStyleAsDefault();
  assert.equal(server.patches.at(-1).defaultExportMode, 'clean');
  assert.equal((await openExport(createApp(server))).draft.mode, 'clean');
}));

test('SSE state arriving before a render retains the latest uncommitted settings for explicit save', () => withWindow(async () => {
  const server = fixture(), app = createApp(server);
  const page = await openExport(app);
  const tree = app.render();
  find(tree, node => node.type === 'button' && find(node.props.children, child => child.props?.children === '录制配置')).props.onClick();
  const settings = find(app.render(), node => typeof node.props?.commitSettingsDraft === 'function').props;
  settings.updateSettingsDraft({ burnCrf: 29 }, { saveMode: 'commit' });
  app.pushState(server.state); // Old server snapshot before the queued React update runs.
  await settings.commitSettingsDraft(['burnCrf']);
  assert.equal(server.patches.at(-1).burnCrf, 29);
  assert.equal(server.state.settings.defaultExportMode, 'clean');
  assert.equal(page.draft.mode, 'clean');
}));

test('background state pushes preserve export edits before a source is selected', () => withWindow(async () => {
  const server = fixture(), app = createApp(server);
  let page = await openExport(app);
  page.setDraft({ ...page.draft, mode: 'burn', stylePreset: 'minimal', styleLayout: { panelLeft: 234 },
    avatarMode: 'limited', overlayMode: 'danmaku', danmakuArea: 'quarter' });
  app.render();
  app.pushState(server.state);
  page = find(app.render(), node => typeof node.props?.saveStyleAsDefault === 'function').props;
  assert.equal(page.draft.cleanPath, '');
  assert.equal(page.draft.mode, 'burn');
  assert.equal(page.draft.stylePreset, 'minimal');
  assert.deepEqual(page.draft.styleLayout, { panelLeft: 234 });
  await page.saveStyleAsDefault();
  assert.equal(server.state.settings.defaultExportMode, 'burn');
  assert.equal(server.state.settings.burnDanmakuArea, 'quarter');
}));

test('late initial GET cannot replace newer SSE defaults or edits already made on the page', () => withWindow(async () => {
  const server = fixture();
  const old = structuredClone(server.state);
  let finishInitial;
  server.initialState = new Promise(resolve => { finishInitial = resolve; });
  const app = createApp(server);
  app.render();
  server.state.settings.defaultExportMode = 'burn';
  app.pushState(server.state);
  let tree = app.render();
  find(tree, node => node.type === 'button' && find(node.props.children, child => child.props?.children === '剪辑导出')).props.onClick();
  let page = find(app.render(), node => typeof node.props?.saveStyleAsDefault === 'function').props;
  assert.equal(page.draft.mode, 'burn');
  page.setDraft({ ...page.draft, stylePreset: 'bubble' });
  app.render();
  finishInitial(old);
  await new Promise(resolve => setImmediate(resolve));
  page = find(app.render(), node => typeof node.props?.saveStyleAsDefault === 'function').props;
  assert.equal(page.state.settings.defaultExportMode, 'burn');
  assert.equal(page.draft.stylePreset, 'bubble');
  page.selectRecording(server.state.recordings[0]);
  page = find(app.render(), node => typeof node.props?.saveStyleAsDefault === 'function').props;
  assert.equal(page.draft.mode, 'burn');
}));

test('initial GET also preserves the recorder cache used by later incremental SSE messages', () => withWindow(async () => {
  const originalFetch = global.fetch, originalEventSource = global.EventSource;
  let resolveRequest, stream, unsubscribe;
  const received = [];
  global.fetch = () => new Promise(resolve => { resolveRequest = resolve; });
  global.EventSource = class {
    handlers = {};
    constructor() { stream = this; }
    addEventListener(name, handler) { this.handlers[name] = handler; }
    emit(name, payload) { this.handlers[name]({ data: JSON.stringify(payload) }); }
    close() {}
  };
  try {
    const { recorder } = evaluate(transpile(path.join(root, 'recorderClient.ts')), require);
    const old = fixture().state;
    const newer = structuredClone(old);
    newer.settings.defaultExportMode = 'burn';
    const initial = recorder.getInitialState();
    unsubscribe = recorder.onStateChanged(state => received.push(state));
    stream.emit('state', newer);
    resolveRequest({ ok: true, json: async () => old });
    assert.equal((await initial).settings.defaultExportMode, 'burn');
    stream.emit('log', { entries: [{ id: 'new-log', message: 'progress' }] });
    assert.equal(received.at(-1).settings.defaultExportMode, 'burn');
    assert.equal(received.at(-1).logs.at(-1).id, 'new-log');
  } finally { unsubscribe?.(); global.fetch = originalFetch; global.EventSource = originalEventSource; }
}));

test('a slow action response cannot replace newer SSE fields, and stalled response bodies time out', () => withWindow(async () => {
  const originalFetch = global.fetch, originalEventSource = global.EventSource;
  const pending = Promise.withResolvers();
  const state = fixture().state;
  let stream, unsubscribe;
  global.EventSource = class {
    handlers = {};
    constructor() { stream = this; }
    addEventListener(name, handler) { this.handlers[name] = handler; }
    emit(name, value, revision) { this.handlers[name]({ data: JSON.stringify(value), lastEventId: String(revision) }); }
    close() {}
  };
  try {
    const { recorder } = evaluate(transpile(path.join(root, 'recorderClient.ts')), require);
    const seen = [];
    unsubscribe = recorder.onStateChanged(snapshot => seen.push(snapshot));
    stream.emit('state', { ...state, stateRevision: 1 }, 1);
    global.fetch = async () => ({ ok: true, json: () => pending.promise });
    const save = recorder.saveSettings({ preferHevc: true });
    stream.emit('room', { id: '42', recording: true }, 3);
    pending.resolve({ ...state, stateRevision: 2, operationNotice: { kind: 'success', title: '已保存' } });
    const response = await save;
    assert.equal(response.rooms[0].recording, true);
    assert.equal(response.operationNotice.title, '已保存');
    stream.emit('room', { id: '42', recording: false }, 2);
    stream.emit('log', { entries: [{ id: 'log', message: 'new' }] }, 4);
    assert.equal(seen.at(-1).rooms[0].recording, true);
    assert.equal(seen.at(-1).stateRevision, 4);
    assert.equal(seen.at(-1).operationNotice, undefined);

    let expire;
    global.window.setTimeout = callback => { expire = callback; return 1; };
    global.window.clearTimeout = () => { expire = null; };
    global.fetch = async (_url, { signal }) => ({ ok: true, json: () => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason));
    }) });
    const stalled = recorder.getInitialState();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof expire, 'function');
    expire();
    await assert.rejects(stalled, /请求超时/);
    global.fetch = async () => ({ ok: true, json: async () => null });
    await assert.rejects(recorder.getInitialState(), { code: 'INVALID_RESPONSE' });
  } finally {
    unsubscribe?.(); global.fetch = originalFetch; global.EventSource = originalEventSource;
  }
}));

test('clip marker display round-trips milliseconds including frame times and hour rollover', () => {
  for (const [source, text] of [[0, '00:00:00'], [1 / 60, '00:00:00.017'], [1.5, '00:00:01.5'],
    [3661.031, '01:01:01.031'], [3599.9998, '01:00:00']]) {
    assert.equal(utils.formatTimelineTime(source), text);
    assert.ok(Math.abs(utils.parseTimelineInput(text) - source) <= 0.0005);
  }
});

test('a restarted service accepts a fresh counter, ignores old actions and returns an expired remote session to login', () => withWindow(async () => {
  const originalFetch = global.fetch, originalEventSource = global.EventSource;
  let stream, reconnect, unsubscribe, reloads = 0, disconnections = 0;
  const state = fixture().state;
  const seen = [];
  global.EventSource = class {
    static CLOSED = 2;
    handlers = {};
    readyState = 0;
    constructor() { stream = this; }
    addEventListener(name, handler) { this.handlers[name] = handler; }
    emit(name, value, revision) { this.handlers[name]({ data: JSON.stringify(value), lastEventId: String(revision) }); }
    close() { this.readyState = 2; }
  };
  try {
    const { recorder } = evaluate(transpile(path.join(root, 'recorderClient.ts')), require);
    unsubscribe = recorder.onStateChanged(snapshot => seen.push(snapshot), () => disconnections++);
    const olderConnection = stream;
    olderConnection.emit('state', { ...state, serverInstanceId: 'old', stateRevision: 100 }, 100);
    const delayed = Promise.withResolvers();
    global.fetch = async () => ({ ok: true, json: () => delayed.promise });
    const update = recorder.saveSettings({ preferHevc: false });
    global.window.setTimeout = callback => { reconnect = callback; return 1; };
    olderConnection.onerror();
    assert.equal(disconnections, 1);
    await reconnect();
    assert.notEqual(olderConnection, stream);
    stream.emit('state', { ...state, serverInstanceId: 'new', stateRevision: 1 }, 1);
    stream.emit('room', { id: '42', recording: true }, 2);
    stream.emit('state', { ...state, serverInstanceId: 'new', stateRevision: 1 }, 1);
    olderConnection.emit('room', { id: '42', recording: false }, 105);
    delayed.resolve({ ...state, serverInstanceId: 'old', stateRevision: 101 });
    assert.equal((await update).serverInstanceId, 'new');
    assert.equal(seen.at(-1).rooms[0].recording, true);
    global.window.location = { reload() { reloads++; } };
    let method;
    global.fetch = async (_url, options) => { method = options.method; return { status: 401 }; };
    stream.readyState = 2;
    stream.onerror();
    await reconnect();
    assert.equal(method, 'HEAD');
    assert.equal(reloads, 1);
  } finally { unsubscribe?.(); global.fetch = originalFetch; global.EventSource = originalEventSource; }
}));

test('manual export paths survive background state updates and output defaults follow a directory change', () => {
  const previous = fixture().state;
  const changed = { ...previous, settings: { ...previous.settings, outputDir: '/new' } };
  const draft = { cleanPath: '/recordings/older.clean.mp4', danmakuPath: 'events.jsonl', cssPath: 'own.css',
    startTime: '1', endTime: '4', outputDir: previous.settings.outputDir };
  assert.deepEqual(utils.hydrateExportDraft(draft, changed, { previous }), { ...draft, outputDir: '/new' });
  assert.equal(utils.hydrateExportDraft({ ...draft, outputDir: '/custom' }, changed, { previous }).outputDir, '/custom');
  const removed = utils.hydrateExportDraft({ ...draft, cleanPath: previous.recordings[0].cleanPath },
    { ...changed, recordings: [] }, { previous });
  assert.equal(removed.cleanPath, '');
  assert.equal(removed.danmakuPath, '');
});
