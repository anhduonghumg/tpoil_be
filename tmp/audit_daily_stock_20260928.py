import sys, json, re
from collections import Counter, defaultdict
import openpyxl
sys.stdout.reconfigure(encoding='utf-8')
paths=['C:/Users/Duong/Downloads/TP 27-9-2026.xlsx','C:/Users/Duong/Downloads/HGK thiên phúc.xlsx']
for path in paths:
    f=openpyxl.load_workbook(path,data_only=False)
    v=openpyxl.load_workbook(path,data_only=True)
    print('FILE',path)
    for s in v:
        print('SHEET',s.title,'MERGES',str(s.merged_cells),'DATES',[(c.coordinate,c.value,c.number_format,c.data_type) for row in list(s.rows)[:5] for c in row if c.column<5])
        errors=[(c.coordinate,c.value) for row in s for c in row if c.data_type=='e']
        print('ERRORS',errors)
        if s.title=='report_BC_14':
            for col in ['J','K','L','M','N','O','P','Q']:
                cells=[s[f'{col}{i}'].value for i in range(3,44)]
                print('TOTAL',col,sum(float(x) for x in cells if x not in (None,'')), 'SOURCE',repr(s[f'{col}44'].value),'TYPE',s[f'{col}44'].data_type)
            print('UNIQUE_RECEIPTS',len(set(s[f'C{i}'].value for i in range(3,44))))
            print('DUPLICATE_PLATES',[(k,n) for k,n in Counter(re.sub(r'[^A-Z0-9]','',str(s[f'I{i}'].value).upper()) for i in range(3,44)).items() if n>1])
        else:
            bydate=defaultdict(lambda: {'rows':0,'issued':0,'cancelled':0,'cancel_qty':0})
            total=0; cancelqty=0; cancelled=[]; odd=[]; mismatches=[]; last=float(s['G2'].value); seen=defaultdict(list)
            for i in range(3,s.max_row+1):
                vals={col:s[f'{col}{i}'].value for col in 'ABCDEFGHIJKLM'}
                qty=vals['J'] or 0
                if not isinstance(qty,(int,float)): odd.append((i,'non numeric J',qty));continue
                cancelled_row='hủy' in str(vals['M']).lower()
                if cancelled_row:
                    cancelled.append(i);cancelqty+=vals['L'] or 0
                    if qty: odd.append((i,'cancel with J',qty))
                if vals['L'] and not cancelled_row: odd.append((i,'L without cancel',vals['L'],vals['M']))
                total+=qty
                current=vals['K']
                expected=last-qty+(vals['G'] or 0)
                if isinstance(current,(int,float)):
                    if abs(current-expected)>0.0001: mismatches.append((i,last,qty,current,expected))
                    last=current
                key=str(vals['B']);bydate[key]['rows']+=1;bydate[key]['issued']+=qty
                if cancelled_row:bydate[key]['cancelled']+=1;bydate[key]['cancel_qty']+=vals['L'] or 0
                if vals['B'] and vals['E'] and qty:
                    seen[(str(vals['B']),str(vals['C']),re.sub(r'[^A-Z0-9]','',str(vals['E']).upper()),qty)].append(i)
            print('SUMMARY',json.dumps({'initial':s['G2'].value,'issued':total,'closing':last,'cancel_count':len(cancelled),'cancel_qty':cancelqty,'mismatches':mismatches,'odd':odd,'exact_repeat_candidates':[{'key':k,'rows':rs} for k,rs in seen.items() if len(rs)>1]},ensure_ascii=False))
            print('BYDATE',json.dumps(dict(bydate),ensure_ascii=False))
            print('FORMULA_SAMPLE',[(f[s.title][c].coordinate,f[s.title][c].value,s[c].value) for c in ['G2','K3','K4','K5','K100',f'K{s.max_row}'] if f[s.title][c].value is not None])
            print('EXTRA_TEXT',[(c.coordinate,c.value) for row in s for c in row if c.column in [4,7,12,13] and c.row>2 and c.value is not None][:60])
