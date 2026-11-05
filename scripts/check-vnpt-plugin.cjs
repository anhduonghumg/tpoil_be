const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const ts = require('typescript');
const source = fs.readFileSync(
  require('node:path').join(__dirname, '../../frontend/src/shared/ui/document-signing/vnpt.ts'),
  'utf8',
);
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
function scenario(options = {}) {
  const calls = [],
    connections = [];
  class FakeSocket {
    constructor(url) {
      this.url = url;
      connections.push(url);
      queueMicrotask(() =>
        url.includes('4433') && options.fallback ? this.onerror?.() : this.onopen?.(),
      );
    }
    send(raw) {
      const request = JSON.parse(raw);
      calls.push(request);
      let result = '0';
      if (request.functionID === 6 && options.badLicense)
        result = JSON.stringify({ code: -1, error: 'bad domain license' });
      if (request.functionID === 4)
        result = JSON.stringify({
          code: options.cancel ? -1 : 0,
          error: options.cancel ? 'cancelled' : undefined,
          data: Buffer.from('CMS-TEST').toString('base64'),
        });
      queueMicrotask(() => this.onmessage?.({ data: result + '*callbackDefault' }));
    }
    close() {
      this.closed = true;
    }
  }
  const module = { exports: {} };
  vm.runInNewContext(compiled, {
    module,
    exports: module.exports,
    WebSocket: FakeSocket,
    window: { setTimeout, clearTimeout, location: { hostname: 'pilot.example' } },
    Blob,
    atob,
    Uint8Array,
  });
  return { adapter: module.exports, calls, connections };
}
(async () => {
  const valid = scenario({ fallback: true });
  assert.equal(
    await (await valid.adapter.signWithVnpt('PDF-BYTERANGE', 'domain-license')).text(),
    'CMS-TEST',
  );
  assert.equal(valid.connections.length, 2);
  assert.deepEqual(
    valid.calls.map((x) => x.functionID),
    [6, 35, 4],
  );
  assert.ok(
    valid.calls.every((x) => x.domain === 'pilot.example' && x.funcCallback === 'callbackDefault'),
  );
  assert.equal(valid.calls[2].args[0], 'PDF-BYTERANGE');
  const invalid = scenario({ badLicense: true });
  await assert.rejects(() => invalid.adapter.signWithVnpt('PDF', 'wrong'), /bad domain license/);
  assert.equal(invalid.calls.length, 1);
  const cancel = scenario({ cancel: true });
  await assert.rejects(() => cancel.adapter.signWithVnpt('PDF', 'license'), /cancelled/);
  const payload = valid.adapter.parsePluginResponse(
    JSON.stringify([JSON.stringify({ code: 0, data: 'cms' })]),
  );
  assert.equal(payload.data, 'cms');
  assert.throws(() => valid.adapter.parsePluginResponse('[{},{}]'));
  assert.throws(() => valid.adapter.parsePluginResponse('garbage'));
  console.log(
    'VNPT mock checks passed: port fallback, domain, license rejection, token mode, CMS bytes, cancel, nested response, invalid response.',
  );
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
