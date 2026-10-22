const fs=require('fs'),assert=require('assert/strict'),{createRequire}=require('module');
const root='D:/code/tpoil/frontend',req=createRequire(root+'/package.json'),esbuild=req('esbuild');
function readModule(file,globals=globalThis){const code=esbuild.transformSync(fs.readFileSync(root+'/'+file,'utf8'),{loader:'ts',format:'cjs'}).code,m={exports:{}};new Function('module','exports','globalThis',code)(m,m.exports,globals);return m.exports}
const uuid=readModule('src/features/sales/invoice-request-id.ts',{crypto:{getRandomValues(bytes){bytes.forEach((_,i)=>bytes[i]=(i*17)%256);return bytes}}}).invoiceRequestId();
assert.match(uuid,/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
console.log('PASS invoice request id works on LAN HTTP without crypto.randomUUID');
const {notificationPath}=readModule('src/features/notifications/notification-navigation.ts');
for(const eventType of ['sales.invoice.accounting_changed','sales.invoice.accounting_reviewed']){
 assert.equal(notificationPath({entityType:'SALES_INVOICE',entityId:'invoice-id',eventType}),'/sales/invoice-changes/invoice-id');
}
assert.equal(notificationPath({entityType:'SALES_INVOICE',entityId:'invoice-id',eventType:'sales.invoice.issued'}),'/sales/invoices');
console.log('PASS accounting notifications open the comparison page and normal invoice navigation stays intact');
