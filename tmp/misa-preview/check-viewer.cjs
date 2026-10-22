const fs=require('fs'),assert=require('assert/strict'),{createRequire}=require('module');
const root='D:/code/tpoil/frontend',req=createRequire(root+'/package.json'),React=req('react'),antd=req('antd'),esbuild=req('esbuild');
let owner;
const hooks={...React,useState(init){const i=owner.index++,o=owner;if(!(i in o.slots))o.slots[i]=init;return [o.slots[i],v=>o.slots[i]=v]},useRef(init){const i=owner.index++;if(!(i in owner.slots))owner.slots[i]={current:init};return owner.slots[i]}};
const invoice={invoiceDate:'2026-10-22',buyerName:'Buyer',subtotal:'100',discountTotal:'0',grandTotal:'100',taxTotal:'0',lines:[]};
async function main(){
 const result=await esbuild.build({entryPoints:[root+'/src/features/sales/ui/IssueInvoiceModal.tsx'],bundle:true,packages:'external',platform:'node',format:'cjs',write:false,plugins:[{name:'fixture',setup(b){b.onResolve({filter:/^\.\.\/hooks$/},()=>({path:'hooks',namespace:'fixture'}));b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'export const useMisaSettings=()=>({});',loader:'js'}));b.onLoad({filter:/\.css$/},()=>({contents:'',loader:'js'}))}}]});
 const m={exports:{}};new Function('require','module','exports',result.outputFiles[0].text)(id=>id==='react'?hooks:req(id),m,m.exports);
 function mount(props){const o={slots:[],index:0};return ()=>{owner=o;o.index=0;return m.exports.IssueInvoiceModal({open:true,invoice,onCancel(){},onConfirm(){throw Error('Must never publish')},...props})}}
 function button(tree){const footer=tree.props.footer(null,{OkBtn:()=>null,CancelBtn:()=>null});return React.Children.toArray(footer.props.children).find(el=>el.type===antd.Button)}
 let clicks=0,loadResolve,viewer={opener:{},document:{title:'',body:{textContent:''}},closed:false,location:{replace(url){this.url=url}},close(){this.closed=true}};
 global.window={open(){clicks++;return viewer}};
 const render=mount({loadMisaPreview:()=>new Promise(resolve=>{loadResolve=resolve})});
 const first=button(render());first.props.onClick();assert.equal(clicks,1);assert.equal(viewer.opener,null);assert.equal(viewer.document.body.textContent,'Đang lấy bản PDF từ MISA…');assert.equal(render().props.okButtonProps.disabled,true);
 button(render()).props.onClick();assert.equal(clicks,1);loadResolve({url:'https://download.meinvoice.vn/preview.pdf'});await new Promise(setImmediate);assert.equal(viewer.location.url,'https://download.meinvoice.vn/preview.pdf');assert.equal(render().props.okButtonProps.disabled,false);console.log('PASS opens tab before async API and prevents duplicate previews/publication while loading');
 viewer={...viewer,closed:false};const failed=mount({loadMisaPreview:async()=>{throw Error('MISA unavailable')}});button(failed()).props.onClick();await new Promise(setImmediate);assert.equal(viewer.closed,true);console.log('PASS closes placeholder on MISA failure');
 let called=false;global.window={open:()=>null};const blocked=mount({loadMisaPreview:async()=>{called=true}});button(blocked()).props.onClick();await new Promise(setImmediate);assert.equal(called,false);console.log('PASS blocked popup does not waste short-lived PDF request');
}
main().catch(err=>{console.error(err);process.exitCode=1});
