const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const root = path.resolve(__dirname, '../../frontend/src');
const cache = new Map();
function source(file) {
  if (!cache.has(file)) cache.set(file, ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX));
  return cache.get(file);
}
function resolveFile(file, rel) {
  const base = path.resolve(path.dirname(file), rel);
  return [base, ...['.tsx','.ts','.jsx','.js','/index.tsx','/index.ts'].map(s=>base+s)].find(p=>fs.existsSync(p)&&fs.statSync(p).isFile());
}
function findDefinition(file, name, seen = new Set()) {
  const key = file+':'+name;
  if (seen.has(key)) return null;
  seen.add(key);
  const s = source(file);
  for(const n of s.statements) {
    if (ts.isFunctionDeclaration(n) && (n.name?.text===name || (name==='default' && n.modifiers?.some(m=>m.kind===ts.SyntaxKind.DefaultKeyword)))) return {file,s,node:n};
    if(ts.isVariableStatement(n)) for(const d of n.declarationList.declarations) if(d.name.getText(s)===name) return {file,s,node:d};
    if(ts.isExportAssignment(n)&&name==='default'&&ts.isIdentifier(n.expression)) return findDefinition(file,n.expression.text,seen);
    if(ts.isExportDeclaration(n)&&n.moduleSpecifier&&n.exportClause&&ts.isNamedExports(n.exportClause)) {
      const e=n.exportClause.elements.find(e=>e.name.text===name);
      if(e) return findDefinition(resolveFile(file,n.moduleSpecifier.text),e.propertyName?.text||e.name.text,seen);
    }
  }
  return null;
}
const routerFile=path.join(root,'app/router.tsx');
const router=source(routerFile);
const imports=new Map();
for(const n of router.statements.filter(ts.isImportDeclaration)) {
  const f=resolveFile(routerFile,n.moduleSpecifier.text);
  if(!f)continue;
  if(n.importClause?.name)imports.set(n.importClause.name.text,{file:f,name:'default'});
  if(n.importClause?.namedBindings&&ts.isNamedImports(n.importClause.namedBindings)) for(const e of n.importClause.namedBindings.elements)imports.set(e.name.text,{file:f,name:e.propertyName?.text||e.name.text});
}
const excluded=new Set(['RouteGuard','RequireAnonymous','PrivateShell','AppLayout','ContractsModuleLayout','Navigate']);
const routes=[];
function walk(n,parentPath='') {
  let current=parentPath;
  if(ts.isObjectLiteralExpression(n)) {
    const property = key=>n.properties.find(p=>ts.isPropertyAssignment(p)&&p.name.getText(router)===key);
    const p=property('path');
    if(p&&ts.isStringLiteral(p.initializer)) current=p.initializer.text.startsWith('/')?p.initializer.text:parentPath.replace(/\/$/,'')+'/'+p.initializer.text;
    const element=property('element');
    const isIndex=property('index');
    if(element&&(p||isIndex)) {
      const components=[];
      function jsx(v){if(ts.isJsxSelfClosingElement(v)||ts.isJsxOpeningElement(v)){const name=v.tagName.getText(router);if(imports.has(name)&&!excluded.has(name))components.push(name);}ts.forEachChild(v,jsx);}
      jsx(element.initializer);
      for(const component of new Set(components)) routes.push({route:current||'/',component});
    }
  }
  ts.forEachChild(n,c=>walk(c,current));
}
walk(router);
const pages=[];
for(const component of new Set(routes.map(r=>r.component))) {
  const imp=imports.get(component);
  const def=findDefinition(imp.file,imp.name);
  if(!def){pages.push({component,routes:routes.filter(r=>r.component===component).map(r=>r.route),unresolved:imp});continue;}
  const text=def.node.getText(def.s);
  const tags=[...new Set([...text.matchAll(/<([A-Z][A-Za-z0-9.]*)\b/g)].map(m=>m[1]))];
  pages.push({component,routes:routes.filter(r=>r.component===component).map(r=>r.route),file:path.relative(root,def.file).replaceAll('\\','/'),line:def.s.getLineAndCharacterOfPosition(def.node.getStart()).line+1,tags,classes:[...new Set([...text.matchAll(/className=["']([^"']+)/g)].map(m=>m[1]))],widths:[...new Set([...text.matchAll(/(?:width|scroll)=\{([^\n}]+)/g)].map(m=>m[0]))],titleLines:text.split('\n').filter(l=>/title=|<Title|<Typography.Title|<PageHeader|<WorkflowPageHeader|<RoadListPage|<MasterListPage|<FilterButton|className=/.test(l)).map(l=>l.trim()).slice(0,16)});
}
fs.writeFileSync(path.join(__dirname,'ui-standard-review.json'),JSON.stringify(pages,null,2));
for(const p of pages)console.log([p.component,p.routes.join(' ; '),p.tags?.filter(t=>/Header|ListPage|Panel|Table|Filter|Toolbar|Dashboard|PageTitle|Matrix/.test(t)).join(','),p.classes?.filter(c=>/page|toolbar/.test(c)).slice(-3).join(',')].join(' | '));
