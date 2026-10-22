const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const ts=require('typescript');
const source=fs.readFileSync(path.join(__dirname,'reservation-view.ts'),'utf8');
const code=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
const moduleFixture={exports:{}};
new Function('module','exports',code)(moduleFixture,moduleFixture.exports);
const {canReleaseReservation,isSalesManaged,reservationProducts,reservationWarehouses}=moduleFixture.exports;
const base={id:'r1',reservationNo:'GH01',status:'ACTIVE',activeQty:'14',lines:[]};
let checks=0;function check(name,fn){fn();checks++;console.log('PASS '+name);}
check('manual active and partly released holds may release remaining stock',()=>{
  assert.equal(canReleaseReservation(base),true);assert.equal(canReleaseReservation({...base,status:'PARTIALLY_RELEASED'}),true);
});
check('sales-order holds cannot be released from warehouse list',()=>{
  for(const extra of [{salesOrder:{id:'so1'}},{salesOrderId:'so1'},{lines:[{salesOrderLineId:'sl1'}]}])assert.equal(canReleaseReservation({...base,...extra}),false);
});
check('withdrawal-linked holds cannot be released from warehouse list',()=>{
  for(const extra of [{withdrawalRequestId:'wr1'},{lines:[{withdrawalRequestLineId:'wl1'}]}]){assert.equal(isSalesManaged({...base,...extra}),true);assert.equal(canReleaseReservation({...base,...extra}),false);}
});
check('closed, draft, expired and empty holds cannot release stock',()=>{
  for(const status of ['DRAFT','CONSUMED','RELEASED','CANCELLED','EXPIRED'])assert.equal(canReleaseReservation({...base,status}),false);
  for(const activeQty of ['0','-1'])assert.equal(canReleaseReservation({...base,activeQty}),false);
});
const mixed={...base,lines:[
  {id:'l1',product:{id:'p1',name:'Dầu',uom:'L'},warehouse:{id:'w1',name:'Kho 1'},activeActualQty:'1.5'},
  {id:'l2',product:{id:'p1',name:'Dầu',uom:'L'},warehouse:{id:'w1',name:'Kho 1'},activeActualQty:'2.5'},
  {id:'l3',product:{id:'p2',name:'Hàng khác',uom:'kg'},warehouse:{id:'w2',name:'Kho 2'},activeActualQty:'10'},
]};
check('multiple lots aggregate only within the same product and unit',()=>{
  const groups=reservationProducts(mixed);assert.equal(groups.length,2);assert.equal(groups[0].qty,4);assert.equal(groups[1].qty,10);assert.equal(groups[0].product.uom,'L');assert.equal(groups[1].product.uom,'kg');
});
check('all warehouses are retained without duplicate lots',()=>assert.deepEqual(reservationWarehouses(mixed).map(w=>w.id),['w1','w2']));
check('legacy single-line response retains quantity and warehouse',()=>{
  const row={...base,product:{id:'p1',name:'Dầu',uom:'L'},supplierLocation:{id:'w1',name:'Kho 1'}};
  assert.equal(reservationProducts(row)[0].qty,14);assert.equal(reservationWarehouses(row)[0].id,'w1');
});
console.log(`Completed ${checks} presentation/action checks. No business data was changed.`);
