'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {chromium}=require('playwright');

// Generate an actual, deterministic PDF binary, not a text-extraction mock.
// All values are fabricated. ASCII date/head and slip rows exercise the
// production parser's numeric header fallback without requiring CJK fonts.
function makePdf(pages){
  const objects=[];
  objects[1]='<< /Type /Catalog /Pages 2 0 R >>';
  objects[3]='<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  const kids=[];
  pages.forEach((lines,i)=>{
    const pageId=4+i*2,bodyId=pageId+1;
    kids.push(pageId+' 0 R');
    const body=lines.map((line,j)=>'BT /F1 12 Tf 40 '+(780-j*20)+' Td ('+String(line).replace(/([\\()])/g,'\\$1')+') Tj ET').join('\n')+'\n';
    objects[pageId]='<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents '+bodyId+' 0 R >>';
    objects[bodyId]='<< /Length '+Buffer.byteLength(body)+' >>\nstream\n'+body+'endstream';
  });
  objects[2]='<< /Type /Pages /Kids ['+kids.join(' ')+'] /Count '+kids.length+' >>';
  let pdf='%PDF-1.4\n';
  const offsets=[0];
  for(let i=1;i<objects.length;i++){offsets[i]=Buffer.byteLength(pdf);pdf+=i+' 0 obj\n'+objects[i]+'\nendobj\n';}
  const xref=Buffer.byteLength(pdf);
  pdf+='xref\n0 '+objects.length+'\n0000000000 65535 f \n'+offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('');
  pdf+='trailer\n<< /Size '+objects.length+' /Root 1 0 R >>\nstartxref\n'+xref+'\n%%EOF\n';
  return Buffer.from(pdf,'ascii');
}
const day=(date,head,slips)=>[date+head,...slips.map((s,i)=>(10+i*10)+' SAMPLE '+s+' OK')];
const base='http://127.0.0.1:8765';
const month='202606',head='3810000199';
const s1='500000000001',s2='500000000002',s3='500000000003',s4='500000000004';
const first=makePdf([day('20260606',head,[s1]),day('20260606',head,[s2])]);
const second=makePdf([day('20260607',head,[s3])]);
const third=makePdf([day('20260606',head,[s4])]);

