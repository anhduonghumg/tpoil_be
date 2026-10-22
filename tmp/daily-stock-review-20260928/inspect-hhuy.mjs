import fs from 'node:fs/promises';
import { FileBlob, SpreadsheetFile } from '@oai/artifact-tool';
const workbook = await SpreadsheetFile.importXlsx(await FileBlob.load('C:/Users/Duong/Downloads/N-X-T Thang HHUY T08-2026.xlsx'));
console.log((await workbook.inspect({kind:'sheet',include:'id,name',maxChars:2000})).ndjson);
for (const job of [
  {sheet:'E10',range:'F35:K41',image:'hhuy-summary.png'},
  {sheet:'Qua han',range:'A3:H19',image:'hhuy-fees.png'},
]) {
  const preview = await workbook.render({sheetName:job.sheet,range:job.range,scale:1,format:'png'});
  await fs.writeFile(new URL(job.image, import.meta.url),new Uint8Array(await preview.arrayBuffer()));
  console.log('rendered',job.image);
}
