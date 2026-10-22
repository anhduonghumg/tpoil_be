const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {createRequire}=require('node:module'),root='D:/code/tpoil/frontend',req=createRequire(root+'/package.json');
const React=req('react'),antd=req('antd'),esbuild=req('esbuild'),dayjs=req('dayjs'),{renderToStaticMarkup}=req('react-dom/server');
async function main(){
 const file=root+'/src/features/sales/ui/RetailMobileEntry.tsx';
 const built=await esbuild.build({stdin:{contents:fs.readFileSync(file,'utf8'),resolveDir:path.dirname(file),loader:'tsx'},bundle:true,packages:'external',platform:'node',format:'cjs',write:false,plugins:[{name:'fixture',setup(b){
 b.onResolve({filter:/\/MobilePageFooter$/},()=>({path:'footer',namespace:'fixture'}));b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'export function MobilePageFooter({children}){return children}',loader:'js'}));
 b.onLoad({filter:/\.css$/},()=>({contents:'',loader:'js'}));}}]});
 const module={exports:{}};new Function('require','module','exports',built.outputFiles[0].text)(req,module,module.exports);
 const Page=module.exports.RetailMobileEntry,noop=()=>{};
 const line={key:'l1',productId:'p1',productCode:'DO',warehouseId:'w1',quantity:100,unitPrice:20000,supplySource:'TP'};
 const order={key:'o1',customerPartyId:'c1',customerCode:'KH01',orderDate:dayjs('2026-10-21'),orderKind:'SINGLE',plate:'29C-12345',driver:'Lái xe A',lines:[line],save:{kind:'PENDING'}};
 function render(orders,options={}){return renderToStaticMarkup(React.createElement(Page,{orders,busy:false,parsing:false,text:'',onTextChange:noop,onParse:noop,useAi:true,onUseAiChange:noop,regionControl:React.createElement(antd.Select,{size:'small',value:'VUNG_I',options:[{value:'VUNG_I',label:'Vùng I'}]}),renderField:(key)=>React.createElement(antd.Input,{size:'small','aria-label':key}),totalOf:()=>2000000,onAdd:noop,onAddLine:noop,onRemoveLine:noop,onRemove:noop,onSave:noop,...options}));}
 let count=0;function check(name,fn){fn();count++;console.log('PASS '+name)}
 check('empty entry provides manual add and safe disabled save',()=>{const html=render([]);assert.match(html,/Thêm đơn lẻ/);assert.match(html,/Dán tin nhắn/);assert.match(html,/disabled=""[^>]*>[\s\S]*?Lưu đơn/);assert.doesNotMatch(html,/<table/)});
 check('vertical order editor includes required fields and footer amount',()=>{const html=render([order]);for(const label of ['Khách hàng','Ngày đặt','Loại đơn','Biển số xe','Lái xe','Vùng giá','Mặt hàng','Kho nhận','Số lượng','Đơn giá','Nguồn hàng','Lưu đơn'])assert.ok(html.includes(label),label);assert.match(html,/2\.000\.000/);assert.match(html,/retail-mobile-footer-actions/);assert.doesNotMatch(html,/<table/)});
 check('failed save visibly retains error and retry controls',()=>{const html=render([{...order,save:{kind:'FAILED',message:'Không thể kết nối'}}]);assert.match(html,/Không thể kết nối/);assert.match(html,/Lưu đơn/);assert.match(html,/Chưa lưu|Lưu chưa thành công/)});
 check('saved order shows reference and business warnings',()=>{const html=render([{...order,save:{kind:'SAVED',orderId:'s1',orderNo:'DB-001',violations:['Thiếu tồn'],warnings:['Giá tạm']}}]);assert.match(html,/DB-001/);assert.match(html,/Thiếu tồn/);assert.match(html,/Giá tạm/);assert.match(html,/Dọn đơn đã lưu/)});
 console.log(`Completed ${count} editor fixture render checks; not a browser layout test.`);
}
main().catch(error=>{console.error(error);process.exitCode=1});
