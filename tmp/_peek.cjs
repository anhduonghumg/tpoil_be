const XLSX = require('xlsx'); const fs = require('fs')
for (const f of process.argv.slice(2)) {
  if (!fs.existsSync(f)) { console.log('missing', f); continue }
  const b = XLSX.read(fs.readFileSync(f), { type: 'buffer', sheetRows: 12 })
  console.log('FILE', f, b.SheetNames)
  for (const n of b.SheetNames) { const d = XLSX.utils.sheet_to_json(b.Sheets[n], { header: 1, defval: null, range: 0 }); console.log(' SHEET', n); d.slice(0, 5).forEach(r => console.log('  ', JSON.stringify(r))) }
}
