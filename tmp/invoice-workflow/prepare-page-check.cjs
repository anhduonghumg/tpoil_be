const fs=require('fs');
let s=fs.readFileSync('tmp/common-invoice-table/check-invoices.cjs','utf8');
s=s.replace('const stubs={', `const stubs={
 '../../../shared/authz/useCan':'export function useCan(){return {can(){return globalThis.fixture.canIssue!==false}}}',
 '../ui/BulkInvoiceIssueModal':'export function BulkInvoiceIssueModal(){return null}',`);
s=s.replace("i===2?fixture.tab:i===5?fixture.page:initial", "initial==='ALL'?fixture.tab:initial===1?fixture.page:initial");
s=s.replace(' console.log(`Completed', `
 await check('selecting documents opens the batch with original document identities',()=>{
   const owner=session({tab:'UNISSUED'});let tree=owner.render(),t=table(tree);
   t.props.rowSelection.onChange([source.id]);tree=owner.render();t=table(tree);
   assert.deepEqual(t.props.rowSelection.selectedRowKeys,[source.id]);
   const button=walk(tree,e=>e.type===antd.Button&&React.Children.toArray(e.props.children).join('').includes('Xuất hàng loạt'));
   assert.equal(button.props.disabled,false);button.props.onClick();tree=owner.render();
   const batch=walk(tree,e=>e.type?.name==='BulkInvoiceIssueModal');assert.equal(batch.props.rows[0],source);
 });
 await check('read-only invoice users cannot select or publish sources from the page',()=>{
   const owner=session({tab:'UNISSUED'});fixture.canIssue=false;const t=table(owner.render());
   assert.equal(t.props.rowSelection,undefined);assert.equal(t.props.columns.find(c=>c.key==='actions').render(undefined,source).props.disabled,true);
 });
 console.log(\x60Completed`);
fs.writeFileSync('tmp/invoice-workflow/check-page.cjs',s);
