import sys, collections, datetime, re
from decimal import Decimal, ROUND_HALF_UP
import openpyxl

sys.stdout.reconfigure(encoding='utf-8')
path = 'C:/Users/Duong/Downloads/N-X-T Thang HHUY T08-2026.xlsx'
f = openpyxl.load_workbook(path, data_only=False)
v = openpyxl.load_workbook(path, data_only=True)
def rnd(n):
    return int(Decimal(str(n)).quantize(Decimal('1'), rounding=ROUND_HALF_UP))
def val(s, c):
    return s[c].value or 0
for s in v:
    print('SHEET', s.title, s.max_row, s.max_column, 'hidden', s.sheet_state)
    print('ERRORS', [(c.coordinate,c.value) for row in s for c in row if c.data_type=='e'])
    print('COMMENTS', [(c.coordinate,c.comment.text) for row in f[s.title] for c in row if c.comment])
    print('HIDDEN_ROWS', [i for i,d in s.row_dimensions.items() if d.hidden])

x=v['XUAT HANG']; xf=f['XUAT HANG']
records=[r for r in range(5,x.max_row) if x.cell(r,1).value is not None]
print('TRANSACTIONS',len(records),'DATES',min(x.cell(r,2).value for r in records),max(x.cell(r,2).value for r in records))
print('HEADER', [(c.coordinate,c.value) for row in x.iter_rows(min_row=2,max_row=5) for c in row if c.value is not None])
print('DUPLICATE_RECEIPTS',[(k,n) for k,n in collections.Counter(x.cell(r,1).value for r in records).items() if n>1])
print('NOTES',[(r,x.cell(r,8).value) for r in records if x.cell(r,8).value])
for product in ['E10','DO','DO0001']:
    rows=[r for r in records if x.cell(r,3).value==product]
    print('PRODUCT',product,'rows',len(rows),'SUMS', {col:sum(val(x,f'{col}{r}') for r in rows) for col in ['D','E','G']})
    patterns=collections.Counter(re.sub(r'\d+(?=\*)','ROW',xf.cell(r,7).value or '') for r in rows)
    print('DETAIL_LOSS_FORMULAS',patterns)
    s=v[product]; sf=f[product]
    print('DATES',s['A5'].value,s['A14'].value,s['A24'].value,s['A35'].value)
    print('SUMMARY',[(c.coordinate,c.value,sf[c.coordinate].value) for row in s.iter_rows(min_row=36,max_row=44) for c in row if c.value is not None])
    for col in ['H','I']:
        print('ROUNDING',col,'SUM_DAILY',sum(val(s,f'{col}{r}') for r in range(5,36)),'MONTH',val(s,f'{col}36'))
    mismatch=[]
    for r in range(5,36):
        day=s.cell(r,1).value
        for target,source in [('F','D'),('G','E')]:
            expected=sum(val(x,f'{source}{i}') for i in rows if x.cell(i,2).value==day)
            if expected!=val(s,f'{target}{r}'):mismatch.append((r,target,expected,val(s,f'{target}{r}')))
        for end,inc,out in [('J','D','F'),('K','E','G')]:
            expected=val(s,f'{end}{r-1}')+val(s,f'{inc}{r}')-val(s,f'{out}{r}')
            if abs(expected-val(s,f'{end}{r}'))>0.00001:mismatch.append((r,end,expected,val(s,f'{end}{r}')))
    print('MOVEMENT_MISMATCH',mismatch)
    print('SIDE_INPUTS', [(c.coordinate,c.value,sf[c.coordinate].value) for row in s.iter_rows(min_col=13) for c in row if c.value is not None and c.column!=15])
    print('ADJUSTMENT_REFS',[(c,s[c].value,sf[c].value) for c in (['M19','N19'] if product=='E10' else ['M26','N26'])])

s=v['Qua han'];sf=f['Qua han']
print('OVERDUE_ALL',[(r,[(c.coordinate,c.value,sf[c.coordinate].value) for c in s[r] if c.value is not None]) for r in range(3,38)])
print('TOTAL_EXPORTED',sum(val(x,f'D{r}') for r in records),sum(val(x,f'E{r}') for r in records))
print('QUAHAN_SUM',sum(val(s,f'D{r}') for r in range(5,36)),sum(val(s,f'G{r}') for r in range(5,36)))
checks=[]
for product,rate,storage in [('E10',0.0016,0.0013),('DO',0.001,0.00015),('DO0001',0.001,0.00015)]:
    sh=v[product]
    for out,loss,end in [('F','H','J'),('G','I','K')]:
        total=sum(val(sh,f'{out}{r}') for r in range(5,36))
        avg=sum(val(sh,f'{end}{r}') for r in [4,14,24,35])/4
        expected={f'{loss}36':rnd(total*rate),f'{end}38':avg,f'{end}39':rnd(avg*storage)}
        expected[f'{end}40']=expected[f'{loss}36']+expected[f'{end}39']
        expected[f'{end}41']=val(sh,f'{end}35')-expected[f'{end}40']
        checks.extend((product,c,e,val(sh,c)) for c,e in expected.items() if abs(e-val(sh,c))>0.00001)
for r in range(5,36):
    e=val(s,f'D{r}')*val(s,f'F{r}')
    if e!=val(s,f'G{r}'):checks.append(('Qua han',f'G{r}',e,val(s,f'G{r}')))
print('INDEPENDENT_SUMMARY_MISMATCH',checks)
