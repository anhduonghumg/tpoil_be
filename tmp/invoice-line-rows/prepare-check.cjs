const fs=require('fs');
let script=fs.readFileSync('tmp/common-invoice-table/check-invoices.cjs','utf8');
script=script.replace(' console.log(`Completed', `
 await check('multi-product cells align quantity, discount, price and tax without multiplying documents',()=>{
   const s=session({tab:'UNISSUED'});
   fixture.sourceQuery.data.items[0]={...source,itemCodes:['DO','E10'],estimatedLines:[
     {productCode:'DO',qty:'10',discountUnitPrice:'100',netUnitPrice:'19900',paymentUnitPrice:'19900',taxRateName:'KCT'},
     {productCode:'E10',qty:'20',discountUnitPrice:'200',netUnitPrice:'24800',paymentUnitPrice:'27280',taxRateName:'10%'},
     {productCode:'DO',qty:'5',discountUnitPrice:'50',netUnitPrice:'20950',paymentUnitPrice:'20950',taxRateName:'0%'},
   ]};
   const t=table(s.render()),row=t.props.dataSource[0];
   assert.equal(t.props.dataSource.length,1);assert.equal(t.props.pagination.total,51);
   assert.ok(!t.props.columns.some(c=>['creditWarning','purchaseInvoiceWarning'].includes(c.key)));
   const expected={products:['DO','E10','DO'],qty:['10','20','5'],discount:['100','200','50'],estimatedUnitPrice:['19.900','24.800','20.950'],estimatedTax:['KCT','10%','0%']};
   for(const [key,values] of Object.entries(expected)){
     const cell=t.props.columns.find(c=>c.key===key).render(undefined,row);
     assert.equal(cell.props.children.length,3,key);
     cell.props.children.forEach((line,i)=>{
       const child=line.props.children;
       assert.equal(typeof child==='object'?String(child.props.children):String(child),values[i],key+' '+i);
     });
   }
   const action=t.props.columns.find(c=>c.key==='actions').render(undefined,row);action.props.onClick();
   assert.equal(walk(s.render(),e=>e.type?.name==='IssueFromSourceModal').props.row,row);
 });
 await check('issued discount converts line total to per-unit and does not subtract it again',()=>{
   const s=session(); fixture.invoiceQuery.data.items[0]={...invoice,lines:[
     {qty:'10',unitPrice:'20000',discountAmount:'1000',netAmount:'199000',lineTotal:'199000',taxRate:null,product:{code:'DO'}},
     {qty:'0',unitPrice:'0',discountAmount:'100',netAmount:'-100',lineTotal:'-100',taxRate:null,product:{code:'E10'}},
   ]};
   const t=table(s.render()),row=t.props.dataSource[0];
   const ck=t.props.columns.find(c=>c.key==='discount').render(undefined,row);
   assert.equal(ck.props.children[0].props.children,'100');
   assert.equal(ck.props.children[1].props.children.props.children,'—');
   const price=t.props.columns.find(c=>c.key==='unitPrice').render(undefined,row);
   assert.equal(price.props.children[0].props.children.props.children.props.children,'19.900');
 });
 console.log(\x60Completed`);
fs.writeFileSync('tmp/invoice-line-rows/check-invoices.cjs',script);
