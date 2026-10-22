const fs=require('fs'),path=require('path'),crypto=require('crypto');
const root='D:/code/tpoil/frontend',out=__dirname,file='src/features/sales/page/SalesInvoicesPage.tsx',dest=path.join(root,file);
const before=fs.readFileSync(dest),text=before.toString('utf8');
if(!text.includes('FileAddOutlined')||!text.includes('icon={<FileAddOutlined />}'))throw Error('Expected invoice action icon not found');
const next=text.replace('FileAddOutlined, FileTextOutlined, FilterOutlined','ExportOutlined, FileTextOutlined, FilterOutlined').replace('icon={<FileAddOutlined />}','icon={<ExportOutlined />}');
const target=path.join(out,file);fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,next);
fs.writeFileSync(path.join(out,'manifest.json'),JSON.stringify([{file,hash:crypto.createHash('sha256').update(before).digest('hex')}],null,2));
console.log('Staged invoice export icon');
