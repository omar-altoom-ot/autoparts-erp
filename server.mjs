import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { readFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createAccess } from './access.mjs';
import { createCommerce } from './commerce.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const id = () => randomUUID();
const fail = (message, status = 422) => { throw Object.assign(new Error(message), { status }); };
const text = (v, name, max = 200) => typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : fail(`حقل غير صالح: ${name}`);
const norm = v => String(v ?? '').normalize('NFKC').toUpperCase().replace(/[\s\-._/]/g, '');
const integer = (v, name, min = 1, max = 1000000) => ((typeof v === 'number') || (typeof v === 'string' && /^-?\d+$/.test(v))) && Number.isSafeInteger(Number(v)) && Number(v) >= min && Number(v) <= max ? Number(v) : fail(`قيمة غير صالحة: ${name}`);
const hashPass = (v, salt) => scryptSync(v, salt, 32);

export function createApp(filename = path.join(root, 'data', 'erp.sqlite'),options={}) {
  if (filename !== ':memory:') mkdirSync(path.dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, name TEXT NOT NULL, username TEXT UNIQUE, role TEXT NOT NULL, salt TEXT NOT NULL, password BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS branches(id TEXT PRIMARY KEY,name TEXT NOT NULL,initialized INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS parts(id TEXT PRIMARY KEY,sku TEXT UNIQUE NOT NULL,name TEXT NOT NULL,name_en TEXT NOT NULL DEFAULT '',brand TEXT NOT NULL,category TEXT NOT NULL,mpn TEXT NOT NULL,identifiers TEXT NOT NULL DEFAULT '[]',active INTEGER NOT NULL DEFAULT 1,version INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS vehicles(id TEXT PRIMARY KEY,make TEXT NOT NULL,model TEXT NOT NULL,generation TEXT NOT NULL DEFAULT '',engine TEXT NOT NULL,market TEXT NOT NULL,year_from INTEGER NOT NULL,year_to INTEGER NOT NULL,CHECK(year_to>=year_from));
    CREATE TABLE IF NOT EXISTS fitments(id TEXT PRIMARY KEY,part_id TEXT NOT NULL REFERENCES parts(id),vehicle_id TEXT NOT NULL REFERENCES vehicles(id),year_from INTEGER NOT NULL,year_to INTEGER NOT NULL,position TEXT NOT NULL DEFAULT '',decision TEXT NOT NULL CHECK(decision IN ('fits','does_not_fit')),status TEXT NOT NULL CHECK(status IN ('pending','verified','rejected')),source TEXT NOT NULL,author TEXT NOT NULL REFERENCES users(id),reviewer TEXT REFERENCES users(id),reviewed_at TEXT,CHECK(year_to>=year_from));
    CREATE TABLE IF NOT EXISTS balances(branch_id TEXT NOT NULL REFERENCES branches(id),part_id TEXT NOT NULL REFERENCES parts(id),qty INTEGER NOT NULL CHECK(qty>=0),PRIMARY KEY(branch_id,part_id));
    CREATE TABLE IF NOT EXISTS documents(id TEXT PRIMARY KEY,kind TEXT NOT NULL,branch_id TEXT REFERENCES branches(id),part_id TEXT REFERENCES parts(id),delta INTEGER,state TEXT NOT NULL,reason TEXT NOT NULL,author TEXT NOT NULL REFERENCES users(id),approver TEXT REFERENCES users(id),created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS transfers(id TEXT PRIMARY KEY,part_id TEXT NOT NULL REFERENCES parts(id),source_id TEXT NOT NULL REFERENCES branches(id),destination_id TEXT NOT NULL REFERENCES branches(id),qty INTEGER NOT NULL CHECK(qty>0),received INTEGER NOT NULL DEFAULT 0,state TEXT NOT NULL,author TEXT NOT NULL REFERENCES users(id),created_at TEXT NOT NULL,CHECK(source_id<>destination_id),CHECK(received>=0 AND received<=qty));
    CREATE TABLE IF NOT EXISTS movements(id TEXT PRIMARY KEY,branch_id TEXT NOT NULL REFERENCES branches(id),part_id TEXT NOT NULL REFERENCES parts(id),delta INTEGER NOT NULL,kind TEXT NOT NULL,reference TEXT NOT NULL,actor TEXT NOT NULL REFERENCES users(id),created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS audit(id TEXT PRIMARY KEY,actor TEXT NOT NULL REFERENCES users(id),action TEXT NOT NULL,entity TEXT NOT NULL,detail TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS requests(key TEXT PRIMARY KEY,user_id TEXT NOT NULL,hash TEXT NOT NULL,response TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS immutable_movement_update BEFORE UPDATE ON movements BEGIN SELECT RAISE(ABORT,'immutable ledger'); END;
    CREATE TRIGGER IF NOT EXISTS immutable_movement_delete BEFORE DELETE ON movements BEGIN SELECT RAISE(ABORT,'immutable ledger'); END;
    CREATE TRIGGER IF NOT EXISTS immutable_audit_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT,'immutable audit'); END;
    CREATE TRIGGER IF NOT EXISTS immutable_audit_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT,'immutable audit'); END;`);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const now = () => new Date().toISOString();
  const audit = (u, action, entity, detail = {}) => run('INSERT INTO audit VALUES(?,?,?,?,?,?)', id(), u.id, action, entity, JSON.stringify(detail), now());
  const role = (u, roles) => roles.includes(u.role) || fail('ليس لديك صلاحية لهذه العملية', 403);
  const exists = (table, value) => (typeof value === 'string' && value.length <= 100 && one(`SELECT * FROM ${table} WHERE id=?`, value)) || fail('السجل غير موجود', 404);
  const quantity = (branch, part) => one('SELECT qty FROM balances WHERE branch_id=? AND part_id=?', branch, part)?.qty ?? 0;
  let commerce;
  function move(u, branch, part, delta, kind, reference, options={}) {
    exists('branches', branch); exists('parts', part);
    const updated = quantity(branch, part) + delta;
    if (!Number.isSafeInteger(updated) || updated < 0 || updated > 1000000000) fail('الرصيد غير كافٍ أو يتجاوز الحد', 409);
    const cost=commerce?.costMovement(u,branch,part,delta,kind,reference,options)??{cost:null};
    run('INSERT INTO balances VALUES(?,?,?) ON CONFLICT(branch_id,part_id) DO UPDATE SET qty=excluded.qty', branch, part, updated);
    run('INSERT INTO movements VALUES(?,?,?,?,?,?,?,?)', id(), branch, part, delta, kind, reference, u.id, now());
    return cost;
  }
  if (options.seedDemo!==false&&!one('SELECT id FROM users LIMIT 1')) {
    db.exec('BEGIN IMMEDIATE');
    try {
    const demo = [['admin','مدير النظام','admin'],['catalog','مسؤول الدليل','catalog'],['warehouse','أمين المستودع','warehouse'],['viewer','موظف الاستعلام','viewer']];
    for (const [username,name,r] of demo) {
      const salt = randomBytes(16).toString('hex');
      run('INSERT INTO users VALUES(?,?,?,?,?,?)', id(), name, username, r, salt, hashPass('Demo@2026!', salt));
    }
    const u = one("SELECT * FROM users WHERE username='admin'");
    for (const [bid,name] of [['amman','فرع عمّان'],['irbid','فرع إربد'],['zarqa','فرع الزرقاء']]) run('INSERT INTO branches VALUES(?,?,?)', bid, name, bid === 'zarqa' ? 0 : 1);
    const samples = [
      ['DEMO-001','طقم فحمات أمامية — تجريبي','Brake pads','DEMO BRAKES','الفرامل','001-A',['DEMO-OE-100','990000000001']],
      ['DEMO-002','فلتر زيت — تجريبي','Oil filter','DEMO FILTERS','الفلاتر','002-B',['DEMO-OE-200','990000000002']],
      ['DEMO-003','مساعد أمامي — تجريبي','Shock absorber','DEMO RIDE','التعليق','003-C',['DEMO-OE-300']],
      ['DEMO-004','سير محرك — تجريبي','Drive belt','DEMO DRIVE','المحرك','004-D',['DEMO-OE-400']],
      ['DEMO-005','بوجي إشعال — تجريبي','Spark plug','DEMO IGNITION','الكهرباء','005-E',['DEMO-OE-500']],
      ['DEMO-006','فلتر هواء — تجريبي','Air filter','DEMO FILTERS','الفلاتر','006-F',['DEMO-OE-600']],
      ['DEMO-007','طقم فحمات بديل وصفي — تجريبي','Brake pad candidate','DEMO OTHER','الفرامل','001-A',['DEMO-OE-100']]
    ];
    samples.forEach((p,i) => {
      const pid = `part-${i+1}`;
      run('INSERT INTO parts(id,sku,name,name_en,brand,category,mpn,identifiers) VALUES(?,?,?,?,?,?,?,?)', pid,...p.slice(0,6),JSON.stringify(p[6]));
      move(u,'amman',pid,[24,45,8,17,60,32,3][i],'opening','demo-opening');
      move(u,'irbid',pid,[12,20,4,0,25,15,1][i],'opening','demo-opening');
    });
    for (const [vid,make,model,engine,from,to] of [['car-1','Demo Motors','Alpha','X1',2020,2023],['car-2','Demo Motors','Beta','X2',2018,2022],['car-3','Example Auto','City','E1',2021,2025]]) {
      run('INSERT INTO vehicles VALUES(?,?,?,?,?,?,?,?)',vid,make,model,'G1',engine,'JO',from,to);
    }
    for (let i=1;i<=6;i++) run('INSERT INTO fitments VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',id(),`part-${i}`,i%2?'car-1':'car-2',2020,2022,i===1?'front':'','fits',i<=3?'verified':'pending','DEMO: بيانات مصطنعة لا تستخدم لاختيار قطع حقيقية',u.id,i<=3?u.id:null,i<=3?now():null);
    audit(u,'demo.seed','demo');
    db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  const sessions = new Map();
  const attempts = new Map();
  const context={db,all,one,run,now,id,fail,text,integer,audit,exists,role,quantity,move};
  const access=createAccess(context);
  commerce=createCommerce({...context,access});
  function parsePart(b) {
    const identifiers = b.identifiers ?? [];
    if (!Array.isArray(identifiers) || identifiers.length>30 || identifiers.some(v=>typeof v!=='string'||!v.trim()||v.length>100)) fail('أرقام مرجعية غير صالحة');
    return [text(b.sku,'SKU',60),text(b.name,'الاسم'),String(b.name_en??'').trim().slice(0,200),text(b.brand,'العلامة',80),text(b.category,'التصنيف',80),text(b.mpn,'رقم المصنع',100),JSON.stringify([...new Set(identifiers.map(v=>v.trim()))])];
  }
  function parseCSV(raw) {
    if (typeof raw!=='string'||Buffer.byteLength(raw)>1024*1024) fail('الحد المحلي للاستيراد 1 MiB');
    const rows=[]; let row=[], cell='', quoted=false;
    raw=raw.replace(/^\uFEFF/,'');
    for(let i=0;i<raw.length;i++) {
      const c=raw[i];
      if(c==='"') { if(quoted&&raw[i+1]==='"'){cell+='"';i++;}else if(quoted || cell==='') quoted=!quoted; else fail('CSV غير صالح: اقتباس داخل حقل'); }
      else if(c===','&&!quoted){row.push(cell);cell='';}
      else if((c==='\n'||c==='\r')&&!quoted){if(c==='\r'&&raw[i+1]==='\n')i++;row.push(cell);if(row.some(v=>v.trim()))rows.push(row);row=[];cell='';}
      else cell+=c;
      if(cell.length>10000||rows.length>500) fail('حد الاستيراد 500 صف و10000 محرف للحقل');
    }
    if(quoted)fail('CSV غير صالح: اقتباس غير مغلق');
    row.push(cell);if(row.some(v=>v.trim()))rows.push(row);
    const header=rows.shift()?.map(v=>v.trim());
    const expected=['sku','name','name_en','brand','category','mpn','identifiers'];
    if(!header||header.join(',')!==expected.join(','))fail('ترتيب الأعمدة المطلوب: '+expected.join(','));
    if(rows.length<1||rows.length>500)fail('عدد الصفوف من 1 إلى 500');
    const seen=new Set();
    return rows.map((r,i)=>{
      const item=Object.fromEntries(header.map((k,j)=>[k,r[j]??'']));item.identifiers=item.identifiers.split('|').map(v=>v.trim()).filter(Boolean);
      let error=null;
      try { if(r.length!==header.length)fail('عدد الأعمدة غير صحيح');item.sku=parsePart(item)[0];if(seen.has(item.sku)||one('SELECT id FROM parts WHERE sku=?',item.sku))fail('SKU مكرر');seen.add(item.sku); }catch(e){error=e.message;}
      return {row:i+2,item,error};
    });
  }
  function fitment(part, b) {
    if(!b.vehicle_id)return {status:'not_requested',reason:'لم تُحدد سيارة',evidence:[]};
    const vehicle=exists('vehicles',b.vehicle_id);
    const year=b.year?integer(b.year,'السنة',1900,2200):null;
    const rules=all("SELECT * FROM fitments WHERE part_id=? AND vehicle_id=? AND status='verified'",part.id,vehicle.id);
    if(!year)return {status:'unknown',reason:'حدد سنة السيارة لإكمال المطابقة',evidence:[]};
    if(year<vehicle.year_from||year>vehicle.year_to)return {status:'unknown',reason:'السنة خارج نطاق تكوين السيارة المختار',evidence:[]};
    const applicable=rules.filter(r=>year>=r.year_from&&year<=r.year_to&&(!r.position||r.position===b.position));
    if(!applicable.length)return {status:'unknown',reason:rules.some(r=>r.position&&!b.position)?'يلزم تحديد موضع القطعة':'لا يوجد دليل معتمد لهذا السياق',evidence:[]};
    const decisions=new Set(applicable.map(r=>r.decision));
    const evidence=applicable.map(r=>({id:r.id,source:r.source,reviewed_at:r.reviewed_at}));
    if(decisions.size>1)return {status:'unknown',reason:'أدلة معتمدة متعارضة؛ تحتاج مراجعة',evidence};
    return {status:decisions.has('fits')?'confirmed':'incompatible',reason:decisions.has('fits')?'قاعدة توافق معتمدة للسياق المحدد':'دليل معتمد ينفي التوافق لهذا السياق',evidence};
  }
  function stock(part,u) {
    return access.branches(u).map(b=>({branch_id:b.id,name:b.name,initialized:!!b.initialized,qty:b.initialized?quantity(b.id,part):null}));
  }
  const reconcile=()=>all(`SELECT b.branch_id,b.part_id,b.qty,COALESCE(SUM(m.delta),0) ledger FROM balances b LEFT JOIN movements m ON m.branch_id=b.branch_id AND m.part_id=b.part_id GROUP BY b.branch_id,b.part_id HAVING b.qty<>COALESCE(SUM(m.delta),0)`);
  async function action(method,url,b,u) {
    const route=url.pathname; const q=Object.fromEntries(url.searchParams);
    const accessResult=access.action(method,url,b,u);if(accessResult!==undefined)return accessResult;
    const commerceResult=commerce.action(method,url,b,u);if(commerceResult!==undefined)return commerceResult;
    if(method==='POST'&&route==='/api/branches') { role(u,['admin']);const bid=id();const name=text(b.name,'اسم الفرع',100);if(one('SELECT id FROM branches WHERE name=?',name))fail('اسم الفرع موجود',409);run('INSERT INTO branches VALUES(?,?,0)',bid,name);audit(u,'branch.create',bid,{name});return {id:bid}; }
    if(method==='PATCH'&&/^\/api\/branches\/[^/]+$/.test(route)) {role(u,['admin']);const bid=route.split('/')[3];exists('branches',bid);const name=text(b.name,'اسم الفرع',100);run('UPDATE branches SET name=? WHERE id=?',name,bid);audit(u,'branch.update',bid,{name});return {id:bid};}
    if(method==='POST'&&/^\/api\/fitments\/[^/]+\/withdraw$/.test(route)) {role(u,['admin']);const fid=route.split('/')[3];const f=exists('fitments',fid);if(f.status!=='verified')fail('الدليل ليس معتمداً',409);const reason=text(b.reason,'سبب سحب الاعتماد',500);run("UPDATE fitments SET status='rejected',reviewer=?,reviewed_at=? WHERE id=?",u.id,now(),fid);audit(u,'fitment.withdraw',fid,{reason,previous:f});return {id:fid};}
    if(method==='GET'&&route==='/api/state') {
      const scope=access.placeholders(u); const counts={parts:one('SELECT COUNT(*) n FROM parts WHERE active=1').n,vehicles:one('SELECT COUNT(*) n FROM vehicles').n,units:one(`SELECT COALESCE(SUM(qty),0) n FROM balances WHERE branch_id IN (${scope.sql})`,...scope.ids).n,transit:one(`SELECT COALESCE(SUM(qty-received),0) n FROM transfers WHERE state IN ('dispatched','partial','received') AND source_id IN (${scope.sql}) AND destination_id IN (${scope.sql})`,...scope.ids,...scope.ids).n,pending:one("SELECT COUNT(*) n FROM fitments WHERE status='pending'").n};
      return {user:{id:u.id,name:u.name,role:u.role},counts,branches:access.branches(u),vehicles:all('SELECT * FROM vehicles ORDER BY make,model'),brands:all('SELECT DISTINCT brand FROM parts ORDER BY brand').map(r=>r.brand),categories:all('SELECT DISTINCT category FROM parts ORDER BY category').map(r=>r.category),reconciliation:reconcile().filter(r=>access.can(u,r.branch_id)),as_of:now()};
    }
    if(method==='GET'&&route==='/api/parts') {
      const query=(q.q??'').trim(); if(query.length>200)fail('عبارة البحث طويلة');
      const list=all('SELECT * FROM parts WHERE active=1').map(p=>({...p,identifiers:JSON.parse(p.identifiers)})).filter(p=>(!q.brand||p.brand===q.brand)&&(!q.category||p.category===q.category));
      const n=norm(query); const low=query.toLocaleLowerCase('ar');
      const items=list.map(p=>{const codes=[p.sku,p.mpn,...p.identifiers];const exact=codes.some(c=>c.toUpperCase()===query.toUpperCase());const normalized=n&&codes.some(c=>norm(c)===n);const matches=!query||exact||normalized||`${p.name} ${p.name_en} ${p.brand} ${codes.join(' ')}`.toLocaleLowerCase('ar').includes(low);return {...p,rank:exact?0:normalized?1:2,matches,fitment:fitment(p,q),commercial:commerce.commercial(p.id),stock:stock(p.id,u)};}).filter(p=>p.matches).filter(p=>q.display!=='selected'||p.commercial.selected===1).filter(p=>!q.fitment||p.fitment.status===q.fitment).filter(p=>!q.available||p.stock.some(s=>(!q.branch_id||s.branch_id===q.branch_id)&&s.qty>0));
      items.sort((a,b)=>a.rank-b.rank||a.sku.localeCompare(b.sku)||a.id.localeCompare(b.id));
      const offset=integer(q.offset??0,'بداية الصفحة',0,1000000),limit=integer(q.limit??50,'حجم الصفحة',1,100);
      return {items:items.slice(offset,offset+limit),total:items.length,next_offset:offset+limit<items.length?offset+limit:null};
    }
    if(method==='POST'&&route==='/api/parts') {role(u,['admin','catalog']);const values=parsePart(b);const pid=id();run('INSERT INTO parts(id,sku,name,name_en,brand,category,mpn,identifiers) VALUES(?,?,?,?,?,?,?,?)',pid,...values);audit(u,'part.create',pid);return {id:pid};}
    if(method==='PATCH'&&/^\/api\/parts\/[^/]+$/.test(route)) {role(u,['admin','catalog']);const pid=route.split('/')[3];const p=exists('parts',pid);if(p.version!==b.version)fail('تم تعديل القطعة؛ حدّث الصفحة',409);const values=parsePart(b);run('UPDATE parts SET sku=?,name=?,name_en=?,brand=?,category=?,mpn=?,identifiers=?,active=?,version=version+1 WHERE id=?',...values,b.active===false?0:1,pid);audit(u,'part.update',pid,{previous:p,next:b});return {id:pid};}
    if(method==='POST'&&route==='/api/vehicles') {role(u,['admin','catalog']);const vid=id();const a=integer(b.year_from,'من سنة',1900,2200),z=integer(b.year_to,'إلى سنة',a,2200);run('INSERT INTO vehicles VALUES(?,?,?,?,?,?,?,?)',vid,text(b.make,'الشركة'),text(b.model,'الموديل'),String(b.generation??'').slice(0,100),text(b.engine,'المحرك'),text(b.market,'السوق'),a,z);audit(u,'vehicle.create',vid);return {id:vid};}
    if(method==='GET'&&route==='/api/fitments')return {items:all('SELECT f.*,p.name part_name,p.sku,v.make,v.model,v.engine FROM fitments f JOIN parts p ON p.id=f.part_id JOIN vehicles v ON v.id=f.vehicle_id ORDER BY f.rowid DESC')};
    if(method==='POST'&&route==='/api/fitments') {role(u,['admin','catalog']);exists('parts',b.part_id);const v=exists('vehicles',b.vehicle_id);const a=integer(b.year_from,'من سنة',v.year_from,v.year_to),z=integer(b.year_to,'إلى سنة',a,v.year_to);if(!['fits','does_not_fit'].includes(b.decision))fail('قرار توافق غير صالح');if(!['','front','rear'].includes(b.position??''))fail('موضع غير صالح');const fid=id();run('INSERT INTO fitments VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',fid,b.part_id,b.vehicle_id,a,z,b.position??'',b.decision,'pending',text(b.source,'المصدر',1000),u.id,null,null);audit(u,'fitment.create',fid);return {id:fid};}
    if(method==='POST'&&/^\/api\/fitments\/[^/]+\/review$/.test(route)) {role(u,['admin']);const fid=route.split('/')[3];const f=exists('fitments',fid);if(f.status!=='pending')fail('تمت مراجعة السجل سابقاً',409);if(!['verified','rejected'].includes(b.status))fail('قرار غير صالح');if(f.author===u.id)fail('يلزم مراجع مختلف عن مُعد دليل التوافق',403);run('UPDATE fitments SET status=?,reviewer=?,reviewed_at=? WHERE id=?',b.status,u.id,now(),fid);audit(u,'fitment.review',fid,b);return {id:fid};}
    if(method==='POST'&&route==='/api/import/preview'){role(u,['admin','catalog']);const rows=parseCSV(b.csv);return {rows,valid:rows.every(r=>!r.error),count:rows.length};}
    if(method==='POST'&&route==='/api/import/commit'){role(u,['admin','catalog']);const rows=parseCSV(b.csv);if(rows.some(r=>r.error))fail('الملف يحتوي أخطاء؛ صححها أولاً');for(const r of rows){const pid=id();run('INSERT INTO parts(id,sku,name,name_en,brand,category,mpn,identifiers) VALUES(?,?,?,?,?,?,?,?)',pid,...parsePart(r.item));}audit(u,'import.commit','catalog',{rows:rows.length,checksum:createHash('sha256').update(b.csv).digest('hex')});return {count:rows.length};}
    if(method==='GET'&&route==='/api/inventory'){const scope=access.placeholders(u);return {balances:all('SELECT p.id,p.sku,p.name FROM parts p WHERE active=1 ORDER BY sku').map(p=>({...p,stock:stock(p.id,u)})),documents:all(`SELECT d.*,p.sku,p.name part_name,br.name branch_name,u.name author_name FROM documents d LEFT JOIN parts p ON p.id=d.part_id LEFT JOIN branches br ON br.id=d.branch_id JOIN users u ON u.id=d.author WHERE d.branch_id IN (${scope.sql}) ORDER BY d.rowid DESC LIMIT 100`,...scope.ids),transfers:all(`SELECT t.*,p.name part_name,p.sku,s.name source_name,d.name destination_name FROM transfers t JOIN parts p ON p.id=t.part_id JOIN branches s ON s.id=t.source_id JOIN branches d ON d.id=t.destination_id WHERE t.source_id IN (${scope.sql}) AND t.destination_id IN (${scope.sql}) ORDER BY t.rowid DESC LIMIT 100`,...scope.ids,...scope.ids),movements:all(`SELECT m.*,p.sku,p.name part_name,b.name branch_name,u.name actor_name FROM movements m JOIN parts p ON p.id=m.part_id JOIN branches b ON b.id=m.branch_id JOIN users u ON u.id=m.actor WHERE m.branch_id IN (${scope.sql}) ORDER BY m.rowid DESC LIMIT 100`,...scope.ids),reconciliation:reconcile().filter(r=>access.can(u,r.branch_id))};}
    if(method==='POST'&&route==='/api/inventory/initialize') {role(u,['admin','warehouse']);const br=exists('branches',b.branch_id);if(br.initialized)fail('الموقع مهيأ سابقاً',409);if(!Array.isArray(b.lines)||b.lines.length>500)fail('أرسل أرصدة حتى 500 قطعة؛ القائمة تشمل النطاق الكامل');const seen=new Set();const doc=id();for(const line of b.lines){if(seen.has(line.part_id))fail('قطعة مكررة');seen.add(line.part_id);exists('parts',line.part_id);const qty=integer(line.qty,'الرصيد',0);if(qty)move(u,br.id,line.part_id,qty,'opening',doc);}run('UPDATE branches SET initialized=1 WHERE id=?',br.id);audit(u,'inventory.initialize',doc,{branch:br.id,lines:b.lines});return {id:doc};}
    if(method==='POST'&&route==='/api/inventory/documents') {role(u,['admin','warehouse']);const br=exists('branches',b.branch_id);if(!br.initialized)fail('هيئ الرصيد الافتتاحي للفرع أولاً');exists('parts',b.part_id);if(!['receipt','issue','adjustment'].includes(b.kind))fail('نوع حركة غير صالح');const qty=integer(b.qty,'الكمية',b.kind==='adjustment'?-1000000:1);if(qty===0)fail('الكمية لا تساوي صفراً');const delta=b.kind==='issue'?-qty:qty;const did=id();run('INSERT INTO documents(id,kind,branch_id,part_id,delta,state,reason,author,approver,created_at,unit_cost_milli) VALUES(?,?,?,?,?,?,?,?,?,?,?)',did,b.kind,br.id,b.part_id,delta,b.kind==='adjustment'?'pending':'posted',text(b.reason,'السبب/المرجع',500),u.id,null,now(),b.unit_cost?commerce.money(b.unit_cost,'تكلفة الوحدة'):null);if(b.kind!=='adjustment')move(u,br.id,b.part_id,delta,b.kind,did);audit(u,'inventory.document',did,b);return {id:did};}
    if(method==='POST'&&/^\/api\/inventory\/documents\/[^/]+\/approve$/.test(route)) {role(u,['admin']);const did=route.split('/')[4];const d=exists('documents',did);if(d.state!=='pending')fail('المستند ليس بانتظار الاعتماد',409);if(d.author===u.id)fail('لا يجوز اعتماد التصحيح من مُعدّه',403);move(u,d.branch_id,d.part_id,d.delta,'adjustment',did);run("UPDATE documents SET state='posted',approver=? WHERE id=?",u.id,did);audit(u,'inventory.approve',did);return {id:did};}
    if(method==='POST'&&route==='/api/transfers') {role(u,['admin','warehouse']);const s=exists('branches',b.source_id),d=exists('branches',b.destination_id);if(s.id===d.id)fail('اختر فرعين مختلفين');if(!s.initialized||!d.initialized)fail('هيئ أرصدة الفرعين أولاً');exists('parts',b.part_id);const tid=id();run('INSERT INTO transfers VALUES(?,?,?,?,?,?,?,?,?)',tid,b.part_id,s.id,d.id,integer(b.qty,'الكمية'),0,'draft',u.id,now());audit(u,'transfer.create',tid,b);return {id:tid};}
    if(method==='POST'&&/^\/api\/transfers\/[^/]+\/(dispatch|receive|cancel)$/.test(route)) {role(u,['admin','warehouse']);const tid=route.split('/')[3],op=route.split('/')[4];const t=exists('transfers',tid);if(op==='dispatch'){if(t.state!=='draft')fail('التحويل ليس مسودة',409);move(u,t.source_id,t.part_id,-t.qty,'transfer_dispatch',tid);run("UPDATE transfers SET state='dispatched' WHERE id=?",tid);}else if(op==='cancel'){if(t.state!=='draft')fail('يمكن إلغاء المسودة فقط',409);run("UPDATE transfers SET state='cancelled' WHERE id=?",tid);}else{if(!['dispatched','partial'].includes(t.state))fail('التحويل ليس قيد الاستلام',409);const qty=integer(b.qty,'المستلم');if(qty>t.qty-t.received)fail('المستلم يتجاوز المتبقي',409);move(u,t.destination_id,t.part_id,qty,'transfer_receive',tid);run('UPDATE transfers SET received=?,state=? WHERE id=?',t.received+qty,t.received+qty===t.qty?'received':'partial',tid);}audit(u,`transfer.${op}`,tid,b);return {id:tid};}
    if(method==='GET'&&route==='/api/audit'){role(u,['admin']);return {items:all('SELECT a.*,u.name actor_name FROM audit a JOIN users u ON u.id=a.actor ORDER BY a.rowid DESC LIMIT 200')};}
    fail('المسار غير موجود',404);
  }
  const server=http.createServer(async(req,res)=>{
    const headers={'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Cache-Control':'no-store','X-Frame-Options':'DENY','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"};
    const send=(code,value,extra={})=>{res.writeHead(code,{...headers,'Content-Type':'application/json; charset=utf-8',...extra});res.end(JSON.stringify(value));};
    try{
      const host=req.headers.host??'';
      if(!/^127\.0\.0\.1:\d+$/.test(host))return send(403,{error:'استخدم عنوان 127.0.0.1 المحلي'});
      const url=new URL(req.url,`http://${host}`);
      if(!url.pathname.startsWith('/api/')){
        const file={'/':'index.html','/app.js':'app.js','/style.css':'style.css','/business.js':'business.js','/money.js':'money.js','/parts-demo.csv':'../samples/parts-demo.csv'}[url.pathname];
        if(req.method!=='GET'||!file)return send(404,{error:'غير موجود'});
        res.writeHead(200,{...headers,'Content-Type':file.endsWith('.js')?'text/javascript; charset=utf-8':file.endsWith('.css')?'text/css; charset=utf-8':file.endsWith('.csv')?'text/csv; charset=utf-8':'text/html; charset=utf-8'});return res.end(readFileSync(path.join(root,'public',file)));
      }
      let b={};
      if(req.method==='GET'&&url.pathname==='/api/info')return send(200,{demo:options.seedDemo!==false,currency:'JOD',version:'0.2.0'});
      if(!['GET','HEAD'].includes(req.method)){
        if(req.headers.origin!==`http://${host}`)return send(403,{error:'مصدر الطلب غير مسموح'});
        if(!req.headers['content-type']?.startsWith('application/json'))fail('JSON مطلوب',415);
        let body='';for await(const chunk of req){body+=chunk;if(Buffer.byteLength(body)>1500000)fail('حجم الطلب يتجاوز الحد',413);}
        try{b=JSON.parse(body||'{}');}catch{fail('JSON غير صالح',400);}if(!b||typeof b!=='object'||Array.isArray(b))fail('جسم الطلب غير صالح',400);
      }
      if(req.method==='POST'&&url.pathname==='/api/login'){
        const address=req.socket.remoteAddress;const hit=attempts.get(address)??{count:0,until:Date.now()+60000};if(hit.until<Date.now()){hit.count=0;hit.until=Date.now()+60000;}attempts.set(address,hit);if(++hit.count>20)fail('محاولات كثيرة؛ انتظر دقيقة',429);
        const u=typeof b.username==='string'?one('SELECT * FROM users WHERE username=?',b.username):null;
        if(typeof b.password!=='string'||b.password.length>200||!u||!u.enabled||!timingSafeEqual(hashPass(b.password,u.salt),u.password))fail('اسم المستخدم أو كلمة المرور غير صحيحة',401);
        const token=randomBytes(32).toString('hex'),csrf=randomBytes(24).toString('hex');sessions.set(token,{uid:u.id,version:u.auth_version,csrf,expires:Date.now()+8*3600000});return send(200,{csrf,user:{id:u.id,name:u.name,role:u.role}},{'Set-Cookie':`sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800`});
      }
      const token=req.headers.cookie?.split(';').map(x=>x.trim()).find(x=>x.startsWith('sid='))?.slice(4);
      const session=sessions.get(token);if(!session||session.expires<Date.now()){sessions.delete(token);return send(401,{error:'يرجى تسجيل الدخول'});}
      const u=one('SELECT * FROM users WHERE id=?',session.uid);if(!u||!u.enabled||session.version!==u.auth_version)fail('الجلسة غير صالحة؛ أعد تسجيل الدخول',401);
      access.authorize(u,req.method,url,b);commerce.authorize(u,req.method,url,b);
      if(req.method==='GET'&&url.pathname==='/api/me')return send(200,{csrf:session.csrf,user:{id:u.id,name:u.name,role:u.role}});
      if(req.method==='GET')return send(200,await action(req.method,url,b,u));
      if(req.headers['x-csrf-token']!==session.csrf)fail('رمز الجلسة غير صالح؛ أعد الدخول',403);
      if(req.method==='POST'&&url.pathname==='/api/logout'){sessions.delete(token);return send(200,{ok:true},{'Set-Cookie':'sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0'});}
      const key=req.headers['idempotency-key'];if(typeof key!=='string'||key.length<8||key.length>128)fail('مفتاح إعادة الطلب مطلوب');
      const digest=createHash('sha256').update(`${req.method}:${url.pathname}:${JSON.stringify(b)}`).digest('hex');
      db.exec('BEGIN IMMEDIATE');
      try{
        const previous=one('SELECT * FROM requests WHERE key=?',key);
        if(previous){if(previous.user_id!==u.id||previous.hash!==digest)fail('مفتاح الطلب مستخدم بمحتوى مختلف',409);db.exec('COMMIT');return send(200,JSON.parse(previous.response));}
        const result=await action(req.method,url,b,u);run('INSERT INTO requests VALUES(?,?,?,?)',key,u.id,digest,JSON.stringify(result));db.exec('COMMIT');send(200,result);
      }catch(e){db.exec('ROLLBACK');throw e;}
    }catch(e){const constraint=/UNIQUE constraint/.test(e.message);send(e.status??(constraint?409:500),{error:e.status?e.message:constraint?'يوجد سجل بنفس المفتاح؛ راجع التكرار':'حدث خطأ داخلي',request_id:id()});if(!e.status&&!constraint)console.error(e);}
  });
  return {server,db,reconcile,close:()=>{server.close();db.close();}};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const app=createApp(process.env.ERP_DB||undefined,{seedDemo:process.env.ERP_DEMO!=='0'});const port=Number(process.env.PORT||4317);
  app.server.listen(port,'127.0.0.1',()=>console.log(`AutoParts ERP: http://127.0.0.1:${port}`));
  const stop=()=>app.server.close(()=>{app.db.close();process.exit(0);});process.on('SIGINT',stop);process.on('SIGTERM',stop);
}
