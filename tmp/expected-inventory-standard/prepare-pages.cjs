const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ts = require('typescript');
const filename = 'D:/code/tpoil/frontend/src/features/operations/pages.tsx';
const original = fs.readFileSync(filename,'utf8');
const source = ts.createSourceFile(filename,original,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
const edits=[];
for(const node of source.statements) {
  if(ts.isVariableStatement(node)&&node.declarationList.declarations.some(d=>d.name.getText(source)==='ExpectedInventoryPage')) {
    edits.push({start:node.getStart(source),end:node.end,text:'export { ExpectedInventoryPage } from "./ExpectedInventoryPage";'});
  }
  if(ts.isImportDeclaration(node)&&['../products/api','../supplierLocations/ui/WarehouseSourceSelect'].includes(node.moduleSpecifier.text)) {
    edits.push({start:node.getStart(source),end:node.end,text:''});
  }
}
if(edits.length!==3)throw new Error('Expected one page and two now-unused imports; found '+edits.length);
let updated=original;
for(const e of edits.sort((a,b)=>b.start-a.start))updated=updated.slice(0,e.start)+e.text+updated.slice(e.end);
fs.writeFileSync(path.join(__dirname,'pages.before.tsx'),original);
fs.writeFileSync(path.join(__dirname,'pages.tsx'),updated);
const hash=crypto.createHash('sha256').update(original).digest('hex').toUpperCase();
fs.writeFileSync(path.join(__dirname,'pages.sha256'),hash);
console.log(JSON.stringify({sha256:hash,removedLines:original.split('\n').length-updated.split('\n').length}));
