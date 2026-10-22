const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {createRequire}=require('node:module'),root='D:/code/tpoil/frontend',req=createRequire(root+'/package.json');
const React=req('react'),antd=req('antd'),esbuild=req('esbuild');
const stubs={
 '../../../shared/ui/PartySelect':'export function PartySelect(){return null}',
 '../../../shared/ui/mobile':'export function useIsMobile(){return true}',
 '../../../shared/lib/notification':'export const notify={warning:(v)=>globalThis.fixture.notices.push(v)}',
 '../ui/QuickEntryPanel':'export function QuickEntryPanel(){return null}',
 '../ui/InternalSalesOrderModal':'export function InternalSalesOrderModal(){return null}',
 '../ui/ApprovalQueue':'export function ApprovalQueue(){return null}',
 '../ui/HoldReallocationsPanel':'export function HoldReallocationsPanel(){return null}',
 '../holdReallocation':'export function useHoldReallocations(){return {data:{items:[]}}}',
 '../../../shared/authz/PermissionGate':'export function PermissionGate({children}){return children}',
 '../hooks':'const q={data:{items:[],total:0,byStatus:{}},refetch(){}};const m={isPending:false,mutate(){},mutateAsync:async()=>{}};export const useInternalSalesOrders=()=>q,useSalesOrderStatusCounts=()=>q,useSalesWithdrawals=()=>q,usePrintSalesOrders=()=>m,useDeleteSalesOrder=()=>m,useCancelSalesOrder=()=>m;',
 '../ui/labels':'export const formatMoney=String,formatQty=String,lineNetAmount=()=>0,ORDER_STATUS_LABELS={};export function OrderKindTag(){return null}',
};
async function main(){
 const file=root+'/src/features/sales/page/SalesOrdersPage.tsx';
 const built=await esbuild.build({stdin:{contents:fs.readFileSync(file,'utf8'),resolveDir:path.dirname(file),loader:'tsx'},jsx:'automatic',bundle:true,packages:'external',platform:'node',format:'cjs',write:false,plugins:[{name:'fixture',setup(b){b.onResolve({filter:/.*/},a=>Object.hasOwn(stubs,a.path)?{path:a.path,namespace:'fixture'}:undefined);b.onLoad({filter:/.*/,namespace:'fixture'},a=>({contents:stubs[a.path],loader:'js',resolveDir:root}));b.onLoad({filter:/\.css$/},()=>({contents:'',loader:'js'}));}}]});
 let index=0,slots=[],effects=[];
 const hooks={...React,useState(initial){const i=index++;if(!(i in slots))slots[i]=typeof initial==='function'?initial():initial;return [slots[i],v=>slots[i]=typeof v==='function'?v(slots[i]):v]},useRef(v){const i=index++;return slots[i]??(slots[i]={current:v})},useMemo(fn){return fn()},useCallback(fn){return fn},useEffect(fn){effects.push(fn)}};
 globalThis.fixture={notices:[],blocker:{state:'unblocked'},params:new URLSearchParams()};
 const router={useNavigate:()=>()=>{},useSearchParams:()=>[fixture.params,p=>{fixture.params=p}],useBlocker:predicate=>{fixture.predicate=predicate;return fixture.blocker}};
 const module={exports:{}};new Function('require','module','exports',built.outputFiles[0].text)(id=>id==='react'?hooks:id==='react-router-dom'?router:req(id),module,module.exports);
 function walk(node,p){if(!node||typeof node!=='object')return null;if(p(node))return node;for(const child of React.Children.toArray(node.props?.children)){const hit=walk(child,p);if(hit)return hit}return null}
 const render=()=>{index=0;effects=[];return module.exports.default()};
 const quick=tree=>walk(tree,el=>el.type?.name==='QuickEntryPanel');
 const selector=tree=>walk(tree,el=>el.props?.['aria-label']==='Chọn chức năng đơn bán');
 let tree=render(),panel=quick(tree);const cache=panel.props.draftCache;
 cache.current.RETAIL={orders:[{key:'kept'}]};panel.props.onDraftChange('RETAIL',true,false);tree=render();
 assert.equal(fixture.predicate({currentLocation:{pathname:'/sales/orders'},nextLocation:{pathname:'/dashboard'}}),true);
 assert.equal(fixture.predicate({currentLocation:{pathname:'/sales/orders'},nextLocation:{pathname:'/sales/orders'}}),false);
 selector(tree).props.onChange('QUICK_ENTRY_LOT');tree=render();assert.equal(quick(tree).props.mode,'LOT');assert.equal(quick(tree).props.draftCache,cache);assert.equal(cache.current.RETAIL.orders[0].key,'kept');
 console.log('PASS unsaved route navigation is blocked while tab changes retain the same cache');
 quick(tree).props.onDraftChange('LOT',true,true);tree=render();selector(tree).props.onChange('QUICK_ENTRY_RETAIL');tree=render();assert.equal(quick(tree).props.mode,'LOT');assert.equal(fixture.notices.length,1);
 fixture.blocker={state:'blocked',reset(){},proceed(){}};tree=render();const modal=walk(tree,el=>el.type===antd.Modal&&el.props.title==='Đơn đang được xử lý');assert.equal(modal.props.open,true);assert.equal(modal.props.okButtonProps.disabled,true);
 console.log('PASS active save prevents tab switching and leaving through confirmation');
 quick(tree).props.onDraftChange('RETAIL',false,false);quick(tree).props.onDraftChange('LOT',false,false);render();assert.equal(fixture.predicate({currentLocation:{pathname:'/sales/orders'},nextLocation:{pathname:'/dashboard'}}),false);
 console.log('PASS clean saved entry no longer blocks navigation');
 console.log('Completed 3 navigation fixture checks. Router and hooks are simulated.');
}
main().catch(error=>{console.error(error);process.exitCode=1});
