const fs=require('fs'),crypto=require('crypto'),root='D:/code/tpoil/frontend',stage=__dirname;
const edits={
 'src/features/sales/types.ts': s=>s.replace('export type InvoiceChangeLine = { key: string; description: string;', 'export type InvoiceChangeLine = { key: string; description: string; uom?: string;'),
 'src/features/sales/page/InvoiceChangeReviewPage.tsx': s=>s.replace('return `${format(before[field])} → ${after ? format(after[field]) : "Bỏ dòng"}`;', 'return `${format(before[field])} → ${after ? format(after[field]) : "Bỏ dòng"}${field === "qty" && before.uom ? ` ${before.uom}` : ""}`;'),
 'src/features/sales/ui/InvoiceIssueWorkspace.tsx': s=>s.replace('    try {\n      const id = draftId ?? (await create.mutateAsync(review.source)).id;', '    let id = draftId;\n    try {\n      id = id ?? (await create.mutateAsync(review.source)).id;').replace('    } catch (err) { setError(extractApiError(err).message); }\n    finally { inFlight.current = false; }', '    } catch (err) { setError(`${extractApiError(err).message}${id ? " Hóa đơn đã được lưu. Có thể thử lại đúng bản này; nếu cần sửa nội dung, đóng hộp và kiểm tra tại Xuất nháp/Xuất HĐ lỗi." : ""}`); }\n    finally { inFlight.current = false; }'),
};
const manifest=[];
for(const [file,fn] of Object.entries(edits)){const original=fs.readFileSync(root+'/'+file,'utf8');const updated=fn(original);if(updated===original)throw Error('Missing replacement: '+file);fs.writeFileSync(stage+'/'+file,updated);manifest.push({file,hash:crypto.createHash('sha256').update(original).digest('hex')});}
fs.writeFileSync(stage+'/fix-manifest.json',JSON.stringify(manifest));
