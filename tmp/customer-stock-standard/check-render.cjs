const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const root = 'D:/code/tpoil/frontend';
const frontendRequire = createRequire(path.join(root,'package.json'));
const esbuild = frontendRequire('esbuild');
const React = frontendRequire('react');
const antd = frontendRequire('antd');
const {renderToStaticMarkup} = frontendRequire('react-dom/server');
const filename = path.join(root,'src/features/sales/page/CustomerStockPage.tsx');

async function main() {
  const built = await esbuild.build({
    stdin: {contents:fs.readFileSync(filename,'utf8'), resolveDir:path.dirname(filename), loader:'tsx'},
    bundle:true, platform:'node',format:'cjs',packages:'external',write:false,
    plugins:[{name:'read-only-render-fixtures',setup(build){
      build.onResolve({filter:/^(\.\.\/hooks|\.\.\/\.\.\/products\/hooks)$/},args=>({path:args.path,namespace:'fixture'}));
      build.onResolve({filter:/\/PartySelect$/},()=>({path:'party-select',namespace:'fixture'}));
      build.onResolve({filter:/^\.\/MobilePageFooter$/},()=>({path:'mobile-footer',namespace:'fixture'}));
      build.onLoad({filter:/.*/,namespace:'fixture'},args=>({contents:args.path==='../hooks'
        ? 'export function useCustomerStock(){return globalThis.__stockQuery;}'
        : args.path==='mobile-footer' ? 'export function MobilePageFooter({children}){return children;}'
        : args.path==='party-select'
          ? 'import React from "react"; import {Select} from "antd"; export function PartySelect(props){const {partyRole,...rest}=props;return React.createElement(Select,rest);}'
          : 'export function useProductSelect(){return {data:[],isFetching:false,isError:false,refetch(){}};}',loader:'js',resolveDir:root}));
      build.onLoad({filter:/\.css$/},()=>({contents:'',loader:'js'}));
    }}],
  });
  const module = {exports:{}};
  const fakeReact = {...React, useSyncExternalStore(){return !globalThis.__stockDesktop;}, useState(initial){
    if(initial==='summary')return React.useState(globalThis.__stockTab);
    if(initial&&typeof initial==='object'&&initial.summary===1&&initial.details===1)return React.useState(globalThis.__stockPages);
    return React.useState(initial);
  }};
  const requireForPage = id => {
    if(id==='react') return fakeReact;
    if(id==='antd')return {...antd,Popover:(props)=>globalThis.__stockExpandDetails&&props.title==='Chi tiết hàng của khách'?React.createElement(React.Fragment,null,props.children,props.content):React.createElement(antd.Popover,props),Grid:{...antd.Grid,useBreakpoint:()=>({md:globalThis.__stockDesktop})}};
    if(id==='react-router-dom')return {Link:({to,children,...props})=>React.createElement('a',{...props,href:to},children)};
    return frontendRequire(id);
  };
  new Function('require','module','exports',built.outputFiles[0].text)(requireForPage,module,module.exports);
  const Page=module.exports.default;
  const row={customer:{id:'c1',code:'KH01',name:'Khách thử nghiệm'},product:{id:'p1',code:'DO',name:'Dầu DO',uom:'L'},totalQty:'10000',issuedQty:'1000',heldQty:'2000',remainingQty:'6500',lotOrders:2};
  const detail={...row,salesOrderId:'so1',salesOrderLineId:'line1',orderNo:'DL-001',orderDate:'2026-10-20',warehouse:{id:'w1',name:'Kho K01'},adjustedQty:'500'};
  const data={summary:[row],details:[detail]};
  const render=(options={})=>{
    globalThis.__stockDesktop=options.desktop??false;
    globalThis.__stockExpandDetails=options.expandDetails??false;
    globalThis.__stockTab=options.tab??'summary';
    globalThis.__stockPages=options.pages??{summary:1,details:1};
    globalThis.__stockQuery={data:options.data??data,isPending:false,isError:false,isFetching:false,dataUpdatedAt:1792454400000,refetch(){},...options.query};
    return renderToStaticMarkup(React.createElement(Page));
  };
  let checks=0;
  function check(name,fn){fn();checks++;console.log('PASS '+name);}
  check('desktop summary uses shared header/grid and quantity units',()=>{
    const html=render({desktop:true});
    assert.doesNotMatch(html,/page-shell-heading/);assert.match(html,/data-grid customer-stock-grid/);assert.match(html,/<table/);assert.match(html,/customer-stock-unit/);assert.match(html,/Khách thử nghiệm/);
  });
  check('mobile summary uses common list and retains all balances in details',()=>{
    const html=render({expandDetails:true});assert.match(html,/<article/);assert.match(html,/mobile-list-row/);assert.doesNotMatch(html,/<table|customer-stock-card/);assert.match(html,/Tổng đặt/);assert.match(html,/Đang giữ cho phiếu rút/);assert.match(html,/Số đơn lô/);assert.match(html,/Còn có thể rút/);assert.match(html,/Mở bộ lọc/);assert.match(html,/Toàn bộ: 1/);
  });
  check('mobile detail links to source order and shows adjustment/warehouse',()=>{
    const html=render({tab:'details',expandDetails:true});assert.match(html,/href="\/sales\/orders\/so1"/);assert.match(html,/DL-001/);assert.match(html,/Điều chỉnh/);assert.match(html,/Kho K01/);
  });
  check('desktop detail renders order links and detail grid',()=>{
    const html=render({desktop:true,tab:'details'});assert.match(html,/<table/);assert.match(html,/href="\/sales\/orders\/so1"/);assert.match(html,/Điều chỉnh/);
  });
  check('initial loading is distinct from empty and error',()=>{
    const html=render({query:{data:undefined,isPending:true,isFetching:true}});assert.match(html,/aria-label="Đang tải tồn kho thương mại"/);assert.doesNotMatch(html,/Chưa có tồn thương mại/);assert.doesNotMatch(html,/Không tải được tồn kho/);
  });
  check('failed initial request never claims there is no stock',()=>{
    const html=render({query:{data:undefined,isError:true}});assert.match(html,/Không tải được tồn kho thương mại/);assert.match(html,/Thử lại/);assert.doesNotMatch(html,/Chưa có tồn thương mại/);assert.doesNotMatch(html,/customer-stock-card-heading/);
  });
  check('failed refresh preserves data with explicit stale warning',()=>{
    const html=render({query:{isError:true}});assert.match(html,/Chưa làm mới được dữ liệu/);assert.match(html,/lần tải thành công trước/);assert.match(html,/Khách thử nghiệm/);
  });
  check('successful empty response shows only valid empty state',()=>{
    const html=render({data:{summary:[],details:[]}});assert.match(html,/Chưa có tồn thương mại từ đơn lô đã duyệt/);assert.doesNotMatch(html,/Không tải được tồn kho/);
  });
  const many={summary:Array.from({length:25},(_,i)=>({...row,customer:{...row.customer,id:'c'+i,name:'FixtureCustomer-'+String(i+1).padStart(2,'0')}})),details:[]};
  check('mobile first page shows 20 entries and pagination',()=>{
    const html=render({data:many});assert.equal((html.match(/<article/g)||[]).length,20);assert.match(html,/FixtureCustomer-20/);assert.doesNotMatch(html,/FixtureCustomer-21/);assert.match(html,/customer-stock-pagination/);
  });
  check('second page displays remaining five entries',()=>{
    const html=render({data:many,pages:{summary:2,details:1}});assert.equal((html.match(/<article/g)||[]).length,5);assert.match(html,/FixtureCustomer-25/);assert.doesNotMatch(html,/FixtureCustomer-01/);
  });
  check('refresh reducing row count clamps page to available data',()=>{
    const html=render({pages:{summary:4,details:1}});assert.match(html,/Khách thử nghiệm/);assert.doesNotMatch(html,/Chưa có tồn thương mại/);
  });
  await esbuild.transform(fs.readFileSync(path.join(root,'src/features/sales/customer-stock.css'),'utf8'),{loader:'css'});
  console.log('PASS scoped CSS parses');
  console.log(`Completed ${checks} render checks plus CSS parsing. Uses fixture queries and breakpoint values; not a browser layout test.`);
}
main().catch(e=>{console.error(e);process.exitCode=1;});
