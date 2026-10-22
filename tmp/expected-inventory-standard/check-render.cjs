const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {createRequire}=require('node:module');
const frontend='D:/code/tpoil/frontend';
const req=createRequire(path.join(frontend,'package.json'));
const React=req('react'),antd=req('antd'),esbuild=req('esbuild');
const {renderToStaticMarkup}=req('react-dom/server');
const file=path.join(frontend,'src/features/operations/ExpectedInventoryPage.tsx');
const stubs={
  './api':'export const operationsApi={expectedInventory(){},saveExpectedInventory(){}};',
  './hooks':'export const operationKeys={list:(resource,params)=>["operations",resource,params]};export function useOperationMutation(){return {isPending:false,mutateAsync:async()=>{}};}',
  '../products/api':'export const ProductsApi={select(){}};',
  '../supplierLocations/api':'export const SupplierLocationsApi={areas(){},list(){}};',
  '../supplierLocations/ui/WarehouseSourceSelect':'export function decodeWarehouseSource(){return undefined;}',
  '../../shared/lib/notification':'export const notify={success(){},error(){}};',
  '../../shared/lib/httpError':'export function extractApiError(){return {message:"fixture"};}',
  '../../shared/ui/CustomerSelect':'export function CustomerSelect(){return null;}',
  '../../shared/ui/MobilePageFooter':'export function MobilePageFooter({children}){return children;}',
  './MobilePageFooter':'export function MobilePageFooter({children}){return children;}',
  '../../shared/authz/PermissionGate':'export function PermissionGate({children}){return children;}',
};
async function main(){
  const built=await esbuild.build({stdin:{contents:fs.readFileSync(file,'utf8'),resolveDir:path.dirname(file),loader:'tsx'},bundle:true,packages:'external',platform:'node',format:'cjs',write:false,plugins:[{name:'fixtures',setup(build){
    build.onResolve({filter:/.*/},args=>Object.hasOwn(stubs,args.path)?{path:args.path,namespace:'fixture'}:undefined);
    build.onLoad({filter:/.*/,namespace:'fixture'},args=>({contents:stubs[args.path],loader:'js',resolveDir:frontend}));
    build.onLoad({filter:/\.css$/},()=>({contents:'',loader:'js'}));
  }}]});
  const mockReact={...React,useState(initial){return React.useState(initial===1?globalThis.fixturePage:initial===undefined?globalThis.fixtureStatus:initial===''?globalThis.fixtureKeyword:initial);}};
  const module={exports:{}};
  new Function('require','module','exports',built.outputFiles[0].text)(id=>{
    if(id==='react')return mockReact;
    if(id==='antd')return {...antd,Grid:{...antd.Grid,useBreakpoint:()=>({md:globalThis.fixtureDesktop})}};
    if(id==='@tanstack/react-query')return {useQuery(options){if(options.queryKey[0]==='expected-inventory')return {data:{areas:[],warehouses:[],products:[]},isPending:false,isError:false};globalThis.fixtureParams=options.queryKey[2];return globalThis.fixtureQuery;}};
    return req(id);
  },module,module.exports);
  const row={id:'e1',expectedNo:'EXP-MANUAL-ref',warehouseArea:{id:'a1',name:'Khu vực Nam'},supplierLocation:null,product:{id:'p1',code:'DO',name:'Dầu DO',uom:'L'},expectedQty:'10000.123456',receivedQty:'1000',expectedDate:'2026-10-21',status:'OPEN'};
  function render(options={}){
    globalThis.fixtureDesktop=options.desktop??false;globalThis.fixturePage=options.page??1;globalThis.fixtureStatus=options.status;globalThis.fixtureKeyword=options.keyword??'';
    globalThis.fixtureQuery={data:{items:[row],total:1,page:1,pageSize:20},isPending:false,isError:false,isFetching:false,dataUpdatedAt:1792454400000,refetch(){},...options.query};
    return renderToStaticMarkup(React.createElement(module.exports.ExpectedInventoryPage));
  }
  let count=0;function check(name,fn){fn();count++;console.log('PASS '+name);}
  check('desktop shared grid with compact toolbar and localized labels',()=>{const html=render({desktop:true});assert.match(html,/<table/);assert.match(html,/data-grid/);assert.match(html,/Nhập tay/);assert.match(html,/Chờ nhận/);assert.doesNotMatch(html,/page-shell-heading/);assert.doesNotMatch(html,/>MANUAL</);});
  check('mobile cards preserve unit, quantity precision and unknown warehouse',()=>{const html=render();assert.match(html,/<article/);assert.doesNotMatch(html,/<table/);assert.match(html,/10\.000,123456/);assert.match(html,/Chưa xác định kho/);assert.match(html,/expected-inventory-unit/);});
  check('known warehouse remains visible when its area is missing',()=>{const html=render({query:{data:{items:[{...row,warehouseArea:null,supplierLocation:{id:'w1',name:'Nghi Sơn'}}],total:1}}});assert.match(html,/Nghi Sơn/);assert.doesNotMatch(html,/Chưa xác định khu vực|Chưa xác định kho/);assert.match(html,/aria-label="Tạo hàng dự kiến"/);assert.doesNotMatch(html,/expected-inventory-card/);});
  check('page 6 and status are sent to server rather than filtering page 1',()=>{const html=render({page:6,status:'OPEN',query:{data:{items:[row],total:201,page:6,pageSize:20}}});assert.deepEqual(globalThis.fixtureParams,{page:6,pageSize:20,status:'OPEN'});assert.match(html,/Kết quả: 201/);assert.match(html,/expected-inventory-pagination/);});
  check('search is available on both layouts and sent with status to server',()=>{for(const desktop of [false,true]){const html=render({desktop,keyword:'Nghi Sơn',status:'OPEN',query:{data:{items:[],total:0}}});assert.match(html,desktop?/aria-label="Tìm hàng dự kiến"/:/aria-label="Mở tìm kiếm"/);if(!desktop){assert.match(html,/aria-label="Mở bộ lọc"/);assert.match(html,/Điều kiện đang áp dụng/);}assert.deepEqual(globalThis.fixtureParams,{page:1,pageSize:20,status:'OPEN',keyword:'Nghi Sơn'});assert.match(html,/Không có hàng dự kiến phù hợp từ khóa và bộ lọc/);}});
  check('initial failure does not claim there is no expected inventory',()=>{const html=render({query:{data:undefined,isError:true}});assert.match(html,/Không tải được hàng dự kiến/);assert.doesNotMatch(html,/Chưa có hàng dự kiến/);assert.doesNotMatch(html,/<article/);});
  check('failed refresh keeps rows with explicit stale warning',()=>{const html=render({query:{isError:true}});assert.match(html,/đang hiển thị lần tải trước/);assert.match(html,/Dầu DO/);});
  check('empty response and loading have different states',()=>{const empty=render({query:{data:{items:[],total:0}}});assert.match(empty,/Chưa có hàng dự kiến/);const loading=render({query:{data:undefined,isPending:true,isFetching:true}});assert.match(loading,/aria-label="Đang tải hàng dự kiến"/);assert.doesNotMatch(loading,/Chưa có hàng dự kiến/);});
  console.log(`Completed ${count} render checks with fixture API responses and breakpoints; not a browser layout test.`);
}
main().catch(error=>{console.error(error);process.exitCode=1;});
