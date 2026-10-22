const fs=require('fs'),crypto=require('crypto');
const file='src/features/sales/ui/InvoiceBatchProgress.tsx',root='D:/code/tpoil/frontend',original=fs.readFileSync(root+'/'+file,'utf8');
let source=original.replace('import React from "react";', 'import React, { useEffect } from "react";');
source=source.replace('  return <details>','  const terminal = query.data?.filter(run => !active(run)).map(run => `${run.id}:${run.generation}:${run.status}`).join("|") ?? "";\n  useEffect(() => {\n    if (!terminal) return;\n    void client.invalidateQueries({ queryKey: ["salesInvoices", "list"] });\n    void client.invalidateQueries({ queryKey: ["salesInvoices", "unissued"] });\n  }, [terminal, client]);\n  return <details>');
source=source.replace('export function InvoiceBatchHistory({ onOpen }: { onOpen: (id: string) => void }) {', 'export function InvoiceBatchHistory({ onOpen }: { onOpen: (id: string) => void }) {\n  const client = useQueryClient();');
fs.writeFileSync(__dirname+'/'+file,source);
fs.writeFileSync(__dirname+'/fix-manifest.json',JSON.stringify([{file,hash:crypto.createHash('sha256').update(original).digest('hex')}]));
