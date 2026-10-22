const fs=require('fs'),path=require('path'),crypto=require('crypto');
const root='D:/code/tpoil/frontend',out=__dirname,file='src/features/sales/page/SalesInvoicesPage.tsx',dest=path.join(root,file),before=fs.readFileSync(dest),text=before.toString('utf8');
if(!text.includes('ExportOutlined')||!text.includes('icon={<ExportOutlined />}'))throw Error('Expected export icon not found');
const next=text.replace('ExportOutlined, FileTextOutlined, FilterOutlined','FileTextOutlined, FilterOutlined').replace('icon={<ExportOutlined />}','icon={<FileTextOutlined />}');
const target=path.join(out,file);fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,next);fs.writeFileSync(path.join(out,'manifest-filetext.json'),JSON.stringify([{file,hash:crypto.createHash('sha256').update(before).digest('hex')}],null,2));console.log('Staged invoice document icon');
