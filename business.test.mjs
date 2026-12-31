import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './test-helpers.mjs';
import { createApp } from './server.mjs';
import { prepareCompany } from './company-init.mjs';
import { mkdtempSync,rmSync,readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

async function ready(t){
  const env=await setup(t),admin=await env.login();
  assert.equal((await admin('/finance/valuation',{branch_id:'amman',part_id:'part-1',unit_cost:'12.000'})).status,200);
  const customer=await admin('/customers',{branch_id:'amman',name:'عميل اختبار',credit_limit:'1000.000'});assert.equal(customer.status,200);
  return {...env,admin,body:{branch_id:'amman',customer_id:customer.data.id,lines:[{part_id:'part-1',qty:2,unit_price:'20.000',discount:'0'}],paid:'10.000',method:'cash'}};
}
const account=(report,code)=>report.trial.find(a=>a.code===code);

test('cash/credit sale posts tax, receivables, inventory and COGS atomically in JOD milliunits',async t=>{
  const {admin,app,body}=await ready(t);const key=crypto.randomUUID();
  const r=await admin('/sales/invoices',body,'POST',key);assert.equal(r.status,200,JSON.stringify(r.data));
  assert.equal(r.data.subtotal,40000);assert.equal(r.data.tax,6400);assert.equal(r.data.total,46400);assert.equal(r.data.due,36400);
  assert.equal(r.data.lines[0].cost,24000);
  assert.equal((await admin('/sales/invoices',body,'POST',key)).data.id,r.data.id);
  assert.equal(app.db.prepare('SELECT COUNT(*) n FROM invoices').get().n,1);
  assert.equal(app.db.prepare("SELECT qty FROM balances WHERE branch_id='amman' AND part_id='part-1'").get().qty,22);
  const report=(await admin('/finance')).data;
  assert.equal(report.totals.debit,report.totals.credit);assert.equal(account(report,'1100').balance,36400);assert.equal(account(report,'2100').balance,-6400);assert.equal(report.totals.profit,16000);
  assert.equal(report.controls.every(r=>r.inventory_diff===0&&r.transit_diff===0&&r.receivables_diff===0),true);
  assert.deepEqual(app.reconcile(),[]);
});

test('partial receipts reject excess, deduplicate and settle customer debt',async t=>{
  const {admin,body}=await ready(t);const i=(await admin('/sales/invoices',body)).data;
  const route='/sales/invoices/'+i.id+'/payments',key=crypto.randomUUID();
  assert.equal((await admin(route,{amount:'40.000',method:'cash'})).status,409);
  assert.equal((await admin(route,{amount:'6.400',method:'bank'},'POST',key)).data.due,30000);
  assert.equal((await admin(route,{amount:'6.400',method:'bank'},'POST',key)).data.due,30000);
  assert.equal((await admin(route,{amount:'30.000',method:'cash'})).data.due,0);
  assert.equal((await admin('/customers')).data.items[0].due,0);
});

test('a full credit restores original cost and stock, reverses tax, and records refund without deletion',async t=>{
  const {admin,body,app}=await ready(t);const i=(await admin('/sales/invoices',body)).data;
  const route='/sales/invoices/'+i.id+'/credit';
  const r=await admin(route,{reason:'إرجاع كامل بعد الفحص',method:'cash'});assert.equal(r.status,200,JSON.stringify(r.data));
  assert.equal(r.data.state,'credited');assert.equal(r.data.credit.refund,10000);assert.equal(r.data.due,0);assert.equal(r.data.payments.length,2);
  assert.equal((await admin(route,{reason:'Duplicate',method:'cash'})).status,409);
  assert.equal(app.db.prepare("SELECT qty FROM balances WHERE branch_id='amman' AND part_id='part-1'").get().qty,24);
  const f=(await admin('/finance')).data;assert.equal(account(f,'1100').balance,0);assert.equal(account(f,'2100').balance,0);assert.equal(f.totals.profit,0);assert.equal(f.totals.cash,0);assert.equal(f.totals.debit,f.totals.credit);
  assert.deepEqual(app.reconcile(),[]);
});

test('tax and price snapshots survive catalog change and display selection never changes tax',async t=>{
  const {admin,body}=await ready(t);
  const first=(await admin('/sales/invoices',body)).data;
  assert.equal((await admin('/commercial/part-1',{price:'25.000',tax_bps:0,selected:true},'PATCH')).status,200);
  assert.equal((await admin('/parts?display=selected')).data.items.length,1);
  assert.equal((await admin('/sales/invoices/'+first.id)).data.tax,6400);
  const second=(await admin('/sales/invoices',{...body,lines:[{part_id:'part-1',qty:1}],paid:'0'})).data;
  assert.equal(second.total,25000);assert.equal(second.tax,0);assert.equal(second.lines[0].tax_bps,0);
});

test('branch scope applies to balances, metadata, invoice IDs, customers, finance and mutations',async t=>{
  const {admin,login,body}=await ready(t);
  const created=await admin('/users',{username:'branchsales',name:'موظف فرع',role:'sales',password:'TestOnly@2026!',branches:['irbid']});assert.equal(created.status,200);
  const sales=await login('branchsales','TestOnly@2026!');
  assert.deepEqual((await sales('/state')).data.branches.map(b=>b.id),['irbid']);
  assert.equal((await sales('/state')).data.counts.units,77);
  assert.deepEqual((await sales('/parts')).data.items[0].stock.map(s=>s.branch_id),['irbid']);
  assert.equal((await sales('/inventory')).data.movements.every(m=>m.branch_id==='irbid'),true);
  const i=(await admin('/sales/invoices',body)).data;
  assert.equal((await sales('/sales/invoices/'+i.id)).status,403);
  assert.equal((await sales('/sales/invoices/'+i.id+'/payments',{amount:'1',method:'cash'})).status,403);
  assert.equal((await sales('/finance')).status,403);
  assert.equal((await sales('/customers')).data.items.length,0);
  assert.equal((await sales('/customers',{branch_id:'amman',name:'Forbidden'})).status,403);
});

test('revoking a branch invalidates existing sessions and denies cached mutation replays',async t=>{
  const {admin,login}=await ready(t);
  const user=(await admin('/users',{username:'stockbranch',name:'أمين فرع',role:'warehouse',password:'TestOnly@2026!',branches:['amman']})).data;
  const warehouse=await login('stockbranch','TestOnly@2026!');
  const key=crypto.randomUUID(),b={branch_id:'amman',part_id:'part-1',kind:'issue',qty:1,reason:'Replay authorization'};
  assert.equal((await warehouse('/inventory/documents',b,'POST',key)).status,200);
  assert.equal((await admin('/users/'+user.id,{username:'stockbranch',name:'أمين فرع',role:'warehouse',branches:['irbid']},'PATCH')).status,200);
  assert.equal((await warehouse('/inventory/documents',b,'POST',key)).status,401);
  const fresh=await login('stockbranch','TestOnly@2026!');assert.equal((await fresh('/inventory/documents',b,'POST',key)).status,403);
});

test('sale failure on another line rolls back all stock, cost, invoice and journals',async t=>{
  const {admin,body,app}=await ready(t);const journals=app.db.prepare('SELECT COUNT(*) n FROM journals').get().n;
  const bad={...body,lines:[...body.lines,{part_id:'part-2',qty:1,unit_price:'10'}]};
  const r=await admin('/sales/invoices',bad);assert.equal(r.status,409);
  assert.equal(app.db.prepare('SELECT COUNT(*) n FROM invoices').get().n,0);assert.equal(app.db.prepare('SELECT COUNT(*) n FROM journals').get().n,journals);
  assert.equal(app.db.prepare("SELECT value FROM stock_values WHERE branch_id='amman' AND part_id='part-1'").get().value,288000);
  assert.deepEqual(app.reconcile(),[]);
});

test('accounting periods, credit limits, balanced journals and posted immutability are enforced',async t=>{
  const {admin,body,app}=await ready(t);
  const low=(await admin('/customers',{branch_id:'amman',name:'نقدي فقط',credit_limit:'0'})).data;
  assert.equal((await admin('/sales/invoices',{...body,customer_id:low.id})).status,409);
  assert.equal((await admin('/finance/journals',{branch_id:'amman',description:'Bad',lines:[{account:'1000',debit:'10'},{account:'3000',credit:'9'}]})).status,422);
  assert.equal((await admin('/finance/journals',{branch_id:'amman',description:'Control',lines:[{account:'1000',debit:'10'},{account:'1100',credit:'10'}]})).status,422);
  const manual=await admin('/finance/journals',{branch_id:'amman',description:'تمويل صندوق',lines:[{account:'1000',debit:'100'},{account:'3000',credit:'100'}]});assert.equal(manual.status,200);
  assert.throws(()=>app.db.prepare('UPDATE journal_lines SET debit=debit+1 WHERE journal_id=?').run(manual.data.id),/immutable/);
  const cfg=(await admin('/company')).data;
  assert.equal((await admin('/company',{...cfg,closed_through:'2026-01-01'},'PATCH')).status,200);
  assert.equal((await admin('/sales/invoices',{...body,entry_date:'2025-12-31'})).status,422);
  assert.equal((await admin('/finance/journals',{branch_id:'amman',description:'Closed period',entry_date:'2025-12-31',lines:[{account:'1000',debit:'1'},{account:'3000',credit:'1'}]})).status,409);
});

test('valued transfers retain cost and balance transit within each branch',async t=>{
  const {admin,app}=await ready(t);
  assert.equal((await admin('/finance/valuation',{branch_id:'irbid',part_id:'part-1',unit_cost:'12'})).status,200);
  const tr=(await admin('/transfers',{part_id:'part-1',source_id:'amman',destination_id:'irbid',qty:10})).data;
  assert.equal((await admin('/transfers/'+tr.id+'/dispatch',{})).status,200);
  assert.equal((await admin('/transfers/'+tr.id+'/receive',{qty:8})).status,200);
  assert.equal(account((await admin('/finance?branch_id=amman')).data,'1210').balance,24000);
  assert.equal(account((await admin('/finance?branch_id=irbid')).data,'1210').balance,0);
  assert.equal((await admin('/transfers/'+tr.id+'/receive',{qty:2})).status,200);
  const f=(await admin('/finance')).data;assert.equal(account(f,'1210').balance,0);assert.equal(account(f,'1300').balance,0);
  assert.equal(app.db.prepare('SELECT SUM(value) n FROM stock_values').get().n,432000);assert.deepEqual(app.reconcile(),[]);
});

test('valued receipts require explicit cost and update stock/GL together',async t=>{
  const {admin,app}=await ready(t);
  const b={branch_id:'amman',part_id:'part-1',kind:'receipt',qty:2,reason:'Supplier delivery'};
  assert.equal((await admin('/inventory/documents',b)).status,422);
  const r=await admin('/inventory/documents',{...b,unit_cost:'15.000'});assert.equal(r.status,200,JSON.stringify(r.data));
  assert.equal(app.db.prepare("SELECT value FROM stock_values WHERE branch_id='amman' AND part_id='part-1'").get().value,318000);
  const f=(await admin('/finance')).data;assert.equal(account(f,'2200').balance,-30000);assert.equal(f.totals.debit,f.totals.credit);
});

test('concurrent credit sales cannot overspend a customer credit limit',async t=>{
  const {admin,body,app}=await ready(t);
  const customer=(await admin('/customers',{branch_id:'amman',name:'حد ائتمان متزامن',credit_limit:'50'})).data;
  const b={...body,customer_id:customer.id,paid:'0'};
  const results=await Promise.all([admin('/sales/invoices',b),admin('/sales/invoices',b)]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
  assert.equal(app.db.prepare('SELECT COUNT(*) n FROM invoices').get().n,1);
});

test('a branch accountant cannot change global company settings, and sales cannot grant credit',async t=>{
  const {admin,login}=await ready(t);
  await admin('/users',{username:'scopeaccount',name:'محاسب فرع',role:'accountant',password:'TestOnly@2026!',branches:['irbid']});
  const accountant=await login('scopeaccount','TestOnly@2026!');
  assert.equal((await accountant('/company',{name:'Forbidden',tax_bps:0},'PATCH')).status,403);
  assert.equal((await accountant('/finance?branch_id=amman')).status,403);
  assert.equal((await accountant('/finance')).data.journals.length,0);
  await admin('/users',{username:'scopesales',name:'مبيعات',role:'sales',password:'TestOnly@2026!',branches:['amman']});
  const sales=await login('scopesales','TestOnly@2026!');
  assert.equal((await sales('/customers',{branch_id:'amman',name:'Credit bypass',credit_limit:'1000'})).status,403);
  assert.equal((await sales('/customers',{branch_id:'amman',name:'Cash',credit_limit:'0'})).status,200);
});

test('password changes invalidate earlier sessions without persisting plaintext in audit',async t=>{
  const {admin,login,app}=await ready(t);
  const second=await login();
  const changed=await admin('/account/password',{current:'Demo@2026!',password:'ChangedOnly@Test2026!'});
  assert.equal(changed.status,200);
  assert.equal((await second('/state')).status,401);
  const fresh=await login('admin','ChangedOnly@Test2026!');assert.equal((await fresh('/state')).status,200);
  assert.equal(app.db.prepare("SELECT detail FROM audit WHERE action='account.password'").get().detail,'{}');
});

test('clean workspace contains no demo users, stock, customers or invoices',()=>{
  const app=createApp(':memory:',{seedDemo:false});
  try{for(const table of ['users','parts','customers','invoices','balances','journals'])assert.equal(app.db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n,0);}finally{app.db.close();}
});

test('company provisioning creates an isolated workspace, authenticates owner and refuses overwrite',async t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'erp-company-')),target=path.join(dir,'company.sqlite');
  const created=prepareCompany(target,'شركة اختبار مصطنعة');
  assert.ok(created.password.length>=12);assert.throws(()=>prepareCompany(target,'Replacement'),/EEXIST/);
  const {login}=await setup(t,target),owner=await login('owner',created.password);
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  assert.equal((await owner('/company')).data.name,'شركة اختبار مصطنعة');
  assert.equal((await owner('/state')).data.counts.parts,0);
  const contents=readFileSync(target);assert.equal(contents.includes(Buffer.from(created.password)),false);
});

test('the delivered CSV previews ten valid parts and an unset price remains explicitly unknown',async t=>{
  const {login}=await setup(t),admin=await login();
  const csv=readFileSync(new URL('./samples/parts-demo.csv',import.meta.url),'utf8');
  const preview=await admin('/import/preview',{csv});assert.equal(preview.status,200);assert.equal(preview.data.count,10);assert.equal(preview.data.valid,true);
  assert.equal((await admin('/parts?q=DEMO-001')).data.items[0].commercial.price_initialized,0);
  const customer=(await admin('/customers',{branch_id:'amman',name:'Pricing test',credit_limit:'1000'})).data;
  assert.equal((await admin('/sales/preview',{branch_id:'amman',customer_id:customer.id,lines:[{part_id:'part-1',qty:1}]})).status,422);
});
