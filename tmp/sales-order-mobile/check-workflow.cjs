const fs=require('node:fs'), path=require('node:path'), assert=require('node:assert/strict');
const {createRequire}=require('node:module');
const root='D:/code/tpoil/frontend', req=createRequire(root+'/package.json');
const React=req('react'), antd=req('antd'), esbuild=req('esbuild');
const stubs={
  '../../../shared/ui/PartySelect':'export function PartySelect(){return null}',
  '../../../shared/ui/mobile':'export function useIsMobile(){return globalThis.fixture.mobile}',
  './RetailMobileEntry':'export function RetailMobileEntry(){return null}',
  '../../products/hooks':'export function useProductSelect(){return {data:globalThis.fixture.products,isFetching:false}}',
  '../../purchases/hooks':'export function useWarehouseSelect(){return {data:[{id:"w1",areaId:"a1",code:"K1",name:"Kho 1"}],isFetching:false}};export function usePriceRegionsSelect(){return {data:[],isFetching:false}}',
  '../../supplierLocations/api':'export const SupplierLocationsApi={areas:async()=>[]}',
  '../../supplierLocations/ui/WarehouseSourceSelect':'export function WarehouseSourceSelect(){return null};export function decodeWarehouseSource(v){return v?{areaId:"a1",warehouseId:v.split(":")[1]}:undefined}',
  '../../purchases/api':'export const PurchasesApi={quoteBatch:(p)=>globalThis.fixture.quote(p)}',
  '../api':'export const InternalSalesApi={creditPreview:()=>globalThis.fixture.credit(),checks:async()=>({violations:[],warnings:[]})}',
  '../hooks':'export function useParseQuickEntry(){return {isPending:false,mutateAsync:(p)=>globalThis.fixture.parse(p)}};export function useConfirmQuickEntry(){return {isPending:false,mutateAsync:(p)=>globalThis.fixture.confirm(p)}};export function useCurrentDiscountBoard(){return {data:{lines:[]}}}',
  './CreditLimitWarningModal':'export function CreditLimitWarningModal(){return null};export function muteCustomerToday(){};export function readMutedCustomers(){return []}',
  '../../../shared/lib/notification':'export const notify={error:(m)=>globalThis.fixture.notices.push(m),warning:(m)=>globalThis.fixture.notices.push(m),success(){}}',
};
async function main(){
 const file=root+'/src/features/sales/ui/QuickEntryPanel.tsx';
 const built=await esbuild.build({stdin:{contents:fs.readFileSync(file,'utf8'),resolveDir:path.dirname(file),loader:'tsx'},jsx:'automatic',bundle:true,packages:'external',platform:'node',format:'cjs',write:false,plugins:[{name:'fixtures',setup(b){
 b.onResolve({filter:/.*/},a=>Object.hasOwn(stubs,a.path)?{path:a.path,namespace:'fixture'}:undefined);
 b.onLoad({filter:/.*/,namespace:'fixture'},a=>({contents:stubs[a.path],loader:'js',resolveDir:root}));
 b.onLoad({filter:/\.css$/},()=>({contents:'',loader:'js'}));
 }}]});
 let current;
 const hooks={...React,
 useState(initial){const i=current.index++;if(!(i in current.slots))current.slots[i]=typeof initial==='function'?initial():initial;const owner=current;return [owner.slots[i],next=>{owner.slots[i]=typeof next==='function'?next(owner.slots[i]):next}];},
 useRef(initial){const i=current.index++;return current.slots[i]??(current.slots[i]={current:initial});},
 useMemo(fn){return fn()},
 useEffect(fn,deps){const i=current.index++,old=current.slots[i];if(!old||deps.some((d,n)=>!Object.is(d,old.deps[n]))){current.effects.push(()=>{old?.cleanup?.();current.slots[i]={deps,cleanup:fn()}});}},
 };
 const module={exports:{}};
 new Function('require','module','exports',built.outputFiles[0].text)(id=>id==='react'?hooks:id==='@tanstack/react-query'?{useQuery:()=>({data:[]})}:req(id),module,module.exports);
 const Panel=module.exports.QuickEntryPanel;
 function reset(){globalThis.fixture={mobile:true,products:[{id:'p1',code:'DO',name:'Dầu DO',uom:'L'},{id:'p2',code:'E10',name:'Xăng E10',uom:'L'}],notices:[],payloads:[],quote:async()=>({items:[{productId:'p1',price:20000},{productId:'p2',price:25000}]}),credit:async()=>({exceeded:false}),parse:async()=>{throw Error('Không đọc được tin nhắn')},confirm:async p=>{fixture.payloads.push(p);return {id:'so1',orderNo:'DB-001'}}};}
 function walk(el,predicate){if(!el||typeof el!=='object')return null;if(predicate(el))return el;for(const child of React.Children.toArray(el.props?.children)){const hit=walk(child,predicate);if(hit)return hit}return null;}
 function session(cache={current:{}}){const state={slots:[],index:0,effects:[]};return {cache,render(){current=state;state.index=0;state.effects=[];const tree=Panel({mode:'RETAIL',draftCache:cache,onDraftChange:(mode,dirty,busy)=>{fixture.status={mode,dirty,busy}}});for(const effect of state.effects)effect();const editor=walk(tree,el=>el.type?.name==='RetailMobileEntry');return {tree,editor:editor?.props};}};}
 const tick=()=>new Promise(resolve=>setImmediate(resolve));
 async function complete(s){let p=s.render().editor;p.onAdd();p=s.render().editor;let o=p.orders[0];
 p.renderField('customer',o).props.onChange('c1');p=s.render().editor;o=p.orders[0];
 p.renderField('plate',o).props.onChange({target:{value:'29C-12345'}});p.renderField('driver',o).props.onChange({target:{value:'Lái xe A'}});p=s.render().editor;o=p.orders[0];
 await p.renderField('product',o,o.lines[0]).props.onChange('p1');p=s.render().editor;o=p.orders[0];p.renderField('warehouse',o,o.lines[0]).props.onChange('warehouse:w1');p.renderField('quantity',o,o.lines[0]).props.onChange(100);return s.render().editor;}
 let count=0;async function check(name,fn){reset();await fn();count++;console.log('PASS '+name)}
 await check('mobile uses vertical editor and reuses complete quick-entry payload',async()=>{const s=session();const p=await complete(s);assert.equal(p.totalOf(p.orders[0]),2000000);p.onSave(p.orders[0]);await tick();const after=s.render().editor;assert.equal(fixture.payloads.length,1);assert.equal(after.orders[0].save.kind,'SAVED');assert.deepEqual(fixture.payloads[0].lines[0],{productId:'p1',warehouseId:'w1',warehouseAreaId:undefined,quantity:100,unitPrice:20000,discountBaseAmount:undefined,discountAdjustmentAmount:undefined,transportFeeUnitPrice:undefined,supplySource:'TP',productRawText:undefined,warehouseRawText:undefined});});
 await check('missing fields are reported without posting an order',async()=>{const s=session();s.render().editor.onAdd();const p=s.render().editor;p.onSave(p.orders[0]);await tick();assert.equal(fixture.payloads.length,0);assert.match(fixture.notices[0],/khách hàng/);assert.equal(s.render().editor.orders.length,1)});
 await check('customer picker uses codes and retains selected code in the draft cache',async()=>{const s=session();s.render().editor.onAdd();let p=s.render().editor,o=p.orders[0],picker=p.renderField('customer',o);assert.equal(picker.props.displayMode,'code');assert.equal(picker.props.optionDisplayMode,'code');picker.props.onChange('c1');picker.props.onSelect('c1',{raw:{code:'PETROBMHOABINH',name:'Tên doanh nghiệp dài không hiển thị'}});p=s.render().editor;assert.equal(p.orders[0].customerCode,'PETROBMHOABINH');const restored=session(s.cache).render().editor;assert.equal(restored.orders[0].customerCode,'PETROBMHOABINH');picker=restored.renderField('customer',restored.orders[0]);assert.equal(picker.props.fallbackLabel,'PETROBMHOABINH');});
 await check('save lock starts before credit check and blocks duplicate taps',async()=>{let resolveCredit;fixture.credit=()=>new Promise(resolve=>resolveCredit=resolve);const s=session(),p=await complete(s);p.onSave(p.orders[0]);p.onSave(p.orders[0]);assert.equal(s.render().editor.busy,true);resolveCredit({exceeded:false});await tick();assert.equal(fixture.payloads.length,1);const after=s.render().editor;assert.equal(after.busy,false);after.onSave(after.orders[0]);await tick();assert.equal(fixture.payloads.length,1)});
 await check('failed save keeps entered data and allows retry',async()=>{fixture.confirm=async()=>{throw Error('Lỗi mạng')};const s=session(),p=await complete(s);p.onSave(p.orders[0]);await tick();let after=s.render().editor;assert.equal(after.orders[0].save.kind,'FAILED');assert.equal(after.orders[0].lines[0].quantity,100);assert.equal(after.busy,false);fixture.confirm=async p=>{fixture.payloads.push(p);return {id:'retry'}};after.onSave(after.orders[0]);await tick();assert.equal(s.render().editor.orders[0].save.kind,'SAVED')});
 await check('cancelling credit warning returns to editing without posting',async()=>{fixture.credit=async()=>({exceeded:true});const s=session(),p=await complete(s);p.onSave(p.orders[0]);await tick();const result=s.render(),dialog=walk(result.tree,el=>el.type?.name==='CreditLimitWarningModal');assert.ok(dialog.props.preview);dialog.props.onCancel();await tick();assert.equal(fixture.payloads.length,0);assert.equal(s.render().editor.busy,false);assert.equal(s.render().editor.orders[0].save.kind,'PENDING')});
 await check('alias prompt remains reachable and no-learning choice preserves privacy',async()=>{const source=session();await complete(source);source.cache.current.RETAIL.orders[0]={...source.cache.current.RETAIL.orders[0],customerRawText:'Tên viết tắt',customerAliasKnown:false};const s=session(source.cache),p=s.render().editor;p.onSave(p.orders[0]);await tick();const result=s.render(),dialog=walk(result.tree,el=>el.type===antd.Modal&&el.props.title==='Ghi nhớ cách viết này?');assert.equal(dialog.props.open,true);dialog.props.onCancel();await tick();assert.equal(fixture.payloads.length,1);assert.equal(fixture.payloads[0].customerRawText,undefined);assert.equal(s.render().editor.busy,false)});
 await check('draft cache restores line values and dates on tab remount',async()=>{const s=session(),p=await complete(s);const restored=session(s.cache).render().editor;assert.equal(restored.orders[0].customerPartyId,'c1');assert.equal(restored.orders[0].lines[0].quantity,100);assert.equal(restored.orders[0].orderDate.format('YYYY-MM-DD'),p.orders[0].orderDate.format('YYYY-MM-DD'));assert.equal(fixture.status.dirty,true)});
 await check('parser failure retains original message for retry',async()=>{const s=session();s.render().editor.onTextChange('Tin nhắn cần giữ');s.render().editor.onParse();await tick();const after=s.render().editor;assert.equal(after.text,'Tin nhắn cần giữ');assert.equal(after.busy,false);assert.match(fixture.notices[0],/Không đọc được/)});
 await check('late product quote cannot overwrite another product or manual price',async()=>{const s=session();s.render().editor.onAdd();let p=s.render().editor,o=p.orders[0];let resolveFirst;fixture.quote=()=>new Promise(resolve=>resolveFirst=resolve);const pending=p.renderField('product',o,o.lines[0]).props.onChange('p1');p=s.render().editor;o=p.orders[0];fixture.quote=async()=>({items:[{productId:'p2',price:25000}]});await p.renderField('product',o,o.lines[0]).props.onChange('p2');resolveFirst({items:[{productId:'p1',price:20000}]});await pending;let line=s.render().editor.orders[0].lines[0];assert.equal(line.productId,'p2');assert.equal(line.unitPrice,25000);
 p=s.render().editor;o=p.orders[0];fixture.quote=()=>new Promise(resolve=>resolveFirst=resolve);const next=p.renderField('product',o,o.lines[0]).props.onChange('p1');p=s.render().editor;o=p.orders[0];p.renderField('unitPrice',o,o.lines[0]).props.onChange(21000);resolveFirst({items:[{productId:'p1',price:20000}]});await next;assert.equal(s.render().editor.orders[0].lines[0].unitPrice,21000)});
 await check('desktop continues to render editable table',async()=>{fixture.mobile=false;const s=session();const result=s.render();assert.equal(result.editor,undefined);assert.ok(walk(result.tree,el=>el.type===antd.Table))});
 console.log(`Completed ${count} workflow fixture checks. Hooks and services are simulated; no business data was created.`);
}
main().catch(error=>{console.error(error);process.exitCode=1});
