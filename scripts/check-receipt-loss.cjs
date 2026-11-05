const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), assert = require('node:assert/strict'), ts = require('typescript')
const file = path.join(__dirname, '../../frontend/src/features/purchase-term/lib/receiptLossComparison.ts')
const compiled = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
const exported = { exports: {} }
vm.runInNewContext(compiled, { module: exported, exports: exported.exports })
const { compareReceiptLoss: compare, hasVesselTransport } = exported.exports
const voyage = { id: 'v1', charterOrderNo: 'CT1', status: 'CONFIRMED', qtyBasis: 'V15', lossRatePercent: 0.1, productId: 'diesel', receivingWarehouseId: 'wh1' }
const order = { transportMode: 'SEA', charter: { voyages: [voyage] } }
const receipt = { productId: 'diesel', supplierLocationId: 'wh1', billQtyV15: 100000, billToTankLossQtyV15: 200 }
let result = compare(order, receipt)
assert.equal(result.actualRatePercent, 0.2); assert.equal(result.agreedRatePercent, 0.1); assert.equal(result.status, 'EXCEEDED'); assert.equal(result.excessQtyV15, 100)
assert.equal(compare(order, { ...receipt, billToTankLossQtyV15: 100 }).status, 'WITHIN')
assert.equal(compare(order, { ...receipt, billToTankLossQtyV15: 100.000001 }).status, 'EXCEEDED')
assert.equal(compare(order, { ...receipt, billQtyV15: 0 }).actualRatePercent, null)
assert.equal(compare(order, { ...receipt, billQtyV15: null, billQty: 100000 }).actualRatePercent, null)
assert.equal(compare(order, { ...receipt, billToTankLossQtyV15: null, billToTankLossQty: 200 }).actualRatePercent, null)
assert.equal(compare({ ...order, charter: { voyages: [{ ...voyage, lossRatePercent: 0 }] } }, { ...receipt, billToTankLossQtyV15: 0 }).status, 'WITHIN')
assert.equal(compare({ ...order, charter: { voyages: [{ ...voyage, productId: 'gasoline' }] } }, receipt).agreedRatePercent, null)
assert.equal(compare({ ...order, charter: { voyages: [{ ...voyage, status: 'CANCELLED' }] } }, receipt).agreedRatePercent, null)
assert.equal(compare({ ...order, charter: { voyages: [{ ...voyage, qtyBasis: 'ACTUAL' }] } }, receipt).agreedRatePercent, null)
assert.equal(compare({ ...order, charter: { voyages: [voyage, { ...voyage, id: 'v2', lossRatePercent: 0.2 }] } }, receipt).status, 'INCOMPLETE')
assert.equal(compare({ ...order, charter: { voyages: [voyage, { ...voyage, id: 'v2', lossRatePercent: 0.3, productId: null, receivingWarehouseId: null }] } }, receipt).agreedRatePercent, 0.1)
assert.equal(compare({ ...order, charter: { voyages: [voyage, { ...voyage, id: 'v2' }] } }, receipt).agreedRatePercent, 0.1)
assert.equal(hasVesselTransport({ transportMode: 'ROAD' }), false)
assert.equal(hasVesselTransport({ transportMode: 'ROAD', shipments: [{ vesselName: 'Vessel 1' }] }), true)
console.log('Receipt loss checks passed: L15 formula, over/equal boundary, zero/missing inputs, no actual-liter fallback, zero agreement, product/warehouse match, cancelled voyages, basis, conflicting voyages and specificity.')
