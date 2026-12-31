export function createCommerce(c) {
  const {db,one,all,run,fail,text,integer,id,now,audit,exists,role,access,quantity,move}=c;
  const today=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Amman',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  const safe=n=>{const b=BigInt(n);if(b<0n||b>1000000000000n)fail('المبلغ يتجاوز الحد المسموح');return Number(b);};
  const money=(v,name='المبلغ')=>{if(typeof v!=='string'||!/^\d{1,10}(\.\d{1,3})?$/.test(v))fail(`${name}: استخدم رقماً عشرياً حتى 3 منازل`);const [whole,fraction='']=v.split('.');return safe(BigInt(whole)*1000n+BigInt(fraction.padEnd(3,'0')));};
  const rounded=(value,multiplier,divisor)=>safe((BigInt(value)*BigInt(multiplier)+BigInt(divisor)/2n)/BigInt(divisor));
  const date=v=>{const d=v??today();if(typeof d!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(d)||d<'1900-01-01'||d>today()||Number.isNaN(Date.parse(d+'T12:00:00Z'))||new Date(d+'T12:00:00Z').toISOString().slice(0,10)!==d)fail('تاريخ محاسبي غير صالح أو مستقبلي');return d;};
  db.exec(`
    CREATE TABLE IF NOT EXISTS company_settings(id INTEGER PRIMARY KEY CHECK(id=1),name TEXT NOT NULL,currency TEXT NOT NULL CHECK(currency='JOD'),tax_bps INTEGER NOT NULL,closed_through TEXT NOT NULL DEFAULT '1900-01-01',address TEXT NOT NULL DEFAULT '',tax_number TEXT NOT NULL DEFAULT '');
    INSERT OR IGNORE INTO company_settings(id,name,currency,tax_bps) VALUES(1,'شركة تجريبية لقطع السيارات','JOD',1600);
    CREATE TABLE IF NOT EXISTS part_commercial(part_id TEXT PRIMARY KEY REFERENCES parts(id),price INTEGER NOT NULL DEFAULT 0 CHECK(price>=0),tax_bps INTEGER NOT NULL DEFAULT 1600 CHECK(tax_bps BETWEEN 0 AND 10000),selected INTEGER NOT NULL DEFAULT 0 CHECK(selected IN (0,1)));
    CREATE TABLE IF NOT EXISTS customers(id TEXT PRIMARY KEY,branch_id TEXT NOT NULL REFERENCES branches(id),name TEXT NOT NULL,phone TEXT NOT NULL DEFAULT '',credit_limit INTEGER NOT NULL DEFAULT 0 CHECK(credit_limit>=0),created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS accounts(code TEXT PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('asset','liability','equity','revenue','expense')),control INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS journals(id TEXT PRIMARY KEY,branch_id TEXT NOT NULL REFERENCES branches(id),entry_date TEXT NOT NULL,source_type TEXT NOT NULL,source_id TEXT NOT NULL,description TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'draft',actor TEXT NOT NULL REFERENCES users(id),created_at TEXT NOT NULL,UNIQUE(source_type,source_id));
    CREATE TABLE IF NOT EXISTS journal_lines(id TEXT PRIMARY KEY,journal_id TEXT NOT NULL REFERENCES journals(id),account_code TEXT NOT NULL REFERENCES accounts(code),debit INTEGER NOT NULL DEFAULT 0 CHECK(debit>=0),credit INTEGER NOT NULL DEFAULT 0 CHECK(credit>=0),CHECK((debit>0 AND credit=0) OR (credit>0 AND debit=0)));
    CREATE TABLE IF NOT EXISTS stock_values(branch_id TEXT NOT NULL REFERENCES branches(id),part_id TEXT NOT NULL REFERENCES parts(id),value INTEGER NOT NULL CHECK(value>=0),initialized_at TEXT NOT NULL,PRIMARY KEY(branch_id,part_id));
    CREATE TABLE IF NOT EXISTS transfer_values(transfer_id TEXT PRIMARY KEY REFERENCES transfers(id),total INTEGER NOT NULL,remaining INTEGER NOT NULL CHECK(remaining>=0));
    CREATE TABLE IF NOT EXISTS invoices(id TEXT PRIMARY KEY,number INTEGER NOT NULL UNIQUE,branch_id TEXT NOT NULL REFERENCES branches(id),customer_id TEXT NOT NULL REFERENCES customers(id),customer_name TEXT NOT NULL,company_snapshot TEXT NOT NULL,entry_date TEXT NOT NULL,subtotal INTEGER NOT NULL,discount INTEGER NOT NULL,tax INTEGER NOT NULL,total INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN ('posted','credited')),actor TEXT NOT NULL REFERENCES users(id),created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS invoice_lines(id TEXT PRIMARY KEY,invoice_id TEXT NOT NULL REFERENCES invoices(id),part_id TEXT NOT NULL REFERENCES parts(id),sku TEXT NOT NULL,name TEXT NOT NULL,qty INTEGER NOT NULL CHECK(qty>0),unit_price INTEGER NOT NULL,discount INTEGER NOT NULL,tax_bps INTEGER NOT NULL,net INTEGER NOT NULL,tax INTEGER NOT NULL,total INTEGER NOT NULL,cost INTEGER NOT NULL CHECK(cost>=0));
    CREATE TABLE IF NOT EXISTS payments(id TEXT PRIMARY KEY,invoice_id TEXT NOT NULL REFERENCES invoices(id),branch_id TEXT NOT NULL REFERENCES branches(id),amount INTEGER NOT NULL CHECK(amount>0),direction TEXT NOT NULL CHECK(direction IN ('in','out')),method TEXT NOT NULL CHECK(method IN ('cash','bank')),entry_date TEXT NOT NULL,reference TEXT NOT NULL,actor TEXT NOT NULL REFERENCES users(id),created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS credit_notes(id TEXT PRIMARY KEY,invoice_id TEXT NOT NULL UNIQUE REFERENCES invoices(id),entry_date TEXT NOT NULL,reason TEXT NOT NULL,total INTEGER NOT NULL,refund INTEGER NOT NULL,actor TEXT NOT NULL REFERENCES users(id),created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS journal_branch_date ON journals(branch_id,entry_date);
    CREATE INDEX IF NOT EXISTS invoice_branch_date ON invoices(branch_id,entry_date);
    CREATE INDEX IF NOT EXISTS invoice_customer ON invoices(customer_id,state);
    CREATE INDEX IF NOT EXISTS payments_invoice ON payments(invoice_id);
    CREATE TRIGGER IF NOT EXISTS journal_balance BEFORE UPDATE OF state ON journals WHEN NEW.state='posted' BEGIN
      SELECT CASE WHEN (SELECT COUNT(*) FROM journal_lines WHERE journal_id=NEW.id)<2 OR (SELECT COALESCE(SUM(debit-credit),0) FROM journal_lines WHERE journal_id=NEW.id)<>0 THEN RAISE(ABORT,'unbalanced journal') END;
    END;
    CREATE TRIGGER IF NOT EXISTS journal_locked_update BEFORE UPDATE ON journals WHEN OLD.state='posted' BEGIN SELECT RAISE(ABORT,'posted journal immutable'); END;
    CREATE TRIGGER IF NOT EXISTS journal_locked_delete BEFORE DELETE ON journals WHEN OLD.state='posted' BEGIN SELECT RAISE(ABORT,'posted journal immutable'); END;
    CREATE TRIGGER IF NOT EXISTS journal_line_locked_insert BEFORE INSERT ON journal_lines WHEN (SELECT state FROM journals WHERE id=NEW.journal_id)='posted' BEGIN SELECT RAISE(ABORT,'posted journal immutable'); END;
    CREATE TRIGGER IF NOT EXISTS journal_line_locked_update BEFORE UPDATE ON journal_lines WHEN (SELECT state FROM journals WHERE id=OLD.journal_id)='posted' OR (SELECT state FROM journals WHERE id=NEW.journal_id)='posted' BEGIN SELECT RAISE(ABORT,'posted journal immutable'); END;
    CREATE TRIGGER IF NOT EXISTS journal_line_locked_delete BEFORE DELETE ON journal_lines WHEN (SELECT state FROM journals WHERE id=OLD.journal_id)='posted' BEGIN SELECT RAISE(ABORT,'posted journal immutable'); END;
    CREATE TRIGGER IF NOT EXISTS invoice_lines_immutable_update BEFORE UPDATE ON invoice_lines BEGIN SELECT RAISE(ABORT,'invoice line immutable'); END;
    CREATE TRIGGER IF NOT EXISTS invoice_lines_immutable_delete BEFORE DELETE ON invoice_lines BEGIN SELECT RAISE(ABORT,'invoice line immutable'); END;
    CREATE TRIGGER IF NOT EXISTS payments_immutable_update BEFORE UPDATE ON payments BEGIN SELECT RAISE(ABORT,'payment immutable'); END;
    CREATE TRIGGER IF NOT EXISTS payments_immutable_delete BEFORE DELETE ON payments BEGIN SELECT RAISE(ABORT,'payment immutable'); END;
    CREATE TRIGGER IF NOT EXISTS journal_insert_draft BEFORE INSERT ON journals WHEN NEW.state<>'draft' BEGIN SELECT RAISE(ABORT,'journal must start as draft'); END;
    CREATE TRIGGER IF NOT EXISTS invoice_payload_locked BEFORE UPDATE ON invoices WHEN NEW.number<>OLD.number OR NEW.branch_id<>OLD.branch_id OR NEW.customer_id<>OLD.customer_id OR NEW.customer_name<>OLD.customer_name OR NEW.company_snapshot<>OLD.company_snapshot OR NEW.entry_date<>OLD.entry_date OR NEW.subtotal<>OLD.subtotal OR NEW.discount<>OLD.discount OR NEW.tax<>OLD.tax OR NEW.total<>OLD.total OR NEW.actor<>OLD.actor OR NEW.created_at<>OLD.created_at OR OLD.state='credited' BEGIN SELECT RAISE(ABORT,'invoice immutable'); END;
    CREATE TRIGGER IF NOT EXISTS invoice_delete_locked BEFORE DELETE ON invoices BEGIN SELECT RAISE(ABORT,'invoice immutable'); END;
    CREATE TABLE IF NOT EXISTS invoice_seals(invoice_id TEXT PRIMARY KEY REFERENCES invoices(id));
    CREATE TRIGGER IF NOT EXISTS invoice_line_insert_locked BEFORE INSERT ON invoice_lines WHEN EXISTS(SELECT 1 FROM invoice_seals WHERE invoice_id=NEW.invoice_id) BEGIN SELECT RAISE(ABORT,'invoice lines sealed'); END;
    INSERT OR IGNORE INTO invoice_seals SELECT id FROM invoices;
  `);
  if(!all('PRAGMA table_info(documents)').some(x=>x.name==='unit_cost_milli'))db.exec('ALTER TABLE documents ADD COLUMN unit_cost_milli INTEGER');
  if(!all('PRAGMA table_info(part_commercial)').some(x=>x.name==='price_initialized')){db.exec('ALTER TABLE part_commercial ADD COLUMN price_initialized INTEGER NOT NULL DEFAULT 0');run('UPDATE part_commercial SET price_initialized=1 WHERE price>0');}
  const chart=[['1000','الصندوق','asset',0],['1010','البنك','asset',0],['1100','ذمم العملاء','asset',1],['1200','مخزون الفروع','asset',1],['1210','مخزون بالطريق','asset',1],['1300','جاري بين الفروع','asset',1],['2100','ضريبة مخرجات','liability',1],['2200','بضاعة مستلمة غير مفوترة','liability',1],['3000','أرصدة افتتاحية / حقوق ملكية','equity',0],['4000','إيرادات المبيعات','revenue',1],['4100','إيرادات أخرى','revenue',0],['5000','تكلفة البضاعة المباعة','expense',1],['5100','فروقات مخزون ومصروفات','expense',0]];
  for(const row of chart)run('INSERT OR IGNORE INTO accounts VALUES(?,?,?,?)',...row);
  run('INSERT OR IGNORE INTO part_commercial(part_id,tax_bps) SELECT id,? FROM parts',one('SELECT tax_bps FROM company_settings WHERE id=1').tax_bps);
  const settings=()=>one('SELECT * FROM company_settings WHERE id=1');
  const open=d=>{if(d<=settings().closed_through)fail('الفترة المحاسبية مغلقة؛ استخدم تاريخاً مفتوحاً',409);};
  function journal(u,branch,d,source_type,source_id,description,lines) {
    open(d);access.requireBranch(u,branch);
    const clean=lines.filter(l=>l.debit||l.credit);
    let debit=0n,credit=0n;
    for(const l of clean){existsAccount(l.account);if(!Number.isSafeInteger(l.debit??0)||!Number.isSafeInteger(l.credit??0)||(l.debit??0)<0||(l.credit??0)<0||!((l.debit>0&&!l.credit)||(l.credit>0&&!l.debit)))fail('سطر قيد غير صالح');debit+=BigInt(l.debit??0);credit+=BigInt(l.credit??0);}
    if(clean.length<2||debit!==credit)fail('القيد غير متوازن');safe(debit);
    const jid=id();run('INSERT INTO journals VALUES(?,?,?,?,?,?,\'draft\',?,?)',jid,branch,d,source_type,source_id,description,u.id,now());
    for(const l of clean)run('INSERT INTO journal_lines VALUES(?,?,?,?,?)',id(),jid,l.account,l.debit??0,l.credit??0);
    run("UPDATE journals SET state='posted' WHERE id=?",jid);return jid;
  }
  const existsAccount=code=>one('SELECT * FROM accounts WHERE code=?',code)||fail('حساب محاسبي غير موجود');
  const pair=(dr,cr,amount)=>[{account:dr,debit:amount},{account:cr,credit:amount}];
  const value=(branch,part)=>one('SELECT * FROM stock_values WHERE branch_id=? AND part_id=?',branch,part);
  function commercial(part){return one('SELECT * FROM part_commercial WHERE part_id=?',part)??{part_id:part,price:0,tax_bps:settings().tax_bps,selected:0,price_initialized:0};}
  function paid(invoice){return one("SELECT COALESCE(SUM(CASE direction WHEN 'in' THEN amount ELSE -amount END),0) total FROM payments WHERE invoice_id=?",invoice).total;}
  function due(customer){return one("SELECT COALESCE(SUM(total),0) total FROM invoices WHERE customer_id=? AND state='posted'",customer).total-one("SELECT COALESCE(SUM(CASE p.direction WHEN 'in' THEN p.amount ELSE -p.amount END),0) total FROM payments p JOIN invoices i ON i.id=p.invoice_id WHERE i.customer_id=? AND i.state='posted'",customer).total;}
  function fullInvoice(u,iid){const i=exists('invoices',iid);access.requireBranch(u,i.branch_id);const lines=all('SELECT * FROM invoice_lines WHERE invoice_id=? ORDER BY rowid',iid).map(l=>{if(!['admin','accountant'].includes(u.role)){const {cost,...publicLine}=l;return publicLine;}return l;});return {...i,company_snapshot:JSON.parse(i.company_snapshot),paid:paid(iid),due:i.state==='posted'?i.total-paid(iid):0,lines,payments:all('SELECT * FROM payments WHERE invoice_id=? ORDER BY rowid',iid),credit:one('SELECT * FROM credit_notes WHERE invoice_id=?',iid)??null,branch_name:exists('branches',i.branch_id).name};}
  function authorize(u,method,url,b){
    const p=url.pathname;
    if(/^\/api\/(sales|customers)(\/|$)/.test(p))role(u,['admin','sales','accountant']);
    if(p.startsWith('/api/finance'))role(u,['admin','accountant']);
    if(p.startsWith('/api/commercial')&&method!=='GET')role(u,['admin','catalog','accountant']);
    if(p==='/api/company'&&method!=='GET')role(u,['admin']);
    if(b.branch_id)access.requireBranch(u,b.branch_id);
    const iid=/^\/api\/sales\/invoices\/([^/]+)/.exec(p)?.[1];if(iid)access.requireBranch(u,exists('invoices',iid).branch_id);
  }
  function costMovement(u,branch,part,delta,kind,reference,options={}){
    const current=value(branch,part);let transfer;
    if(kind==='transfer_dispatch'){
      transfer=exists('transfers',reference);const dest=value(transfer.destination_id,part);
      if(!!current!==!!dest)fail('هيئ قيمة المخزون في الفرعين قبل تحويل مخزون مُقيّم',409);
    }
    if(kind==='sale'&&!current)fail('يلزم تهيئة تكلفة القطعة بهذا الفرع قبل البيع',409);
    if(!current){if(kind==='transfer_receive'&&one('SELECT transfer_id FROM transfer_values WHERE transfer_id=?',reference))fail('تكلفة التحويل تحتاج تهيئة الوجهة',409);return {cost:null};}
    open(today());
    const oldQty=quantity(branch,part);let amount=0;
    if(delta<0){if(-delta>oldQty)fail('رصيد غير كافٍ',409);amount=oldQty===-delta?current.value:rounded(current.value,-delta,oldQty);}
    else if(kind==='sale_return')amount=safe(options.cost);
    else if(kind==='transfer_receive'){
      transfer=exists('transfers',reference);const tv=one('SELECT * FROM transfer_values WHERE transfer_id=?',reference);if(!tv)fail('قيمة التحويل غير معروفة',409);
      amount=delta===transfer.qty-transfer.received?tv.remaining:rounded(tv.remaining,delta,transfer.qty-transfer.received);
      run('UPDATE transfer_values SET remaining=remaining-? WHERE transfer_id=?',amount,reference);
    }else{
      const cost=exists('documents',reference).unit_cost_milli;
      if(cost===null)fail('المخزون مُقيّم؛ أدخل تكلفة الوحدة لهذه الزيادة');amount=safe(BigInt(cost)*BigInt(delta));
    }
    const updated=delta<0?current.value-amount:safe(BigInt(current.value)+BigInt(amount));
    if(updated<0)fail('قيمة مخزون غير كافية',409);
    run('UPDATE stock_values SET value=? WHERE branch_id=? AND part_id=?',updated,branch,part);
    if(kind==='transfer_dispatch')run('INSERT INTO transfer_values VALUES(?,?,?)',reference,amount,amount);
    if(amount&&kind==='transfer_receive') {
      journal(u,transfer.source_id,today(),'stock-transfer-source',reference+':'+id(),'تسوية قيمة استلام تحويل',pair('1300','1210',amount));
      journal(u,branch,today(),'stock-transfer-destination',reference+':'+id(),'استلام قيمة تحويل بين الفروع',pair('1200','1300',amount));
    } else if(amount&&kind!=='sale'&&kind!=='sale_return'){
      const dr=kind==='transfer_dispatch'?'1210':delta>0?'1200':'5100';
      const cr=kind==='transfer_dispatch'?'1200':delta<0?'1200':kind==='receipt'?'2200':'5100';
      journal(u,branch,today(),'stock',reference+':'+branch+':'+id(),`حركة مخزون ${kind}`,pair(dr,cr,amount));
    }
    return {cost:amount};
  }
  function invoiceInput(b){
    const br=exists('branches',b.branch_id);if(!br.initialized)fail('رصيد الفرع غير مهيأ');
    const customer=exists('customers',b.customer_id);if(customer.branch_id!==br.id)fail('العميل تابع لفرع آخر');
    if(!Array.isArray(b.lines)||!b.lines.length||b.lines.length>100)fail('الفاتورة من 1 إلى 100 سطر');
    const seen=new Set();
    const lines=b.lines.map(l=>{const p=exists('parts',l.part_id);if(!p.active)fail('القطعة مؤرشفة');if(seen.has(p.id))fail('اجمع كمية القطعة المكررة بسطر واحد');seen.add(p.id);
      const config=commercial(p.id),qty=integer(l.qty,'الكمية');if(l.unit_price===undefined&&!config.price_initialized)fail('سعر المنتج غير مهيأ؛ حدد سعر الوحدة صراحة');const price=l.unit_price===undefined?config.price:money(l.unit_price,'سعر الوحدة');
      const gross=safe(BigInt(qty)*BigInt(price)),discount=money(l.discount??'0','خصم السطر');if(discount>gross)fail('الخصم يتجاوز قيمة السطر');
      const net=gross-discount,tax=rounded(net,config.tax_bps,10000),total=safe(BigInt(net)+BigInt(tax));
      return {part_id:p.id,sku:p.sku,name:p.name,qty,unit_price:price,discount,tax_bps:config.tax_bps,net,tax,total};});
    const sum=k=>safe(lines.reduce((s,l)=>s+BigInt(l[k]),0n));
    const net=sum('net'),tax=sum('tax'),total=sum('total'),discount=sum('discount');
    if(!total)fail('لا يمكن ترحيل فاتورة إجماليها صفر');
    const entry_date=date(b.entry_date);if(entry_date!==today())fail('حركات بيع المخزون بتاريخ اليوم فقط؛ الترحيل التاريخي يحتاج إعادة احتساب تكلفة غير مدعومة');
    return {branch_id:br.id,customer_id:customer.id,customer_name:customer.name,entry_date,lines,subtotal:net+discount,discount,tax,total};
  }
  function payment(u,invoice,amount,method,d,reference,direction='in'){
    if(!['cash','bank'].includes(method))fail('اختر نقداً أو بنكاً');if(!amount)fail('الدفعة أكبر من صفر');
    if(d<invoice.entry_date)fail('لا تُسجل دفعة قبل تاريخ الفاتورة');
    const pid=id();run('INSERT INTO payments VALUES(?,?,?,?,?,?,?,?,?,?)',pid,invoice.id,invoice.branch_id,amount,direction,method,d,reference,u.id,now());
    const asset=method==='cash'?'1000':'1010';journal(u,invoice.branch_id,d,'payment',pid,direction==='in'?'قبض فاتورة':'رد مبلغ لعميل',direction==='in'?pair(asset,'1100',amount):pair('1100',asset,amount));return pid;
  }
  function reports(u,q){
    const scope=access.placeholders(u);let filter=`j.branch_id IN (${scope.sql})`,args=[...scope.ids];
    if(q.branch_id){access.requireBranch(u,q.branch_id);filter+=' AND j.branch_id=?';args.push(q.branch_id);}
    if(q.from){filter+=' AND j.entry_date>=?';args.push(date(q.from));}if(q.to){filter+=' AND j.entry_date<=?';args.push(date(q.to));}
    const trial=all(`SELECT a.*,COALESCE(SUM(l.debit),0) debit,COALESCE(SUM(l.credit),0) credit FROM accounts a LEFT JOIN (SELECT l.* FROM journal_lines l JOIN journals j ON j.id=l.journal_id WHERE j.state='posted' AND ${filter}) l ON l.account_code=a.code GROUP BY a.code ORDER BY a.code`,...args).map(a=>({...a,balance:a.debit-a.credit}));
    const journals=all(`SELECT j.*,b.name branch_name,u.name actor_name FROM journals j JOIN branches b ON b.id=j.branch_id JOIN users u ON u.id=j.actor WHERE j.state='posted' AND ${filter} ORDER BY j.rowid DESC LIMIT 200`,...args).map(j=>({...j,lines:all('SELECT l.*,a.name account_name FROM journal_lines l JOIN accounts a ON a.code=l.account_code WHERE journal_id=?',j.id)}));
    const balance=code=>trial.find(a=>a.code===code)?.balance??0;
    const income=trial.filter(a=>a.kind==='revenue').reduce((s,a)=>s-a.balance,0),expenses=trial.filter(a=>a.kind==='expense').reduce((s,a)=>s+a.balance,0);
    const scoped=q.branch_id?[q.branch_id]:scope.ids;const ph=scoped.length?scoped.map(()=>'?').join(','):'NULL';
    const receivables=all(`SELECT i.*,c.phone FROM invoices i JOIN customers c ON c.id=i.customer_id WHERE i.branch_id IN (${ph}) AND i.state='posted' ORDER BY i.entry_date`,...scoped).map(i=>({...i,due:i.total-paid(i.id)})).filter(i=>i.due>0);
    const controls=scoped.map(branch=>{
      const gl=code=>one("SELECT COALESCE(SUM(l.debit-l.credit),0) total FROM journal_lines l JOIN journals j ON j.id=l.journal_id WHERE j.state='posted' AND j.branch_id=? AND l.account_code=?",branch,code).total;
      const inventory=one('SELECT COALESCE(SUM(value),0) total FROM stock_values WHERE branch_id=?',branch).total;
      const transit=one('SELECT COALESCE(SUM(v.remaining),0) total FROM transfer_values v JOIN transfers t ON t.id=v.transfer_id WHERE t.source_id=?',branch).total;
      const ar=receivables.filter(i=>i.branch_id===branch).reduce((s,i)=>s+i.due,0);
      const unvalued=one('SELECT COUNT(*) n FROM balances b LEFT JOIN stock_values v ON v.branch_id=b.branch_id AND v.part_id=b.part_id WHERE b.branch_id=? AND b.qty>0 AND v.part_id IS NULL',branch).n;
      return {branch_id:branch,branch_name:exists('branches',branch).name,inventory_diff:gl('1200')-inventory,transit_diff:gl('1210')-transit,receivables_diff:gl('1100')-ar,unvalued};
    });
    return {trial,journals,receivables,receivables_as_of:today(),controls,totals:{debit:trial.reduce((s,a)=>s+a.debit,0),credit:trial.reduce((s,a)=>s+a.credit,0),income,expenses,profit:income-expenses,cash:balance('1000'),bank:balance('1010')},settings:settings(),accounts:all('SELECT * FROM accounts ORDER BY code')};
  }
  function action(method,url,b,u){
    const p=url.pathname,q=Object.fromEntries(url.searchParams);authorize(u,method,url,b);
    if(method==='GET'&&p==='/api/company')return settings();
    if(method==='PATCH'&&p==='/api/company'){
      const s=settings(),closed=b.closed_through===undefined?s.closed_through:date(b.closed_through);
      if(closed<s.closed_through)fail('إعادة فتح الفترات المغلقة غير مدعومة');
      run('UPDATE company_settings SET name=?,address=?,tax_number=?,tax_bps=?,closed_through=? WHERE id=1',text(b.name,'اسم الشركة'),String(b.address??'').slice(0,500),String(b.tax_number??'').slice(0,100),integer(b.tax_bps??s.tax_bps,'نسبة الضريبة',0,10000),closed);
      audit(u,'company.update','company',{...b});return settings();
    }
    if(method==='GET'&&p==='/api/commercial')return {items:all('SELECT p.id,p.sku,p.name,COALESCE(c.price,0) price,COALESCE(c.tax_bps,1600) tax_bps,COALESCE(c.selected,0) selected,COALESCE(c.price_initialized,0) price_initialized FROM parts p LEFT JOIN part_commercial c ON c.part_id=p.id WHERE p.active=1 ORDER BY p.sku'),currency:'JOD'};
    if(method==='PATCH'&&/^\/api\/commercial\/[^/]+$/.test(p)){
      const pid=p.split('/')[3];exists('parts',pid);const price=money(b.price,'سعر الوحدة قبل الضريبة'),tax=integer(b.tax_bps,'نسبة الضريبة',0,10000);
      run('INSERT INTO part_commercial(part_id,price,tax_bps,selected,price_initialized) VALUES(?,?,?,?,1) ON CONFLICT(part_id) DO UPDATE SET price=excluded.price,tax_bps=excluded.tax_bps,selected=excluded.selected,price_initialized=1',pid,price,tax,b.selected===true?1:0);audit(u,'commercial.update',pid,{price,tax_bps:tax,selected:b.selected===true});return {id:pid};
    }
    if(method==='GET'&&p==='/api/customers'){
      const scope=access.placeholders(u);return {items:all(`SELECT c.*,b.name branch_name FROM customers c JOIN branches b ON b.id=c.branch_id WHERE c.branch_id IN (${scope.sql}) ORDER BY c.name`,...scope.ids).map(x=>({...x,due:due(x.id)}))};
    }
    if(method==='POST'&&p==='/api/customers'){
      const creditLimit=money(b.credit_limit??'0','حد الائتمان');if(creditLimit>0)role(u,['admin','accountant']);
      const cid=id();run('INSERT INTO customers VALUES(?,?,?,?,?,?)',cid,b.branch_id,text(b.name,'اسم العميل'),String(b.phone??'').slice(0,50),money(b.credit_limit??'0','حد الائتمان'),now());audit(u,'customer.create',cid,{branch:b.branch_id});return {id:cid};
    }
    if(method==='POST'&&p==='/api/sales/preview')return invoiceInput(b);
    if(method==='GET'&&p==='/api/sales/invoices'){
      const scope=access.placeholders(u);return {items:all(`SELECT i.*,b.name branch_name FROM invoices i JOIN branches b ON b.id=i.branch_id WHERE i.branch_id IN (${scope.sql}) ORDER BY i.number DESC LIMIT 200`,...scope.ids).map(i=>({...i,paid:paid(i.id),due:i.state==='posted'?i.total-paid(i.id):0})),currency:'JOD'};
    }
    if(method==='GET'&&/^\/api\/sales\/invoices\/[^/]+$/.test(p))return fullInvoice(u,p.split('/')[4]);
    if(method==='POST'&&p==='/api/sales/invoices'){
      const invoice=invoiceInput(b);open(invoice.entry_date);
      const initial=money(b.paid??'0','الدفعة الأولى');if(initial>invoice.total)fail('الدفعة تتجاوز إجمالي الفاتورة');
      const customer=exists('customers',invoice.customer_id);if(due(customer.id)+invoice.total-initial>customer.credit_limit)fail('المبلغ الآجل يتجاوز حد ائتمان العميل',409);
      const iid=id(),number=one('SELECT COALESCE(MAX(number),0)+1 n FROM invoices').n;let cost=0;
      run('INSERT INTO invoices VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',iid,number,invoice.branch_id,invoice.customer_id,invoice.customer_name,JSON.stringify(settings()),invoice.entry_date,invoice.subtotal,invoice.discount,invoice.tax,invoice.total,'posted',u.id,now());
      for(const l of invoice.lines){const result=move(u,invoice.branch_id,l.part_id,-l.qty,'sale',iid);cost=safe(BigInt(cost)+BigInt(result.cost));run('INSERT INTO invoice_lines VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',id(),iid,l.part_id,l.sku,l.name,l.qty,l.unit_price,l.discount,l.tax_bps,l.net,l.tax,l.total,result.cost);}
      journal(u,invoice.branch_id,invoice.entry_date,'invoice',iid,`فاتورة بيع INV-${String(number).padStart(6,'0')}`,[{account:'1100',debit:invoice.total},{account:'4000',credit:invoice.subtotal-invoice.discount},{account:'2100',credit:invoice.tax},...pair('5000','1200',cost)]);
      if(initial)payment(u,{...invoice,id:iid},initial,b.method??'cash',invoice.entry_date,'دفعة عند البيع');
      run('INSERT INTO invoice_seals VALUES(?)',iid);audit(u,'invoice.post',iid,{branch:invoice.branch_id,total:invoice.total});return fullInvoice(u,iid);
    }
    if(method==='POST'&&/^\/api\/sales\/invoices\/[^/]+\/payments$/.test(p)){
      const i=exists('invoices',p.split('/')[4]);if(i.state!=='posted')fail('الفاتورة مصححة بإشعار دائن',409);
      const amount=money(b.amount),remaining=i.total-paid(i.id);if(amount>remaining)fail('الدفعة تتجاوز المتبقي',409);
      const pid=payment(u,i,amount,b.method,date(b.entry_date),String(b.reference??'').slice(0,300));audit(u,'payment.receive',pid,{invoice:i.id,branch:i.branch_id,amount});return fullInvoice(u,i.id);
    }
    if(method==='POST'&&/^\/api\/sales\/invoices\/[^/]+\/credit$/.test(p)){
      role(u,['admin','accountant']);const i=exists('invoices',p.split('/')[4]);if(i.state!=='posted')fail('صدر إشعار دائن لهذه الفاتورة',409);
      const d=date(b.entry_date);if(d!==today())fail('إرجاع المخزون بتاريخ اليوم فقط');open(d);const reason=text(b.reason,'سبب الإرجاع',500),cid=id(),refund=paid(i.id);
      const lines=all('SELECT * FROM invoice_lines WHERE invoice_id=?',i.id);let cost=0;
      for(const l of lines){move(u,i.branch_id,l.part_id,l.qty,'sale_return',cid,{cost:l.cost});cost+=l.cost;}
      journal(u,i.branch_id,d,'credit',cid,'إرجاع كامل لفاتورة '+i.number,[{account:'4000',debit:i.subtotal-i.discount},{account:'2100',debit:i.tax},{account:'1100',credit:i.total},...pair('1200','5000',cost)]);
      if(refund)payment(u,i,refund,b.method??'cash',d,'رد مبلغ إشعار دائن '+cid,'out');
      run('INSERT INTO credit_notes VALUES(?,?,?,?,?,?,?,?)',cid,i.id,d,reason,i.total,refund,u.id,now());run("UPDATE invoices SET state='credited' WHERE id=?",i.id);audit(u,'invoice.credit',cid,{invoice:i.id,branch:i.branch_id,refund});return fullInvoice(u,i.id);
    }
    if(method==='GET'&&p==='/api/finance')return reports(u,q);
    if(method==='GET'&&p==='/api/finance/valuation'){
      const scope=access.placeholders(u);return {items:all(`SELECT b.id branch_id,b.name branch_name,p.id part_id,p.name,p.sku,COALESCE(q.qty,0) qty,v.value,v.initialized_at FROM branches b CROSS JOIN parts p LEFT JOIN balances q ON q.branch_id=b.id AND q.part_id=p.id LEFT JOIN stock_values v ON v.branch_id=b.id AND v.part_id=p.id WHERE b.id IN (${scope.sql}) AND b.initialized=1 AND p.active=1 ORDER BY b.rowid,p.sku`,...scope.ids)};
    }
    if(method==='POST'&&p==='/api/finance/valuation'){
      const br=exists('branches',b.branch_id);if(!br.initialized)fail('هيئ كميات الفرع أولاً');exists('parts',b.part_id);
      if(value(br.id,b.part_id))fail('قيمة افتتاحية موجودة؛ التعديل المالي المباشر غير مسموح',409);
      if(one("SELECT id FROM transfers WHERE part_id=? AND state IN ('dispatched','partial') AND (source_id=? OR destination_id=?)",b.part_id,br.id,br.id))fail('أكمل التحويلات بالطريق قبل تهيئة التكلفة',409);
      const amount=safe(BigInt(money(b.unit_cost,'تكلفة الوحدة الافتتاحية'))*BigInt(quantity(br.id,b.part_id)));
      run('INSERT INTO stock_values VALUES(?,?,?,?)',br.id,b.part_id,amount,now());
      if(amount)journal(u,br.id,today(),'valuation',br.id+':'+b.part_id,'قيمة مخزون افتتاحية',pair('1200','3000',amount));
      audit(u,'valuation.initialize',br.id+':'+b.part_id,{branch:br.id,part:b.part_id,amount});return {value:amount};
    }
    if(method==='POST'&&p==='/api/finance/journals'){
      if(!Array.isArray(b.lines)||b.lines.length<2||b.lines.length>100)fail('القيد من 2 إلى 100 سطر');
      const lines=b.lines.map(l=>{const a=existsAccount(l.account);if(a.control)fail('الحساب مرتبط بسجل فرعي؛ استخدم مستنده بدلاً من القيد اليدوي');return {account:a.code,debit:money(l.debit??'0'),credit:money(l.credit??'0')};});
      const jid=journal(u,b.branch_id,date(b.entry_date),'manual',id(),text(b.description,'وصف القيد',500),lines);audit(u,'journal.post',jid,{branch:b.branch_id});return {id:jid};
    }
    return undefined;
  }
  return {action,authorize,commercial,costMovement,money,today,value,settings};
}
