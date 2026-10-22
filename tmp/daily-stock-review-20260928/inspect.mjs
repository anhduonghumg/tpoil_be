import fs from 'node:fs/promises';
import { FileBlob, SpreadsheetFile } from '@oai/artifact-tool';
const jobs = [
  { path: 'C:/Users/Duong/Downloads/TP 27-9-2026.xlsx', sheet:'report_BC_14', range:'C1:Q7', image:'tp-header.png' },
  { path: 'C:/Users/Duong/Downloads/HGK thiên phúc.xlsx', sheet:'E10', range:'A1:M8', image:'hgk-header.png' },
];
for (const job of jobs) {
  const workbook = await SpreadsheetFile.importXlsx(await FileBlob.load(job.path));
  console.log((await workbook.inspect({kind:'sheet',include:'id,name',maxChars:1500})).ndjson);
  const preview = await workbook.render({sheetName:job.sheet,range:job.range,scale:1,format:'png'});
  await fs.writeFile(new URL(job.image, import.meta.url),new Uint8Array(await preview.arrayBuffer()));
  console.log('rendered',job.image);
}
