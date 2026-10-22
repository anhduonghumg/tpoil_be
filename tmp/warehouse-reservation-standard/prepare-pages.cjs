const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ts = require('typescript');
const filename = 'D:/code/tpoil/frontend/src/features/operations/pages.tsx';
const original = fs.readFileSync(filename,'utf8');
const source = ts.createSourceFile(filename,original,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
const edits=[];
for(const node of source.statements) {
  if(ts.isVariableStatement(node)&&node.declarationList.declarations.some(d=>d.name.getText(source)==='WarehouseReservationPage'))
    edits.push({start:node.getStart(source),end:node.end,text:'export { WarehouseReservationPage } from "./WarehouseReservationPage";'});
  if(ts.isImportDeclaration(node)&&['@tanstack/react-query','../supplierLocations/api'].includes(node.moduleSpecifier.text))
    edits.push({start:node.getStart(source),end:node.end,text:''});
}
if(edits.length!==3)throw new Error('Unexpected page layout: '+edits.length);
let updated=original;
for(const e of edits.sort((a,b)=>b.start-a.start))updated=updated.slice(0,e.start)+e.text+updated.slice(e.end);
fs.writeFileSync(path.join(__dirname,'pages.before.tsx'),original);
fs.writeFileSync(path.join(__dirname,'pages.tsx'),updated);
console.log(JSON.stringify({sha256:crypto.createHash('sha256').update(original).digest('hex').toUpperCase(),removedLines:original.split('\n').length-updated.split('\n').length}));
