import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from './server.mjs';
import { setup } from './test-helpers.mjs';
const part={sku:'TEST-0001',name:'قطعة اختبار',name_en:'Test',brand:'Test brand',category:'اختبار',mpn:'0001-A',identifiers:['OE-0001']};

test('catalog persists exact identifiers, handles collisions, and optimistic updates',async t=>{
  const {login}=await setup(t);const admin=await login();
  assert.equal((await admin('/parts',part)).status,200);
  assert.equal((await admin('/parts',part)).status,409);
  const found=await admin('/parts?q=0001a');assert.equal(found.data.items.length,1);
  assert.equal(found.data.items[0].mpn,'0001-A');
  assert.equal((await admin('/parts',{...part,sku:'TEST-0002',brand:'Other'})).status,200);
  assert.equal((await admin('/parts?q=0001-A')).data.total,2);
  const p=found.data.items[0];
  const meta=(await admin('/state')).data;
  assert.deepEqual(p.stock.map(s=>s.branch_id),meta.branches.map(b=>b.id),'branch headings and quantities share the same owning order');
  assert.equal((await admin('/parts/'+p.id,{...p,name:'تحديث'},'PATCH')).status,200);
  assert.equal((await admin('/parts/'+p.id,{...p,name:'قديم'},'PATCH')).status,409);
});

test('roles, CSRF, origin and session checks deny unauthorized writes',async t=>{
  const {login,origin}=await setup(t);const viewer=await login('viewer');
  assert.equal((await viewer('/parts',part)).status,403);
  assert.equal((await viewer('/inventory/documents',{kind:'receipt'})).status,403);
  const admin=await login();
  assert.equal((await admin('/parts',part,'POST',crypto.randomUUID(),{'X-CSRF-Token':'wrong'})).status,403);
  assert.equal((await admin('/parts',part,'POST',crypto.randomUUID(),{Origin:'https://example.com'})).status,403);
  assert.equal((await fetch(origin+'/api/state')).status,401);
  assert.equal((await viewer('/audit')).status,403);
});

test('fitment requires evidence, year and position; review is not a technical verdict',async t=>{
  const {login}=await setup(t);const admin=await login(),catalog=await login('catalog');
  const search=q=>admin('/parts?q=DEMO-001&vehicle_id=car-1'+q);
  assert.equal((await search('')).data.items[0].fitment.status,'unknown');
  assert.equal((await search('&year=2021')).data.items[0].fitment.status,'unknown');
  assert.equal((await search('&year=2021&position=front')).data.items[0].fitment.status,'confirmed');
  const rule=await catalog('/fitments',{part_id:'part-1',vehicle_id:'car-1',year_from:2020,year_to:2022,position:'front',decision:'does_not_fit',source:'Test negative evidence'});
  assert.equal(rule.status,200);
  assert.equal((await admin('/fitments/'+rule.data.id+'/review',{status:'verified'})).status,200);
  assert.equal((await search('&year=2021&position=front')).data.items[0].fitment.status,'unknown');
  const own=await admin('/fitments',{part_id:'part-7',vehicle_id:'car-1',year_from:2020,year_to:2021,decision:'fits',source:'Pending'});
  assert.equal((await admin('/fitments/'+own.data.id+'/review',{status:'verified'})).status,403);
  assert.equal((await admin('/parts?q=DEMO-007&vehicle_id=car-1&year=2021')).data.items[0].fitment.status,'unknown');
});

