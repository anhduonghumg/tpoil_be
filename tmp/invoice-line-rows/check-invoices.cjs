const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {createRequire}=require('node:module'),root='D:/code/tpoil/frontend',req=createRequire(root+'/package.json');
const React=req('react'),antd=req('antd'),esbuild=req('esbuild');
const stubs={
 '../../../shared/ui/PartySelect':'export function PartySelect(){return null}',
 '../../../shared/ui/EmployeeSelect':'export function EmployeeSelect(){return null}',
 '../../../shared/authz/PermissionGate':'export function PermissionGate({children}){return children}',
 '../ui/SalesInvoiceDrawer':'export function SalesInvoiceDrawer(){return null}',
 '../ui/IssueFromSourceModal':'export function IssueFromSourceModal(){return null}',
 '../hooks':'export function useSalesInvoices(query,enabled=true){globalThis.fixture.calls.push({query,enabled,kind:"invoices"});return globalThis.fixture.invoiceQuery};export function useUnissuedSalesInvoices(query,enabled=true){globalThis.fixture.calls.push({query,enabled,kind:"unissued"});return globalThis.fixture.sourceQuery};export function openBlankTab(){return {}};export function useViewInvoiceDocument(){return {mutate(){throw Error("No document action expected")}}}',
};
async function main(){
 const file=root+'/src/features/sales/page/SalesInvoicesPage.tsx';
 const built=await esbuild.build({entryPoints:[file],bundle:true,packages:'external',platform:'node',format:'cjs',write:false,plugins:[{name:'fixtures',setup(b){b.onResolve({filter:/.*/},a=>Object.hasOwn(stubs,a.path)?{path:a.path,namespace:'fixture'}:undefined);b.onLoad({filter:/.*/,namespace:'fixture'},a=>({contents:stubs[a.path],loader:'js',resolveDir:root}));b.onLoad({filter:/\.css$/},()=>({contents:'',loader:'js'}));}}]});
 let current;
 const hooks={...React,useSyncExternalStore:()=>fixture.mobile,useState(initial){const i=current.index++;if(!(i in current.slots))current.slots[i]=i===2?fixture.tab:i===5?fixture.page:initial;const owner=current;return [owner.slots[i],v=>owner.slots[i]=typeof v==='function'?v(owner.slots[i]):v]}};
 const module={exports:{}};new Function('require','module','exports',built.outputFiles[0].text)(id=>id==='react'?hooks:id==='react-router-dom'?{useNavigate:()=>()=>{}}:req(id),module,module.exports);
 const invoice={id:'i1',status:'ISSUE_FAILED',invoiceNoInternal:'NB-01',misaInvoiceNo:null,customer:{id:'c1',code:'KH01'},grandTotal:'100000',lines:[{qty:'10',unitPrice:'10000',description:'Dầu DO',product:{code:'DO'}}]},source={id:'order:s1',sourceNo:'DB-01',sourceDate:'2026-10-21',sourceType:'SALES_ORDER',source:{salesOrderId:'s1'},customer:{id:'c1',code:'KH01'},estimatedQty:'10',estimatedGrandTotal:'100000',itemCodes:['DO'],estimatedUnitPrices:['10000'],creditWarning:{overdueAmount:'100',exceededBy:'0'},purchaseInvoiceWarning:{message:'Giá vốn chưa chốt'}};
 function walk(el,test){if(!el||typeof el!=='object')return null;if(test(el))return el;for(const child of React.Children.toArray(el.props?.children)){const hit=walk(child,test);if(hit)return hit}return null}
 function session(options={}){globalThis.fixture={mobile:options.mobile??false,tab:options.tab??'ALL',page:options.page??1,calls:[],invoiceQuery:{data:{items:[invoice],total:51},isPending:false,isFetching:false,isError:false,refetch(){}},sourceQuery:{data:{items:[source],total:51},isPending:false,isFetching:false,isError:false,refetch(){}}};const owner={slots:[],index:0};return {render(){current=owner;owner.index=0;fixture.calls=[];return module.exports.default()}}}
 const table=tree=>walk(tree,el=>el.type?.name==='CommonTable');
 let count=0;async function check(name,fn){await fn();count++;console.log('PASS '+name)}
 await check('invoice list uses CommonTable and header filters reset page and query all records',()=>{const s=session({page:3});let tree=s.render(),t=table(tree);assert.equal(t.props.tableKey,'sales-invoices:documents');const input=t.props.columnTools.orderNo.render(()=>{});input.props.onApply('DB-99');tree=s.render();t=table(tree);assert.equal(t.props.pagination.current,1);const main=fixture.calls.find(call=>call.kind==='invoices'&&call.query.limit===20);assert.equal(main.query.orderNo,'DB-99');for(const call of fixture.calls.filter(c=>c.kind==='invoices'))assert.equal(call.query.orderNo,'DB-99');assert.equal(t.props.columnTools.orderNo.active,true)});
 await check('combined amount/date filters go to list and counts; global reset clears all',()=>{const s=session();let tree=s.render(),t=table(tree);t.props.columnTools.grandTotal.render(()=>{}).props.onApply(0,200000);t.props.columnTools.orderDate.render(()=>{}).props.onApply('2026-10-01','2026-10-21');tree=s.render();let main=fixture.calls.find(c=>c.query.limit===20&&c.kind==='invoices');assert.equal(main.query.minTotal,0);assert.equal(main.query.maxTotal,200000);assert.equal(main.query.orderDateTo,'2026-10-21');walk(table(tree).props.toolbar,e=>e.type===antd.Button&&e.props.className==='invoice-reset-filters').props.onClick();tree=s.render();main=fixture.calls.find(c=>c.query.limit===20&&c.kind==='invoices');assert.equal(main.query.minTotal,undefined);assert.equal(main.query.orderDateTo,undefined)});
 await check('unissued tab has separate widths and hides inapplicable invoice filters',()=>{const s=session({tab:'UNISSUED'}),tree=s.render(),t=table(tree);assert.equal(t.props.tableKey,'sales-invoices:unissued');assert.equal(t.props.columnTools.invoiceNo,undefined);assert.equal(t.props.columnTools.status,undefined);assert.ok(t.props.columnTools.orderDate);const main=fixture.calls.find(c=>c.kind==='unissued'&&c.query.limit===20);assert.equal(main.enabled,true);const action=t.props.columns.find(c=>c.key==='actions').render(undefined,source);action.props.onClick();const after=s.render(),dialog=walk(after,e=>e.type?.name==='IssueFromSourceModal');assert.equal(dialog.props.row,source);assert.equal(dialog.props.open,true)});
 await check('switching to unissued clears invoice-only search and keeps shared conditions',()=>{const s=session();let tree=s.render(),t=table(tree);t.props.columnTools.invoiceNo.render(()=>{}).props.onApply('HD-01');t.props.columnTools.orderNo.render(()=>{}).props.onApply('DB');tree=s.render();walk(tree,e=>e.type===antd.Tabs).props.onChange('UNISSUED');tree=s.render();t=table(tree);assert.equal(t.props.tableKey,'sales-invoices:unissued');const q=fixture.calls.find(c=>c.kind==='unissued'&&c.query.limit===20).query;assert.equal(q.invoiceNo,undefined);assert.equal(q.orderNo,'DB')});
 await check('failed invoice never substitutes internal reference for a real invoice number',()=>{const s=session(),t=table(s.render()),cell=t.props.columns.find(c=>c.key==='invoiceNo').render(undefined,invoice);const content=JSON.stringify(cell,(_,v)=>typeof v==='function'?undefined:v);assert.match(content,/Chưa có số/);assert.match(content,/NB-01/)});
 await check('mobile uses common rows and footer, preserving source warnings and action',()=>{const s=session({mobile:true,tab:'UNISSUED'}),tree=s.render();assert.equal(table(tree),null);const row=walk(tree,e=>e.type?.name==='MobileListItem');assert.equal(row.props.title,'KH01');const content=JSON.stringify(row,(_,v)=>typeof v==='function'?undefined:v);assert.match(content,/Công nợ cần xác nhận/);assert.match(content,/Giá vốn tạm tính/);const footer=walk(tree,e=>e.type?.name==='MobileListToolbar');assert.ok(footer);assert.equal(footer.props.summary,'Toàn bộ: 51');assert.ok(footer.props.pagination)});
 await check('initial failure does not show a misleading empty table or zero footer count',()=>{const s=session({mobile:true});fixture.invoiceQuery={data:undefined,isError:true,isPending:false,isFetching:false,refetch(){}};const tree=s.render();assert.equal(table(tree),null);assert.equal(walk(tree,e=>e.type?.name==='MobileListToolbar').props.summary,'Chưa tải được');assert.ok(walk(tree,e=>e.type===antd.Alert))});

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
 console.log(`Completed ${count} invoice integration fixture checks; no invoice was created or issued.`);
}
main().catch(error=>{console.error(error);process.exitCode=1});
