const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const html = fs.readFileSync(require('node:path').join(__dirname, 'customer-stock-borrow-flow.html'), 'utf8');
assert(!html.includes('\\"') && !html.includes('\\n'), 'Fragment must contain literal markup');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
function element() {
  return {children: [], handlers: {}, attrs: {}, style: {}, textContent: '', innerHTML: '',
    addEventListener(name, fn) { this.handlers[name] = fn; },
    appendChild(child) { this.children.push(child); },
    setAttribute(name, value) { this.attrs[name] = value; },
    removeAttribute(name) { delete this.attrs[name]; }};
}
const elements = new Map([...html.matchAll(/id="([^"]+)"/g)].map(m => ['#' + m[1], element()]));
const nav = element();
const root = { querySelector(selector) { if (selector === '.steps') return nav; assert(elements.has(selector), 'Missing selector ' + selector); return elements.get(selector); } };
const context = {Intl,Number,Math,window:{addEventListener(){}},document:{getElementById(id){assert.equal(id,'tp-borrow-demo');return root;},createElement(){return element();}}};
vm.runInNewContext(script, context);
const get = id => elements.get('#' + id);
const values = [];
for(let i=0; i<9; i++) {
  values.push(['tp-stock','tp-held-a','tp-held-b','tp-debt'].map(id => get(id).textContent));
  assert.equal(nav.children[i].attrs['aria-current'],'step');
  if(i<8) { assert.equal(get('tp-next').disabled,false); get('tp-next').handlers.click(); }
}
assert.deepEqual(values[3],['10.000 lít','6.000 lít','4.000 lít','0 lít']);
assert.deepEqual(values[4],['6.000 lít','6.000 lít','0 lít','4.000 lít']);
assert.deepEqual(values[6],['8.500 lít','8.500 lít','0 lít','1.500 lít']);
assert.deepEqual(values[8],['10.000 lít','10.000 lít','0 lít','0 lít']);
assert(get('tp-screen').innerHTML.includes('79.150.000 đ'));
assert(get('tp-screen').innerHTML.includes('−3.150.000 đ'));
assert(get('tp-screen').innerHTML.includes('+850.000 đ'));
assert.equal(get('tp-next').disabled,true);
get('tp-prev').handlers.click();
assert(get('tp-title').textContent.includes('Đã bù đủ'));
nav.children[0].handlers.click();
assert.equal(get('tp-prev').disabled,true);
console.log('PASS: all 9 steps, next/back navigation, partial/full repayment balances, profit amounts and DOM selectors.');
