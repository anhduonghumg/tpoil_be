const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {createRequire}=require('node:module');
const frontend='D:/code/tpoil/frontend',req=createRequire(path.join(frontend,'package.json'));
const React=req('react'),antd=req('antd'),esbuild=req('esbuild'),{renderToStaticMarkup}=req('react-dom/server');
const file=path.join(frontend,'src/features/operations/WarehouseReservationPage.tsx');
const stubs={
  './api':'export const operationsApi={reservations(){},saveReservation(){},changeReservation(){}};',
  './hooks':'export const operationKeys={list:(resource,params)=>["operations",resource,params]};export function useOperationMutation(){return {isPending:false,mutateAsync:async()=>{}};}',
  '../products/api':'export const ProductsApi={select(){}};',
  '../../shared/lib/api':'export function apiCall(){};',
  '../../shared/lib/notification':'export const notify={success(){},error(){}};',
  '../../shared/lib/httpError':'export function extractApiError(){return {message:"fixture"};}',
  '../../shared/ui/PartySelect':'export function PartySelect(){return null;}',
  './MobilePageFooter':'export function MobilePageFooter({children}){return children;}',
  '../../shared/authz/PermissionGate':'export function PermissionGate({children}){return globalThis.fixtureCanManage?children:null;}',
};
async function main(){
  const built=await esbuild.build({stdin:{contents:fs.readFileSync(file,'utf8'),resolveDir:path.dirname(file),loader:'tsx'},bundle:true,packages:'external',platform:'node',format:'cjs',write:false,plugins:[{name:'fixtures',setup(build){
    build.onResolve({filter:/.*/},args=>Object.hasOwn(stubs,args.path)?{path:args.path,namespace:'fixture'}:undefined);
    build.onLoad({filter:/.*/,namespace:'fixture'},args=>({contents:stubs[args.path],loader:'js',resolveDir:frontend}));
    build.onLoad({filter:/\.css$/},()=>({contents:'',loader:'js'}));
  }}]});
  let stateIndex=0;
  const mockReact={...React,useSyncExternalStore(){return !globalThis.fixtureDesktop;},useState(initial){stateIndex++;return React.useState(stateIndex===1?globalThis.fixturePage:stateIndex===2?globalThis.fixtureStatus:stateIndex===4?globalThis.fixtureKeyword:initial);}};
  const module={exports:{}};
  new Function('require','module','exports',built.outputFiles[0].text)(id=>{
    if(id==='react')return mockReact;
    if(id==='antd')return {...antd,Grid:{...antd.Grid,useBreakpoint:()=>({md:globalThis.fixtureDesktop})}};
    if(id==='react-router-dom')return {Link:({to,children,...props})=>React.createElement('a',{...props,href:to},children)};
    if(id==='@tanstack/react-query')return {useQuery(options){if(options.queryKey[0]==='operations'){globalThis.fixtureParams=options.queryKey[2];return globalThis.fixtureQuery;}return {data:[],isPending:false,isError:false,isFetching:false};}};
    return req(id);
  },module,module.exports);
  const line={id:'l1',product:{id:'p1',name:'Dầu DO',code:'DO',uom:'L'},warehouse:{id:'w1',name:'Kho K01'},activeActualQty:'10000.123456'};
  const row={id:'r1',reservationNo:'GH-01',status:'ACTIVE',activeQty:'10000.123456',customer:{id:'c1',name:'Khách A'},lines:[line]};
  function render(options={}){
    stateIndex=0;globalThis.fixtureDesktop=options.desktop??false;globalThis.fixturePage=options.page??1;globalThis.fixtureStatus=options.status;globalThis.fixtureKeyword=options.keyword;globalThis.fixtureCanManage=options.canManage??true;
    globalThis.fixtureQuery={data:{items:[options.row??row],total:options.total??1,page:1,pageSize:20},isPending:false,isError:false,isFetching:false,dataUpdatedAt:1792454400000,refetch(){},...options.query};
    return renderToStaticMarkup(React.createElement(module.exports.WarehouseReservationPage));
  }
  let count=0;function check(name,fn){fn();count++;console.log('PASS '+name);}
  check('desktop uses shared grid and compact toolbar',()=>{const html=render({desktop:true});assert.match(html,/<table/);assert.match(html,/data-grid/);assert.doesNotMatch(html,/page-shell-heading/);assert.match(html,/Giải phóng/);});
  check('mobile common rows preserve product, warehouse, quantity and footer tools',()=>{const html=render();assert.match(html,/<article/);assert.match(html,/mobile-list-row/);assert.doesNotMatch(html,/<table|reservation-card/);assert.match(html,/Dầu DO/);assert.match(html,/Kho K01/);assert.match(html,/10\.000,123456/);assert.match(html,/Mở tìm kiếm/);assert.match(html,/Mở bộ lọc/);assert.match(html,/Toàn bộ: 1/);assert.match(html,/Thông tin và thao tác phiếu GH-01/);});
  check('sales-linked hold offers order link rather than release',()=>{const html=render({desktop:true,row:{...row,salesOrder:{id:'so1',orderNo:'DB-01'}}});assert.match(html,/href="\/sales\/orders\/so1"/);assert.doesNotMatch(html,/Giải phóng/);});
  check('withdrawal-linked hold has no direct release action',()=>{const html=render({desktop:true,row:{...row,lines:[{...line,withdrawalRequestLineId:'wl1'}]}});assert.match(html,/Theo phiếu rút/);assert.doesNotMatch(html,/Giải phóng/);});
  check('read-only user sees neither create nor release controls',()=>{const html=render({canManage:false});assert.doesNotMatch(html,/Tạo giữ hàng/);assert.doesNotMatch(html,/Giải phóng/);assert.match(html,/GH-01/);});
  check('server receives page, applied search and status',()=>{const html=render({page:6,total:201,status:'ACTIVE',keyword:'Khách A'});assert.deepEqual(globalThis.fixtureParams,{page:6,pageSize:20,status:'ACTIVE',keyword:'Khách A'});assert.match(html,/Kết quả: 201/);assert.match(html,/Điều kiện đang áp dụng/);assert.match(html,/reservation-pagination/);});
  check('request failure is distinct from successful empty results',()=>{const html=render({query:{data:undefined,isError:true}});assert.match(html,/Không tải được danh sách giữ hàng/);assert.doesNotMatch(html,/Chưa có phiếu giữ hàng/);assert.doesNotMatch(html,/<article/);});
  check('refresh failure labels retained rows as stale',()=>{const html=render({query:{isError:true}});assert.match(html,/đang hiển thị lần tải trước/);assert.match(html,/GH-01/);});
  console.log(`Completed ${count} fixture render checks; not a browser layout or permission integration test.`);
}
main().catch(error=>{console.error(error);process.exitCode=1;});
