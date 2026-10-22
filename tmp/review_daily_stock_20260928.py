import json, sys, zipfile, xml.etree.ElementTree as ET
from collections import Counter

NS = {'s': 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'}
def inspect(path):
    with zipfile.ZipFile(path) as z:
        strings = []
        if 'xl/sharedStrings.xml' in z.namelist():
            strings = [''.join(t.text or '' for t in si.iterfind('.//s:t', NS)) for si in ET.fromstring(z.read('xl/sharedStrings.xml'))]
        rels = {r.attrib['Id']: r.attrib['Target'] for r in ET.fromstring(z.read('xl/_rels/workbook.xml.rels'))}
        wb = ET.fromstring(z.read('xl/workbook.xml'))
        sheets = []
        for sh in wb.find('s:sheets', NS):
            target = rels[sh.attrib['{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id']]
            target = target.lstrip('/') if target.startswith('/') else 'xl/' + target
            root = ET.fromstring(z.read(target))
            cells = []
            for c in root.findall('.//s:sheetData/s:row/s:c', NS):
                v, f = c.find('s:v', NS), c.find('s:f', NS)
                val = v.text if v is not None else None
                typ = c.get('t')
                if typ == 's' and val is not None: val = strings[int(val)]
                if typ == 'inlineStr': val = ''.join(t.text or '' for t in c.findall('.//s:t', NS))
                if val is None and f is None: continue
                cells.append({'cell': c.get('r'), 'value': val, **({'formula': f.text, 'formulaAttr': f.attrib} if f is not None else {}), 'type': typ, 'style': c.get('s')})
            sheets.append({'name':sh.get('name'), 'state': sh.get('state','visible'), 'dimension': root.find('s:dimension', NS).get('ref'), 'merges':[m.get('ref') for m in root.findall('s:mergeCells/s:mergeCell',NS)], 'cells':cells})
        return {'path': path, 'sheets':sheets, 'externalLinks': [n for n in z.namelist() if n.startswith('xl/externalLinks/')], 'definedNames':[{'name':n.get('name'), 'value':n.text} for n in wb.findall('s:definedNames/s:definedName',NS)]}

if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    for path in sys.argv[1:]:
        book = inspect(path)
        print('BOOK', path, 'externalLinks',book['externalLinks'])
        for sh in book['sheets']:
            print('SHEET',sh['name'],sh['state'],sh['dimension'],'cells',len(sh['cells']),'formulas',sum('formula' in c for c in sh['cells']))
            rows = {}
            for c in sh['cells']:
                row=int(''.join(x for x in c['cell'] if x.isdigit()))
                rows.setdefault(row,[]).append(c)
            keys=list(rows)
            for row in (keys if len(keys)<45 else keys[:16]+keys[-12:]):
                print(row, ' | '.join(c['cell']+'='+str(c['value'])+(' {='+str(c['formula'])+'}' if 'formula' in c else '') for c in rows[row]))
