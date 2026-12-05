const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname, 'server.cjs'), 'utf8');
const route = source.slice(source.indexOf("app.post('/api/resource-prices/import'"), source.indexOf("app.post('/api/resource-prices',"));
let handler, writes = [];
const db = {
  get(sql, [id]) { return id === 'unknown' ? undefined : { id }; },
  run(sql, args) { writes.push(args); },
  transaction(fn) { fn(); }
};
vm.runInNewContext(route, { app: { post(path, callback) { handler = callback; } }, db });
function request(body) {
  const result = {};
  handler({ body }, { status(code) { result.status = code; return this; }, json(value) { result.body = value; return this; } });
  return result;
}
assert.equal(request({ region_id: 'R-JKT', rates: [{ resource_id: 'one', price: 0 }, { resource_id: 'two', price: 12.5 }] }).body.count, 2);
assert.equal(writes.length, 2);
writes = [];
assert.equal(request({ region_id: 'R-JKT', rates: [{ resource_id: 'one', price: 1 }, { resource_id: 'unknown', price: 2 }] }).status, 400);
assert.equal(writes.length, 0);
assert.equal(request({ region_id: 'R-JKT', rates: [{ resource_id: 'one', price: -1 }] }).status, 400);
assert.equal(request({ region_id: 'R-JKT', rates: [{ resource_id: 'one', price: 1 }, { resource_id: 'one', price: 2 }] }).status, 400);
const main = fs.readFileSync(require('node:path').join(__dirname, 'main.js'), 'utf8');
const start = main.indexOf("rateImportFile?.addEventListener('change'");
const fileInput = { addEventListener(event, callback) { this.change = callback; } };
let imported;
vm.runInNewContext(main.slice(start, main.indexOf('\n});', start) + 4), {
  rateImportFile: fileInput, window: {}, confirm: () => true, activeModel: null,
  reloadResourceRatesDropdown() {}, updateStatus() {}, alert() {},
  async fetch(url, { body }) {
    imported = JSON.parse(body).rates;
    return { ok: true, json: async () => ({ count: imported.length }) };
  }
});
(async () => {
  for (const [name, content] of [['rates.csv', 'resource_id,price\none,'], ['rates.json', '[{"resource_id":"one"}]']]) {
    imported = undefined;
    fileInput.files = [{ name, text: async () => content }];
    await fileInput.change();
    assert.deepEqual(imported, [{ resource_id: 'one', price: 0 }]);
  }
  console.log('Resource rate import checks passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