test('stock idempotency and concurrent last-unit requests preserve ledger',async t=>{
  const {login,app}=await setup(t);const admin=await login();
  const body={branch_id:'amman',part_id:'part-1',kind:'issue',qty:23,reason:'Test issue'};
  const key=crypto.randomUUID();const first=await admin('/inventory/documents',body,'POST',key);
  assert.equal(first.status,200);assert.deepEqual((await admin('/inventory/documents',body,'POST',key)).data,first.data);
  assert.equal((await admin('/inventory/documents',{...body,qty:1},'POST',key)).status,409);
  const results=await Promise.all([admin('/inventory/documents',{...body,qty:1}),admin('/inventory/documents',{...body,qty:1})]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
  assert.equal(app.db.prepare("SELECT qty FROM balances WHERE branch_id='amman' AND part_id='part-1'").get().qty,0);
  assert.deepEqual(app.reconcile(),[]);
  assert.throws(()=>app.db.exec('DELETE FROM movements'),/immutable/);
});

test('transfers conserve branch plus transit quantities and reject repeated/oversized receipts',async t=>{
  const {login,app}=await setup(t);const admin=await login();
  const created=await admin('/transfers',{part_id:'part-1',source_id:'amman',destination_id:'irbid',qty:10});assert.equal(created.status,200);
  const route='/transfers/'+created.data.id;
  assert.equal((await admin(route+'/dispatch',{})).status,200);
  assert.equal((await admin(route+'/dispatch',{})).status,409);
  assert.equal((await admin('/state')).data.counts.transit,10);
  const key=crypto.randomUUID();assert.equal((await admin(route+'/receive',{qty:8},'POST',key)).status,200);
  assert.equal((await admin(route+'/receive',{qty:8},'POST',key)).status,200);
  assert.equal((await admin('/state')).data.counts.transit,2);
  assert.equal((await admin(route+'/receive',{qty:3})).status,409);
  assert.equal((await admin(route+'/receive',{qty:2})).status,200);
  assert.equal((await admin('/state')).data.counts.transit,0);
  assert.equal(app.db.prepare("SELECT SUM(qty) total FROM balances WHERE part_id='part-1'").get().total,36);
  assert.deepEqual(app.reconcile(),[]);
  const cancelled=await admin('/transfers',{part_id:'part-1',source_id:'amman',destination_id:'irbid',qty:1});
  assert.equal((await admin('/transfers/'+cancelled.data.id+'/cancel',{})).status,200);
  assert.equal((await admin('/state')).data.counts.transit,0);
});

test('opening snapshot distinguishes unknown from zero; corrections require another approver',async t=>{
  const {login,app}=await setup(t);const admin=await login(),warehouse=await login('warehouse');
  let p=(await admin('/parts?q=DEMO-001')).data.items[0];assert.equal(p.stock.find(s=>s.branch_id==='zarqa').qty,null);
  assert.equal((await warehouse('/inventory/initialize',{branch_id:'zarqa',lines:[{part_id:'part-1',qty:10}]})).status,200);
  assert.equal((await warehouse('/inventory/initialize',{branch_id:'zarqa',lines:[]})).status,409);
  p=(await admin('/parts?q=DEMO-002')).data.items[0];assert.equal(p.stock.find(s=>s.branch_id==='zarqa').qty,0);
  const d=await warehouse('/inventory/documents',{branch_id:'zarqa',part_id:'part-1',kind:'adjustment',qty:-2,reason:'Count correction'});
  assert.equal(d.status,200);assert.equal((await admin('/inventory/documents/'+d.data.id+'/approve',{})).status,200);
  assert.equal((await admin('/inventory/documents/'+d.data.id+'/approve',{})).status,409);
  const own=await admin('/inventory/documents',{branch_id:'zarqa',part_id:'part-1',kind:'adjustment',qty:1,reason:'Own correction'});
  assert.equal((await admin('/inventory/documents/'+own.data.id+'/approve',{})).status,403);
  assert.deepEqual(app.reconcile(),[]);
});

test('CSV preview and atomic commit preserve quoted values and roll back invalid batches',async t=>{
  const {login,app}=await setup(t);const admin=await login();
  const header='sku,name,name_en,brand,category,mpn,identifiers\r\n';
  const csv=header+'CSV-1,"فلتر, زيت",Filter,Test,Filters,0001-X,OE-1|123\r\n';
  const preview=await admin('/import/preview',{csv});assert.equal(preview.data.valid,true);
  assert.equal(preview.data.rows[0].item.name,'فلتر, زيت');
  const key=crypto.randomUUID();assert.equal((await admin('/import/commit',{csv},'POST',key)).data.count,1);
  assert.equal((await admin('/import/commit',{csv},'POST',key)).data.count,1);
  assert.equal((await admin('/import/preview',{csv})).data.valid,false);
  const bad=header+'CSV-2,Good,Good,Brand,Filters,0002-X,OE-2\r\nCSV-1,Bad,Bad,Brand,Filters,0003-X,OE-3';
  assert.equal((await admin('/import/commit',{csv:bad})).status,422);
  assert.equal(app.db.prepare("SELECT COUNT(*) n FROM parts WHERE sku='CSV-2'").get().n,0);
});

test('SQLite writes survive restart without reseeding or losing ledger',async t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'autoparts-test-'));const file=path.join(dir,'erp.sqlite');
  try{
    const first=createApp(file);first.db.prepare("INSERT INTO branches VALUES('test','Persistence branch',0)").run();first.db.close();
    const second=createApp(file);assert.equal(second.db.prepare("SELECT name FROM branches WHERE id='test'").get().name,'Persistence branch');assert.equal(second.db.prepare('SELECT COUNT(*) n FROM parts').get().n,7);assert.deepEqual(second.reconcile(),[]);second.db.close();
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('branch management and source withdrawal update the owning facts',async t=>{
  const {login}=await setup(t);const admin=await login(),viewer=await login('viewer');
  assert.equal((await viewer('/branches',{name:'Forbidden'})).status,403);
  const branch=await admin('/branches',{name:'فرع اختبار'});assert.equal(branch.status,200);
  assert.equal((await admin('/branches/'+branch.data.id,{name:'فرع جديد'},'PATCH')).status,200);
  assert.equal((await admin('/state')).data.branches.find(b=>b.id===branch.data.id).name,'فرع جديد');
  const rule=(await admin('/fitments')).data.items.find(f=>f.part_id==='part-1');
  assert.equal((await admin('/fitments/'+rule.id+'/withdraw',{reason:'Source corrected'})).status,200);
  assert.equal((await admin('/parts?q=DEMO-001&vehicle_id=car-1&year=2021&position=front')).data.items[0].fitment.status,'unknown');
});

test('a failure after movement writes rolls back document, balance and ledger together',async t=>{
  const {login,app}=await setup(t);const admin=await login();
  const before=app.db.prepare('SELECT COUNT(*) n FROM movements').get().n;
  app.db.exec("CREATE TRIGGER simulate_failure BEFORE INSERT ON audit WHEN NEW.action='inventory.document' BEGIN SELECT RAISE(ABORT,'simulated audit storage failure'); END");
  const result=await admin('/inventory/documents',{branch_id:'amman',part_id:'part-1',kind:'issue',qty:1,reason:'Rollback test'});
  assert.equal(result.status,500);
  assert.equal(app.db.prepare('SELECT COUNT(*) n FROM movements').get().n,before);
  assert.equal(app.db.prepare('SELECT COUNT(*) n FROM documents').get().n,0);
  assert.equal(app.db.prepare("SELECT qty FROM balances WHERE branch_id='amman' AND part_id='part-1'").get().qty,24);
  assert.deepEqual(app.reconcile(),[]);
});

test('live SQLite snapshot can be restored with matching quantities and ledger',async t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'autoparts-backup-'));
  const source=createApp(path.join(dir,'source.sqlite'));const file=path.join(dir,'backup.sqlite');
  try{
    source.db.prepare('VACUUM INTO ?').run(file);
    const restored=createApp(file);
    try{assert.equal(restored.db.prepare('SELECT SUM(qty) n FROM balances').get().n,266);assert.deepEqual(restored.reconcile(),[]);}finally{restored.db.close();}
  }finally{source.db.close();rmSync(dir,{recursive:true,force:true});}
});
