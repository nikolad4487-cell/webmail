import {build} from 'esbuild';import {chromium} from 'playwright-core';
import {readFile} from 'node:fs/promises';import {createServer} from 'node:http';import {resolve} from 'node:path';import assert from 'node:assert/strict';
const root=resolve(import.meta.dirname,'../..');
const mock=`export const toError=e=>e.message;export const initials=s=>s.slice(0,2);
let domain={name:'mojfilm.hr',org:1,inbound:true,outbound:true,mailbox_backend:'imap'};
window.calls=[];
export async function api(url,method='GET',body){
 if(url==='/admin/organizations')return [{id:1,name:'WebmailHR'},{id:2,name:'MojFilm.hr'},{id:3,name:'NiksXP'}];
 if(url==='/admin/domains'&&method==='GET')return [domain];
 if(url==='/admin/domains'&&method==='POST')throw new Error('Domena ima povezane korisnike, sandučiće, aliase ili pošiljatelje. Za promjenu organizacije potreban je i prijenos povezanih podataka.');
 if(url==='/admin/domains/transfer-preview'){window.calls.push({url,body});return {...body,fromName:'WebmailHR',toName:body.org===2?'MojFilm.hr':'NiksXP',token:'a'.repeat(64),users:[{id:2,name:'Ana Korisnik',email:'ana@mojfilm.hr',role:'user'}],mailboxes:[{id:2,address:'ana@mojfilm.hr'}],aliases:1,senders:0,schools:window.schoolList||[],blockers:window.blocked?['Provjerite ovlasti druge organizacije.']:[]};}
 if(url==='/admin/domains/transfer'){window.calls.push({url,body});if(window.fail){window.fail=false;throw new Error('Podaci su se promijenili nakon pregleda. Ponovno pripremite prijenos.');}domain={...domain,org:body.org};return {ok:true};}
 return [];
}`;
const bundle=await build({stdin:{contents:`import React from 'react';import{createRoot}from'react-dom/client';import{Admin}from'./src/admin';createRoot(document.getElementById('root')).render(React.createElement(Admin,{session:{account:{name:'Root',email:'root@test',role:'root'},boxes:[],demo:false}}));`,resolveDir:root,loader:'tsx'},bundle:true,format:'esm',write:false,plugins:[{name:'fixture',setup(b){b.onResolve({filter:/^\.\/api$/},()=>({path:'api',namespace:'mock'}));b.onLoad({filter:/.*/,namespace:'mock'},()=>({contents:mock,loader:'js'}));b.onResolve({filter:/\?raw$/},a=>({path:resolve(a.resolveDir,a.path.slice(0,-4)),namespace:'raw'}));b.onLoad({filter:/.*/,namespace:'raw'},async a=>({contents:'export default '+JSON.stringify(await readFile(a.path,'utf8')),loader:'js'}));}}]});
const css=await readFile(root+'/src/style.css');const server=createServer((req,res)=>{if(req.url==='/app.js'){res.setHeader('Content-Type','text/javascript');res.end(bundle.outputFiles[0].contents);}else if(req.url==='/style.css'){res.setHeader('Content-Type','text/css');res.end(css);}else res.end('<html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>');});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
try{
 for(const width of [390,1366]){
  const page=await browser.newPage({viewport:{width,height:900}});const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:'+server.address().port+'/admin');await page.getByRole('button',{name:'Domene',exact:true}).click();await page.getByTitle('Uredi',{exact:true}).click();
  const modal=page.getByRole('dialog',{name:'Uredi zapis'}),org=modal.locator('select').first();await org.selectOption('2');
  await modal.getByRole('button',{name:'Spremi',exact:true}).click();await modal.getByText('Domena ima povezane korisnike',{exact:false}).waitFor();
  const auto=modal.getByRole('button',{name:'Automatski promijeni organizaciju korisnicima i domeni'});
  await auto.click();await modal.getByRole('heading',{name:'Potvrda prijenosa: mojfilm.hr'}).waitFor();
  assert.equal(await page.evaluate(()=>window.calls.some(c=>c.url.endsWith('/transfer'))),false);
  await modal.getByText('Korisnici koji se prenose (1)',{exact:true}).click();await modal.getByText('Ana Korisnik — ana@mojfilm.hr',{exact:true}).waitFor();
  const geometry=await modal.evaluate(e=>({width:e.clientWidth,scroll:e.scrollWidth}));assert(geometry.scroll<=geometry.width+1,'Modal overflow at '+width);
  await modal.getByRole('button',{name:'Odustani od prijenosa'}).click();assert.equal(await page.evaluate(()=>window.calls.some(c=>c.url.endsWith('/transfer'))),false);
  // Changing target discards a reviewed plan rather than applying it to another organization.
  await auto.click();await modal.getByRole('heading',{name:'Potvrda prijenosa: mojfilm.hr'}).waitFor();await org.selectOption('3');assert.equal(await modal.getByRole('button',{name:'Potvrdi prijenos domene i korisnika'}).count(),0);await org.selectOption('2');
  await page.evaluate(()=>window.blocked=true);await auto.click();await modal.getByRole('alert').getByText('Provjerite ovlasti druge organizacije.').waitFor();assert(await modal.getByRole('button',{name:'Potvrdi prijenos domene i korisnika'}).isDisabled());await modal.getByRole('button',{name:'Odustani od prijenosa'}).click();await page.evaluate(()=>window.blocked=false);
  await auto.click();await modal.getByRole('heading',{name:'Potvrda prijenosa: mojfilm.hr'}).waitFor();await page.evaluate(()=>window.fail=true);await modal.getByRole('button',{name:'Potvrdi prijenos domene i korisnika'}).click();await modal.getByRole('alert').getByText('Podaci su se promijenili',{exact:false}).waitFor();assert.equal(await modal.getByRole('button',{name:'Potvrdi prijenos domene i korisnika'}).count(),0);
  await page.evaluate(()=>window.schoolList=[{id:7,name:'Primjer škole'}]);
  await auto.click();await modal.getByRole('heading',{name:'Potvrda prijenosa: mojfilm.hr'}).waitFor();await modal.getByText('Škole koje se prenose (1)',{exact:true}).click();await modal.getByText('Primjer škole',{exact:true}).waitFor();await modal.getByText('Nastavnički PIN-ovi se ne mijenjaju.',{exact:false}).waitFor();await modal.getByRole('button',{name:'Potvrdi prijenos domene i korisnika'}).click();await page.getByRole('status').getByText('Domena mojfilm.hr i povezani podaci preneseni su u organizaciju MojFilm.hr.').waitFor();
  const sent=await page.evaluate(()=>window.calls.filter(c=>c.url.endsWith('/transfer')).at(-1).body);assert.deepEqual(sent,{name:'mojfilm.hr',fromOrg:1,org:2,token:'a'.repeat(64)});assert.deepEqual(errors,[]);await page.close();
 }
 console.log('Domain transfer browser checks passed at mobile and desktop widths.');
}finally{await browser.close();await new Promise(r=>server.close(r));}
