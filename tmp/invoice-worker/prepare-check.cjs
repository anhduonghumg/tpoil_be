const fs=require('fs');let script=fs.readFileSync('tmp/invoice-workflow/check-workflow.cjs','utf8');
const start=script.indexOf(' // Recompile because'),end=script.indexOf(" console.log('Completed",start);
if(start<0||end<0)throw Error('Fixture section missing');
script=script.slice(0,start)+`
 const calls=fixtureSetup();const Bulk=await compile('BulkInvoiceIssueModal');
 await check('frontend delegates one durable batch request and never creates/issues invoices itself',async()=>{
   const batches=[];let opened,closed=false;
   fixture.api.createBatch=async payload=>{batches.push(payload);return{id:'durable-run'}};
   const rows=[row,{...row,id:'order:two',sourceNo:'DB02',source:{salesOrderId:'source-two'}}];
   const s=session(Bulk,{rows,onClose(){closed=true},onCreated(id){opened=id}});let tree=s.render();s.effects();await flush();tree=s.render();
   walk(tree,e=>e.type===antd.Checkbox).props.onChange({target:{checked:true}});tree=s.render();
   button(modal(tree).props.footer,'Giao worker').props.onClick();await flush();
   assert.equal(batches.length,1);assert.equal(batches[0].items.length,2);
   assert.equal(batches[0].items[0].source.expectedFingerprint,base.sourceFingerprint);
   assert.equal(calls.create.length,0);assert.equal(calls.issue.length,0);
   assert.equal(opened,'durable-run');assert.equal(closed,true);
 });
 await check('100 preview requests are bounded to four concurrent reads',async()=>{
   fixtureSetup();let active=0,maximum=0,total=0;
   fixture.api.preview=async()=>{active++;total++;maximum=Math.max(maximum,active);await Promise.resolve();active--;return base};
   const rows=Array.from({length:100},(_,i)=>({...row,id:'order:'+i,source:{salesOrderId:'source-'+i}}));
   const s=session(Bulk,{rows,onClose(){},onCreated(){}});s.render();s.effects();await flush();
   assert.equal(total,100);assert.ok(maximum<=4);
 });
`+script.slice(end);
fs.writeFileSync('tmp/invoice-worker/check-workflow.cjs',script);
