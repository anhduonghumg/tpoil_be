const fs=require('fs'),assert=require('assert/strict'),{createRequire}=require('module');
const root='D:/code/tpoil/frontend',req=createRequire(root+'/package.json'),React=req('react'),antd=req('antd'),esbuild=req('esbuild');
let owner;
const hooks={...React,
 useState(initial){const i=owner.index++,o=owner;if(!(i in o.slots))o.slots[i]=typeof initial==='function'?initial():initial;return [o.slots[i],value=>o.slots[i]=typeof value==='function'?value(o.slots[i]):value]},
 useRef(initial){const i=owner.index++;if(!(i in owner.slots))owner.slots[i]={current:initial};return owner.slots[i]},
 useEffect(fn,deps){const i=owner.index++;if(!(i in owner.slots)){owner.slots[i]=deps;owner.effects.push(fn)}},
 useSyncExternalStore(){return fixture.mobile},
};
const stubs={
 '../api':'export const SalesInvoicesApi=new Proxy({}, {get(_,key){return globalThis.fixture.api[key]}});',
 '../hooks':'export function useInvoicePreview(){return globalThis.fixture.previewQuery};export function useCreateInvoiceDraft(){return globalThis.fixture.create};export function useIssueInvoice(){return globalThis.fixture.issue};export function useMisaSettings(){return {}};',
};
async function compile(file){const built=await esbuild.build({entryPoints:[root+'/src/features/sales/ui/'+file+'.tsx'],bundle:true,packages:'external',platform:'node',format:'cjs',write:false,plugins:[{name:'fixture',setup(b){b.onResolve({filter:/.*/},a=>Object.hasOwn(stubs,a.path)?{path:a.path,namespace:'fixture'}:undefined);b.onLoad({filter:/.*/,namespace:'fixture'},a=>({contents:stubs[a.path],loader:'js',resolveDir:root}));b.onLoad({filter:/\.css$/},()=>({contents:'',loader:'js'}))}}]});const m={exports:{}};new Function('require','module','exports',built.outputFiles[0].text)(id=>id==='react'?hooks:id==='@tanstack/react-query'?{useQueryClient:()=>({invalidateQueries:async()=>{}})}:req(id),m,m.exports);return m.exports[file]}
function walk(el,test){if(!el||typeof el!=='object')return null;if(test(el))return el;for(const child of React.Children.toArray(el.props?.children)){const result=walk(child,test);if(result)return result}return null}
function session(Component,props){const o={slots:[],index:0,effects:[]};return {render(){owner=o;o.index=0;return Component(props)},effects(){const effects=o.effects.splice(0);effects.forEach(fn=>fn())}}}
const flush=async()=>{for(let i=0;i<8;i++)await new Promise(resolve=>setImmediate(resolve))};
const button=(tree,label)=>walk(tree,e=>e.type===antd.Button&&React.Children.toArray(e.props.children).filter(value=>typeof value==='string'||typeof value==='number').join('').includes(label));
const modal=tree=>walk(tree,e=>e.type===antd.Modal);
const table=tree=>walk(tree,e=>e.type?.name==='CommonTable');
const row={id:'order:one',sourceNo:'DB01',source:{salesOrderId:'source-one'},customer:{code:'KH01'}};
const base={sourceFingerprint:'a'.repeat(64),buyer:{name:'KH01'},totals:{subtotal:'400000',discountTotal:'2000',taxTotal:'0',grandTotal:'398000'},lines:['DO','E10'].map((code,i)=>({salesOrderLineId:'line-'+i,salesDeliveryLineId:null,description:code,qty:'10',unitPrice:'20000',discountAmount:'1000',netAmount:'199000',taxAmount:'0',lineTotal:'199000',uom:'LITER',lineNo:i+1}))};
function fixtureSetup(){const calls={preview:[],create:[],issue:[]};globalThis.fixture={mobile:false,previewQuery:{data:base,isError:false,refetch(){}},api:{preview:async source=>{calls.preview.push(source);return {...base,changed:!!source.lineEdits?.length}},createDraft:async source=>{calls.create.push(source);return {id:'invoice-'+calls.create.length}},issue:async id=>{calls.issue.push(id);return {id}}}};fixture.create={isPending:false,mutateAsync:source=>fixture.api.createDraft(source)};fixture.issue={isPending:false,mutateAsync:({invoiceId})=>fixture.api.issue(invoiceId)};return calls}
async function main(){let count=0;async function check(name,fn){await fn();count++;console.log('PASS '+name)}
 fixtureSetup();const Workspace=await compile('InvoiceIssueWorkspace');
 await check('opening and editing never create an invoice or send a notification',async()=>{const calls=fixtureSetup(),s=session(Workspace,{row,onClose(){}});let tree=s.render();const t=table(tree);t.props.columns.find(c=>c.key==='qty').render(null,base.lines[0]).props.onChange('9');tree=s.render();assert.equal(calls.create.length,0);assert.equal(calls.issue.length,0);assert.equal(calls.preview.length,0)});
 await check('edited quantity/discount and reason are sent to server preview; publication uses that exact snapshot once',async()=>{
   const calls=fixtureSetup(),s=session(Workspace,{row,onClose(){}});let tree=s.render();
   table(tree).props.columns.find(c=>c.key==='qty').render(null,base.lines[0]).props.onChange('9');tree=s.render();
   table(tree).props.columns.find(c=>c.key==='discount').render(null,base.lines[0]).props.onChange('200');tree=s.render();
   walk(tree,e=>e.type===antd.Input.TextArea).props.onChange({target:{value:'Khách đổi lượng'}});tree=s.render();
   button(modal(tree).props.footer,'Kiểm tra và tiếp tục').props.onClick();await flush();tree=s.render();
   assert.equal(calls.create.length,0);assert.equal(calls.preview[0].expectedFingerprint,base.sourceFingerprint);
   assert.equal(calls.preview[0].lineEdits[0].qty,'9');assert.equal(calls.preview[0].lineEdits[0].discountUnitPrice,'200');
   const review=walk(tree,e=>e.type?.name==='IssueInvoiceModal');review.props.onConfirm();review.props.onConfirm();await flush();
   assert.equal(calls.create.length,1);assert.equal(calls.issue.length,1);assert.deepEqual(calls.create[0],calls.preview[0]);
 });
 await check('omitted lines remain restorable; all omitted is blocked before preview',async()=>{
   const calls=fixtureSetup(),s=session(Workspace,{row,onClose(){}});let tree=s.render();
   for(const line of base.lines){table(tree).props.columns.find(c=>c.key==='actions').render(null,line).props.onClick();tree=s.render()}
   assert.equal(table(tree).props.columns.find(c=>c.key==='actions').render(null,base.lines[0]).props.children,'Khôi phục');
   button(modal(tree).props.footer,'Kiểm tra và tiếp tục').props.onClick();await flush();tree=s.render();
   assert.equal(calls.preview.length,0);assert.ok(walk(tree,e=>e.type===antd.Alert&&String(e.props.message).includes('ít nhất')));
 });
 await check('failed issue retains the same draft id for retry and never creates another draft',async()=>{
   const calls=fixtureSetup();let attempt=0;fixture.api.issue=async id=>{calls.issue.push(id);if(!attempt++)throw Error('Mất kết nối');return {id}};
   const s=session(Workspace,{row,onClose(){}});let tree=s.render();button(modal(tree).props.footer,'Kiểm tra và tiếp tục').props.onClick();await flush();tree=s.render();
   walk(tree,e=>e.type?.name==='IssueInvoiceModal').props.onConfirm();await flush();tree=s.render();
   const review=walk(tree,e=>e.type?.name==='IssueInvoiceModal');assert.equal(review.props.confirmText,'Thử phát hành lại');review.props.onConfirm();await flush();
   assert.equal(calls.create.length,1);assert.deepEqual(calls.issue,['invoice-1','invoice-1']);
 });
 await check('batch preparation only returns a reviewed payload without saving/issuing',async()=>{
   const calls=fixtureSetup();let prepared;const s=session(Workspace,{row,onClose(){},onPrepared:value=>prepared=value});let tree=s.render();button(modal(tree).props.footer,'Kiểm tra và tiếp tục').props.onClick();await flush();tree=s.render();
   walk(tree,e=>e.type?.name==='IssueInvoiceModal').props.onConfirm();await flush();assert.equal(prepared.preview.sourceFingerprint,base.sourceFingerprint);assert.equal(calls.create.length,0);assert.equal(calls.issue.length,0);
 });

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
 console.log('Completed '+count+' invoice workflow interaction fixtures; all APIs mocked, no real invoice created/issued.');
}
main().catch(error=>{console.error(error);process.exitCode=1});
