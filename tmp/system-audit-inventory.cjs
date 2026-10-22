const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
const frontend = path.resolve(root, '../frontend');
function files(dir) {
  return fs.readdirSync(dir, {withFileTypes: true}).flatMap(e => e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]);
}
const front = files(path.join(frontend, 'src')).filter(p => /\.(tsx?|jsx?)$/.test(p));
const texts = front.map(p => ({file: path.relative(frontend, p), text: fs.readFileSync(p, 'utf8')}));
const byModule = {};
for (const row of texts.filter(r => r.file.split(path.sep)[1] === 'features')) {
  const module = row.file.split(path.sep)[2];
  const counts = byModule[module] ||= {files: 0, pageHeader: 0, tableFilter: 0, commonModal: 0, commonDrawer: 0, table: 0};
  counts.files++;
  for (const [key, regex] of Object.entries({pageHeader: /<PageHeader\b/, tableFilter: /<FilterButton\b/, commonModal: /<CommonModal\b/, commonDrawer: /<CommonDrawer\b/, table: /<Table\b/})) {
    if (regex.test(row.text)) counts[key]++;
  }
}
const controllers = [];
for (const filename of files(path.join(root, 'src')).filter(p => p.endsWith('.controller.ts'))) {
  const source = ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true);
  function decorators(node) {return (ts.canHaveDecorators(node) ? ts.getDecorators(node) || [] : []).map(d => d.expression.getText(source));}
  for (const node of source.statements.filter(ts.isClassDeclaration)) {
    const dec = decorators(node);
    if (!dec.some(d => d.startsWith('Controller('))) continue;
    const routes = node.members.filter(ts.isMethodDeclaration).map(m => ({name: m.name.getText(source), line: source.getLineAndCharacterOfPosition(m.getStart()).line + 1, decorators: decorators(m)})).filter(m => m.decorators.some(d => /^(Get|Post|Put|Patch|Delete|All)\(/.test(d)));
    controllers.push({file: path.relative(root, filename), name: node.name?.text, decorators: dec, routes});
  }
}
const inventory = {
  frontendFiles: texts.length,
  frontendTsFiles: texts.filter(r => /\.tsx?$/.test(r.file)).length,
  backendModules: fs.readdirSync(path.join(root, 'src/modules'), {withFileTypes:true}).filter(e=>e.isDirectory()).length,
  frontendModules: Object.keys(byModule).length,
  routeDefinitions: (fs.readFileSync(path.join(frontend, 'src/app/router.tsx'), 'utf8').match(/\bpath\s*:/g) || []).length,
  frontendConventionalTestFiles: front.filter(p=> /\.(test|spec)\./.test(p)).length,
  backendTestFiles: files(path.join(root, 'src')).filter(p => p.endsWith('.spec.ts')).length,
  byModule,
  controllersWithoutClassGuard: controllers.filter(c => !c.decorators.some(d=>d.startsWith('UseGuards('))).map(c=>({...c, routes:c.routes.filter(m=>!m.decorators.some(d=>d.startsWith('UseGuards(')))})).filter(c=>c.routes.length),
  controllerCount:controllers.length,
  endpointCount:controllers.reduce((sum,c)=>sum+c.routes.length,0),
};
fs.writeFileSync(path.join(__dirname, 'system-audit-inventory.json'), JSON.stringify(inventory, null, 2));
console.log(JSON.stringify({frontendFiles: inventory.frontendFiles, frontendTsFiles: inventory.frontendTsFiles, frontendModules:inventory.frontendModules, backendModules:inventory.backendModules, routeDefinitions:inventory.routeDefinitions, controllerCount:inventory.controllerCount, endpointCount:inventory.endpointCount, unguardedCandidates:inventory.controllersWithoutClassGuard.length, unguardedEndpointCandidates:inventory.controllersWithoutClassGuard.reduce((s,c)=>s+c.routes.length,0), sharedComponents:Object.values(byModule).reduce((a,b)=>{for(const k of ['pageHeader','tableFilter','commonModal','commonDrawer','table'])a[k]=(a[k]||0)+b[k];return a;},{}), moduleSummary:byModule}, null, 2));
