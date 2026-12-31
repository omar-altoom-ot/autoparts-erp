import { prepareCompany } from './company-init.mjs';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const prompt=createInterface({input:process.stdin,output:process.stdout});
let name;try{name=await prompt.question('Company name / اسم الشركة: ');}finally{prompt.close();}
const root=path.dirname(fileURLToPath(import.meta.url));
const result=prepareCompany(path.join(root,'data','live.sqlite'),name);
console.log('Clean company database prepared without demo products, customers or invoices.');
console.log('Username: '+result.username);
console.log('Temporary local password (shown once): '+result.password);
console.log('Store this password privately. Change it from My Account after login.');
console.log('Start: start-live.cmd -> http://127.0.0.1:4318');
console.log('Configure company details, inventory quantities/costs and permissions before use.');