(async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    const context=await browser.newContext({acceptDownloads:true});
    // No production application page or live cloud service is ever used.
    // The only external-looking PDF.js asset requests are fulfilled locally.
    await context.route('**/*',async route=>{
      const url=new URL(route.request().url());
      if(url.origin===base&&url.pathname==='/delivery-current-test.html'){
        return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><select id="route-ym-select"></select><select id="route-company-select"></select><select id="route-type-select"></select><input id="route-search"><div id="route-pdf-upload-zone"><input type="file" id="route-pdf-file-input" accept=".pdf" multiple></div><div id="route-import-msg"></div><div id="route-kpi"></div><div id="route-diagnostic"></div><div id="route-result-count"></div><table><tbody id="route-tbody"></tbody></table><div id="route-card-grid"></div>'});
      }
      if(url.origin===base)return route.continue();
      const match=url.pathname.match(/\/(standard_fonts|cmaps)\/([^/]+)$/);
      if(match&&url.hostname==='cdnjs.cloudflare.com'){
        const file=path.join(process.cwd(),'node_modules','pdfjs-dist',match[1],match[2]);
        if(fs.existsSync(file))return route.fulfill({path:file,headers:{'access-control-allow-origin':'*'}});
      }
      return route.abort();
    });
    const page=await context.newPage();
    const pageErrors=[];
    page.on('pageerror',e=>pageErrors.push(e.message));
    await page.goto(base+'/delivery-current-test.html');
    // Real Registry, NormalizedSourceRepository, PipelineStatus, Normalizer,
    // Materializer, ledger and UI run unchanged. Only durable I/O is isolated.
    await page.evaluate(()=>{
      window.STATE={selYM:'202606',routeData:[{ym:'202605',routes:[]},{ym:'202606',routes:[],headPayments:[{test:'preserve'}]}],workerMaster:[],companyMaster:[]};
      window.CENTER={id:'SYNTHETIC',name:'TEST CENTER'};
      window.__testIO={rows:new Map(),cache:new Map(),writes:0,legacySaves:0,failManifest:false,failRead:false,failIndexOnce:false};
      const clone=x=>JSON.parse(JSON.stringify(x));
      window.CLOUD_REPOSITORY={
        async fetchRealtimeState(key){
          if(window.__testIO.failRead&&key.endsWith('DELIVERY_LIST::202606::manifest'))throw Error('synthetic CURRENT read failure');
          return window.__testIO.rows.has(key)?{payload:clone(window.__testIO.rows.get(key))}:null;
        },
        async pushRealtimeState(key,payload){
          window.__testIO.writes++;
          if(window.__testIO.failManifest&&key.endsWith('DELIVERY_LIST::202606::manifest'))return {ok:false,error:'synthetic manifest failure'};
          if(window.__testIO.failIndexOnce&&key.endsWith('DELIVERY_LIST::period_index')){
            window.__testIO.failIndexOnce=false;return {ok:false,error:'synthetic index failure'};
          }
          window.__testIO.rows.set(key,clone(payload));return {ok:true};
        }
      };
      window.STORAGE_REPOSITORY={
        save(){window.__testIO.legacySaves++;return true;},
        async getCached(kind,key){const value=window.__testIO.cache.get(kind+'|'+key);return value?clone(value):null;},
        async setCached(kind,key,value){window.__testIO.cache.set(kind+'|'+key,clone(value));return true;}
      };
      window.RESOLUTION_REPOSITORY={async load(){return {ok:true,decisions:[]};}};
      window.LEDGER={availableMonths:()=>STATE.routeData.map(x=>x.ym),buildMonth:ym=>({ym,routes:[],diagnostics:null}),invalidate(){}};
      window.WORKERS={all:()=>[],find:()=>null};
      window.UI={toast(){}};
    });
    for(const script of [
      'src/core/repository/registry.js','src/core/data_catalog/pipeline_status.js',
      'src/core/repository/normalized_source_repository.js','src/core/data_catalog/source_normalizer.js',
      'src/core/data_catalog/canonical_builder.js','src/core/data_catalog/canonical_materializer.js',
      'src/core/data_catalog/canonical_route_ledger.js','src/field/route_analysis.js'
    ])await page.addScriptTag({url:base+'/'+script});
    // Real PDF.js 4.4.168 runs in Chromium using the same production getDocument
    // path, with its worker served by the local test server instead of a CDN.
    await page.evaluate(async()=>{
      const lib=await import('/node_modules/pdfjs-dist/build/pdf.mjs');
      lib.GlobalWorkerOptions.workerSrc=location.origin+'/node_modules/pdfjs-dist/build/pdf.worker.mjs';
      window.pdfjsLib=lib;
      ROUTE_ANALYSIS_UI.setup();
      await ROUTE_ANALYSIS_UI.render();
    });
    async function importPdf(buffer,name='fixture.pdf',ym=month){
      return page.evaluate(async({data,name,ym})=>{
        const bytes=Uint8Array.from(atob(data),c=>c.charCodeAt(0));
        try{return await ROUTE_ANALYSIS_UI.importFiles([new File([bytes],name,{type:'application/pdf'})],ym);}
        catch(e){return {ok:false,error:e.message};}
      },{data:buffer.toString('base64'),name,ym});
    }
    async function snapshot(){
      return page.evaluate(async()=>{
        const current=await Repository.NormalizedSource.loadCurrent('DELIVERY_LIST','202606',{preferCache:false});
        const result=await CANONICAL_ROUTE_LEDGER.buildMonth('202606');
        const listed=await Repository.NormalizedSource.listPeriods('DELIVERY_LIST');
        const statuses=await DATA_PIPELINE_STATUS.load('202606','DELIVERY_LIST');
        const overall=await DATA_PIPELINE_STATUS.load('202606','ALL');
        return {id:current.batch?.batch_id||null,prior:current.batch?.supersedes_batch_id||null,
          keys:current.records.map(r=>[r.delivery_date,r.head_no,r.slip_no]),sourceIds:current.records.map(r=>r.source_record_id),
          manifest:current.manifest.batches.map(b=>[b.batch_id,b.revision_status,b.record_count]),periods:listed.periods,
          ledgerSource:result.source,routes:result.routes.map(r=>[r.date,r.headNumber,r.count,r.sales,r.payment,r.profitabilityConfirmed]),
          ui:document.querySelector('#route-result-count').textContent,diagnostic:document.querySelector('#route-diagnostic').textContent,
          month:document.querySelector('#route-ym-select').value,legacy:STATE.routeData,
          legacySaves:window.__testIO.legacySaves,writes:window.__testIO.writes,
          normalized:statuses.stages.NORMALIZED.status,cloud:statuses.stages.CLOUD.status,display:overall.stages.DISPLAY_SNAPSHOT.status};
      });
    }

    // First upload goes through the actual <input type=file> event.
    await page.locator('#route-pdf-file-input').setInputFiles({name:'synthetic-day-06.pdf',mimeType:'application/pdf',buffer:first});
    await page.waitForFunction(()=>document.querySelector('#route-import-msg')?.textContent.includes('CURRENT確認済 1ヶ月')&&document.querySelector('#route-result-count')?.textContent==='1件',null,{timeout:20000});
    const a=await snapshot();
    assert.ok(a.id);
    assert.deepEqual(a.keys,[['2026-06-06',head,s1],['2026-06-06',head,s2]]);
    assert.equal(a.ledgerSource,'CANONICAL');
    assert.deepEqual(a.routes,[['2026-06-06',head,2,null,null,false]]);
    assert.equal(a.normalized,'OK');assert.equal(a.cloud,'OK');assert.equal(a.display,'OK');
    assert.ok(a.periods.includes(month));assert.equal(a.month,month);
    assert.ok(a.diagnostic.includes('Canonical'));
    assert.equal(a.legacy.find(x=>x.ym===month).headPayments[0].test,'preserve');
    console.log('PASS: actual PDF.js binary, multi-page route, CURRENT manifest, materializer, ledger and displayed month');

    // Force an index failure once: CURRENT is committed and its month index
    // is repaired instead of making the user repeat the batch.
    await page.evaluate(()=>{window.__testIO.rows.delete('normalized_source_v1::DELIVERY_LIST::period_index');window.__testIO.failIndexOnce=true;});
    const r2=await importPdf(second,'synthetic-day-07.pdf');
    assert.equal(r2.ok,true);assert.equal(r2.addedRecords,1);
    const b=await snapshot();
    assert.notEqual(b.id,a.id);assert.equal(b.prior,a.id);
    assert.deepEqual(b.keys,[...a.keys,['2026-06-07',head,s3]]);
    assert.deepEqual(b.manifest.map(x=>x.slice(1)),[['SUPERSEDED',2],['CURRENT',3]]);
    assert.equal(b.routes.length,2);assert.equal(b.ui,'2件');
    assert.ok(b.periods.includes(month));assert.equal(new Set(b.sourceIds).size,3);
    console.log('PASS: separate daily PDF preserves previous day, reused head remains distinct, index repair and cache invalidation');

    const r3=await importPdf(third,'synthetic-day-06-extra.pdf');assert.equal(r3.ok,true);assert.equal(r3.addedRecords,1);
    const c=await snapshot();
    assert.deepEqual(c.keys,[...b.keys,['2026-06-06',head,s4]]);
    assert.equal(c.routes.find(x=>x[0]==='2026-06-06')[2],3);
    const dup=await importPdf(third,'renamed-duplicate.pdf');
    assert.equal(dup.ok,true);assert.equal(dup.unchangedMonths,1);assert.equal(dup.addedRecords,0);
    const repeated=await snapshot();
    assert.equal(repeated.id,c.id);assert.equal(repeated.writes,c.writes);assert.deepEqual(repeated.keys,c.keys);
    console.log('PASS: same-day additional slip merged; repeated identical PDF does not duplicate records or create another CURRENT');

    const wrong=await importPdf(makePdf([day('20260706',head,[s1])]),'wrong-month.pdf');
    assert.equal(wrong.ok,false);assert.ok(wrong.error.includes('一致しない'));
    const blank=await importPdf(makePdf([day('20260606',head,[])]),'header-only.pdf');
    assert.equal(blank.ok,false);assert.ok(blank.error.includes('原票明細'));
    const mixed=await page.evaluate(async({good,bad})=>{
      const file=(b,n)=>new File([Uint8Array.from(atob(b),c=>c.charCodeAt(0))],n,{type:'application/pdf'});
      try{return await ROUTE_ANALYSIS_UI.importFiles([file(good,'valid.pdf'),file(bad,'empty.pdf')],'202606');}
      catch(e){return {ok:false,error:e.message};}
    },{good:second.toString('base64'),bad:makePdf([day('20260606',head,[])]).toString('base64')});
    assert.equal(mixed.ok,false);
    const safe=await snapshot();assert.equal(safe.id,c.id);assert.equal(safe.writes,repeated.writes);assert.equal(safe.legacySaves,repeated.legacySaves);
    console.log('PASS: wrong month, header-only and mixed incomplete PDF selection do not persist any changes');

    await page.evaluate(()=>{window.__testIO.failRead=true;});
    const missingRead=await importPdf(makePdf([day('20260608',head,[s1])]),'read-failure.pdf');
    assert.equal(missingRead.ok,false);
    await page.evaluate(()=>{window.__testIO.failRead=false;});
    const afterRead=await snapshot();assert.equal(afterRead.id,c.id);assert.equal(afterRead.writes,safe.writes);
    await page.evaluate(()=>{window.__testIO.failManifest=true;});
    const notSaved=await importPdf(makePdf([day('20260608',head,[s1])]),'manifest-failure.pdf');
    assert.equal(notSaved.ok,false);
    await page.evaluate(()=>{window.__testIO.failManifest=false;});
    const failed=await snapshot();
    assert.equal(failed.id,c.id);assert.deepEqual(failed.keys,c.keys);assert.deepEqual(failed.legacy,safe.legacy);assert.equal(failed.legacySaves,safe.legacySaves);
    assert.equal(failed.normalized,'PARTIAL');assert.equal(failed.cloud,'FAILED');
    console.log('PASS: CURRENT read error and manifest failure leave old CURRENT and compatibility data intact');

    // Stale expected revision is rejected before a replacement batch write.
    const conflict=await page.evaluate(async()=>{
      const prior=await Repository.NormalizedSource.loadCurrent('DELIVERY_LIST','202606');
      const writes=window.__testIO.writes;
      const result=await Repository.NormalizedSource.saveBatch({document_type:'DELIVERY_LIST',period:'202606',batch_id:'SYNTHETIC_CONFLICT',expected_current_batch_id:null,records:prior.records});
      return {result,writesAfter:window.__testIO.writes,writes};
    });
    assert.equal(conflict.result.ok,false);assert.equal(conflict.result.error,'CURRENT_BATCH_CHANGED');assert.equal(conflict.writesAfter,conflict.writes);
    // Initial migration cannot silently hide a legacy-only day.
    await page.evaluate(()=>STATE.routeData.push({ym:'202608',routes:[{date:'2026-08-01',headNumber:'3810000801',slips:['500000009999']}]}));
    const beforeMigration=await page.evaluate(()=>window.__testIO.writes);
    const legacyOnly=await importPdf(makePdf([day('20260802',head,[s1])]),'incomplete-migration.pdf','202608');
    assert.equal(legacyOnly.ok,false);assert.ok(legacyOnly.error.includes('元PDF一式'));
    assert.equal(await page.evaluate(()=>window.__testIO.writes),beforeMigration);
    console.log('PASS: stale revision and incomplete initial migration are blocked without writing a batch');
    assert.deepEqual(pageErrors,[]);
  }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exit(1);});
