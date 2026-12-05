const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');

const root = path.join(__dirname, 'ahs-id-data');
const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 32);
const text = value => typeof value === 'string' ? value.trim() : '';
const norm = value => text(value).normalize('NFKC').toLocaleLowerCase('id').replace(/\s+/g, ' ');
const identity = (category, name, unit) => [category, norm(name), norm(unit)].join('|');
function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const p = path.join(dir, entry.name);
    return entry.isDirectory() ? files(p) : [p];
  }).sort();
}
function read(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

function importCatalog(db) {
  const marker = 'ahs-id-0b1d16898bdf37296a64cd7e7e3a34c41de88662-v1';
  if (db.prepare('SELECT 1 FROM catalog_metadata WHERE id = ?').get(marker)) return false;
  if (!fs.existsSync(root)) throw new Error('Bundled ahs-id data is missing');
  const all = files(root);
  const insertClass = db.prepare('INSERT INTO classifications (code,description,unit,category,source_title) VALUES (?,?,?,?,?)');
  const insertAnalysis = db.prepare('INSERT INTO ahsp_analyses (code,classification_code,description,overhead_factor,source_title) VALUES (?,?,?,?,?)');
  const insertResource = db.prepare('INSERT OR IGNORE INTO resources (id,category,description,unit) VALUES (?,?,?,?)');
  const insertDetail = db.prepare('INSERT INTO ahsp_details (id,ahsp_code,resource_id,coefficient,waste_factor) VALUES (?,?,?,?,1)');
  const insertRegion = db.prepare('INSERT INTO regions (id,name) VALUES (?,?)');
  const insertPrice = db.prepare('INSERT INTO resource_prices (id,resource_id,region_id,price,effective_date) VALUES (?,?,?,?,?)');
  const categories = [['tenaga_kerja','Labor'],['bahan','Material'],['peralatan','Equipment']];
  const resources = new Map();
  function resource(category, name, unit) {
    if (!text(name) || !text(unit)) return null;
    const key = identity(category, name, unit), id = 'AHS-R-' + hash(key);
    insertResource.run(id, category, text(name), text(unit));
    resources.set(key, id);
    return id;
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const file of all) {
      const rel = path.relative(root, file).split(path.sep).join('/');
      if (!rel.endsWith('.json') && !rel.endsWith('.jsonl')) continue;
      const isCatalog = /\/data\/ahsp\/.*\.json$/.test(rel) || /^ahsp-dcktrp\/(by-source|[0-9]+)\/data\/.*\/items\.json$/.test(rel) || /^ahsp-se-binkon-47\/[0-9]+\/data\/.*\/items\.json$/.test(rel) || rel === 'hsp-jakarta/dcktrp/data/items.jsonl';
      if (!isCatalog) continue;
      const parsed = rel.endsWith('.jsonl') ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse) : read(file);
      const records = Array.isArray(parsed) ? parsed : [parsed];
      const pkgParts = rel.split('/');
      const pkg = pkgParts[0];
      const subdir = pkgParts[1] || 'data';
      const masters = new Map();
      for (const master of ['tenaga-kerja.json','bahan-master.json','peralatan-master.json']) {
        const p = path.join(root, pkg, 'data', master);
        if (fs.existsSync(p)) for (const row of read(p).items || []) {
          const key = text(row.kode || row.ref);
          if (key) masters.set(key, masters.has(key) ? null : row);
        }
      }
      records.forEach((item, index) => {
        const original = text(item.kode_ahsp || item.kode);
        if (!original || !text(item.nama)) return;
        const code = 'AHS-' + hash(rel + ':' + index + ':' + original);
        const source = `ahs-id / ${rel} / ${original}`;
        const unit = text(item.satuan_bayar) || '-';
        insertClass.run(code, item.nama, unit, text(item.bidang || item.kategori) || pkg, source);
        const overhead = Number(item.margin?.overhead_pct?.default);
        insertAnalysis.run(code, code, item.nama, Number.isFinite(overhead) ? overhead / 100 : 0, source);
        for (const [field, category] of categories) {
          for (const [i, row] of (Array.isArray(item[field]) ? item[field] : []).entries()) {
            const master = masters.get(text(row.ref || row.kode));
            const name = text(row.nama) || text(master?.nama) || `Unresolved ${field} ${text(row.ref || row.kode) || i}`;
            const unit = text(row.satuan) || '-';
            const value = row.koefisien ?? row.koef_referensi?.value;
            const coefficient = typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : -1;
            const id = resource(category, name, unit);
            insertDetail.run('AHS-D-' + hash(code + ':' + field + ':' + i), code, id, coefficient);
          }
        }
      });
    }
    for (const file of all.filter(f => /[\\/]hsd-[^\\/]+[\\/]data[\\/]hsd\.json$/.test(f))) {
      const data = read(file), pkg = path.basename(path.dirname(path.dirname(file)));
      const regionId = 'AHS-REG-' + pkg;
      insertRegion.run(regionId, `${data.region?.provinsi || pkg} (${data.region?.tahun_berlaku || data.version || 'reference'})`);
      const candidates = new Map();
      for (const [field, category] of [...categories, ['peralatan_sewa','Equipment'], ['bahan_bakar','Material']]) {
        for (const row of Array.isArray(data[field]) ? data[field] : []) {
          if (!text(row.nama) || !text(row.satuan) || typeof row.harga_rp !== 'number' || !Number.isFinite(row.harga_rp) || row.harga_rp < 0) continue;
          const key = identity(category, row.nama, row.satuan);
          const old = candidates.get(key);
          if (!old) candidates.set(key, { row, category, price: row.harga_rp });
          else if (old.price !== row.harga_rp) old.conflict = true;
        }
      }
      for (const [key, candidate] of candidates) {
        if (candidate.conflict) continue;
        const id = resources.get(key) || resource(candidate.category, candidate.row.nama, candidate.row.satuan);
        insertPrice.run('AHS-P-' + hash(regionId + ':' + id), id, regionId, candidate.price, text(data.region?.tanggal_terbit) || `${data.region?.tahun_berlaku || '1970'}-01-01`);
      }
    }
    db.prepare('INSERT INTO catalog_metadata (id,name,version,region,author) VALUES (?,?,?,?,?)').run(marker, 'ahs-id (MIT; see ahs-id-data/LICENSE)', '0b1d16898bdf37296a64cd7e7e3a34c41de88662', 'Multiple; reference prices', 'Rahmad J E. N. S. S.');
    db.exec('COMMIT');
    return true;
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
function importAdditionalPrices(db) {
  const marker = 'ahs-id-additional-reference-prices-v1';
  if (db.prepare('SELECT 1 FROM catalog_metadata WHERE id = ?').get(marker)) return false;
  const regions = [
    { id: 'AHS-REG-jakarta-hsp', name: 'Jakarta HSP (2026, reference)', date: '2026-01-01', rows: [] },
    { id: 'AHS-REG-cipta-karya-acuan', name: 'Cipta Karya HSD acuan (2024, reference)', date: '2024-01-01', rows: [] }
  ];
  const categories = [['tenaga_kerja', 'Labor'], ['bahan', 'Material'], ['peralatan', 'Equipment']];
  const jakarta = fs.readFileSync(path.join(root, 'hsp-jakarta', 'dcktrp', 'data', 'items.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse);
  for (const item of jakarta) for (const [field, category] of categories) {
    for (const row of item[field] || []) regions[0].rows.push({ category, name: row.nama, unit: row.satuan, price: row.jumlah_rp });
  }
  const acuan = read(path.join(root, 'cipta-karya', '2024', 'data', 'hsd-acuan.json'));
  for (const [field, category] of categories) for (const row of acuan[field] || []) {
    regions[1].rows.push({ category, name: row.nama, unit: row.satuan, price: row.harga_rp });
  }
  const insertRegion = db.prepare('INSERT OR IGNORE INTO regions (id,name) VALUES (?,?)');
  const insertResource = db.prepare('INSERT OR IGNORE INTO resources (id,category,description,unit) VALUES (?,?,?,?)');
  const insertPrice = db.prepare('INSERT OR IGNORE INTO resource_prices (id,resource_id,region_id,price,effective_date) VALUES (?,?,?,?,?)');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const region of regions) {
      insertRegion.run(region.id, region.name);
      const candidates = new Map();
      for (const row of region.rows) {
        if (!text(row.name) || !text(row.unit) || typeof row.price !== 'number' || !Number.isFinite(row.price) || row.price < 0) continue;
        const key = identity(row.category, row.name, row.unit);
        const previous = candidates.get(key);
        if (!previous) candidates.set(key, { ...row });
        else if (previous.price !== row.price) previous.conflict = true;
      }
      for (const [key, row] of candidates) {
        if (row.conflict) continue;
        const id = 'AHS-R-' + hash(key);
        insertResource.run(id, row.category, text(row.name), text(row.unit));
        insertPrice.run('AHS-P-' + hash(region.id + ':' + id), id, region.id, row.price, region.date);
      }
    }
    db.prepare('INSERT INTO catalog_metadata (id,name,version,region,author) VALUES (?,?,?,?,?)').run(marker, 'ahs-id additional reference prices', '1', 'Jakarta and Cipta Karya', 'Rahmad J E. N. S. S.');
    db.exec('COMMIT');
    return true;
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
function matchExistingPrices(db) {
  const marker = 'ahs-id-match-existing-region-prices-v1';
  if (db.prepare('SELECT 1 FROM catalog_metadata WHERE id = ?').get(marker)) return false;
  const resources = db.prepare('SELECT id, category, description, unit FROM resources').all();
  const prices = db.prepare('SELECT resource_id, region_id, price, effective_date FROM resource_prices').all();
  const keys = new Map(resources.map(r => [r.id, identity(r.category, r.description, r.unit)]));
  const candidates = new Map();
  for (const p of prices) {
    const key = JSON.stringify([keys.get(p.resource_id), p.region_id]);
    const previous = candidates.get(key);
    if (!previous) candidates.set(key, { ...p });
    else if (previous.price !== p.price) previous.conflict = true;
  }
  const pricesByIdentity = new Map();
  for (const [key, candidate] of candidates) {
    const [resourceKey] = JSON.parse(key);
    if (!pricesByIdentity.has(resourceKey)) pricesByIdentity.set(resourceKey, []);
    pricesByIdentity.get(resourceKey).push(candidate);
  }
  const insert = db.prepare('INSERT OR IGNORE INTO resource_prices (id,resource_id,region_id,price,effective_date) VALUES (?,?,?,?,?)');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const resource of resources) {
      if (!text(resource.description) || !text(resource.unit) || resource.unit === '-') continue;
      const key = identity(resource.category, resource.description, resource.unit);
      for (const p of pricesByIdentity.get(key) || []) {
        if (!p.conflict) insert.run('AHS-P-' + hash(p.region_id + ':' + resource.id), resource.id, p.region_id, p.price, p.effective_date);
      }
    }
    db.prepare('INSERT INTO catalog_metadata (id,name,version,region,author) VALUES (?,?,?,?,?)').run(marker, 'Exact matching of existing regional prices', '1', 'Same region only', 'BIM BAM');
    db.exec('COMMIT');
    return true;
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
module.exports = { importCatalog, importAdditionalPrices, matchExistingPrices };
