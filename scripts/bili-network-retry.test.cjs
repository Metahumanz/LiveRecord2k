const test = require('node:test');
const assert = require('node:assert/strict');
const { LiveRecordService } = require('../src/server/app/service.cjs');

test('Bili GET retries a transient connection failure once without retrying HTTP rejection', async t => {
  const original = global.fetch; t.after(() => { global.fetch = original; });
  let calls = 0;
  global.fetch = async () => {
    if (++calls === 1) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    return { ok: true, text: async () => '{"code":0}' };
  };
  const app = new LiveRecordService();
  assert.deepEqual(await app.fetchBiliJson('https://api.live.bilibili.com/test'), { code: 0 });
  assert.equal(calls, 2);
  calls = 0;
  global.fetch = async () => { calls++; return { ok: false, status: 403, text: async () => 'denied' }; };
  await assert.rejects(app.fetchBiliJson('https://api.live.bilibili.com/test'), /HTTP 403/);
  assert.equal(calls, 1);
});

test('persistent connection failures remain bounded and expose the actual connection cause', async t => {
  const original = global.fetch; t.after(() => { global.fetch = original; });
  let calls = 0;
  global.fetch = async () => { calls++; throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ETIMEDOUT' } }); };
  await assert.rejects(new LiveRecordService().fetchBiliJson('https://api.live.bilibili.com/test'), /ETIMEDOUT/);
  assert.equal(calls, 2);
});
