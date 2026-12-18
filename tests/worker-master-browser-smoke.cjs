const { chromium } = require('playwright');
(async () => {
  const browser = await chromium.launch({headless:true});
  const page = await browser.newPage();
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:8765/center.html?c=kitasaitama',{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>Boolean(window.NAV&&window.WORKER_MASTER_UI&&window.ROUTE_ANALYSIS_UI),{timeout:30000});
  await page.evaluate(()=>window.DATA_MANAGEMENT_NAV.go('worker-master'));
  await page.locator('#worker-master-table tbody').waitFor({timeout:15000});
  if(!await page.locator('#view-worker-master.active').count())throw Error('Worker master view did not activate');
  if(!await page.locator('#worker-master-table tr[data-worker-row]').count())throw Error('Worker master rows not rendered');
  console.log('PASS: navigation to worker master and rows rendered');
  // Use an isolated fake route ledger and in-memory worker save.
  await page.evaluate(()=>{
    window.__smokeOriginal={
      canonical:window.CANONICAL_ROUTE_LEDGER,
      save:window.WORKERS.save,
      all:window.WORKERS.all,
      dataGo:window.DATA_MANAGEMENT_NAV.go,
      navGo:window.NAV.go
    };
    window.__smokeWorkers=[];
    window.WORKERS.all=()=>window.__smokeWorkers;
    window.WORKERS.save=(rows)=>{window.__smokeWorkers=rows;};
    window.CANONICAL_ROUTE_LEDGER={
      availableMonths:async()=>['202606'],
      buildMonth:async()=>({routes:[{
        routeId:'SMOKE-ROUTE',date:'2026-06-01',headNumber:'SMOKE-HEAD',
        worker:'SMOKE WORKER',workerRegistered:false,companyName:'',
        operationType:'',count:1,sales:12500,payment:7400,margin:5100,slipRows:[],linkLevel:'未照合'
      }]})
    };
    window.DATA_MANAGEMENT_NAV.go=(name)=>{
      window.__smokeWorkerDestination=name;
      window.WORKER_MASTER_UI.render();
    };
    window.NAV.go=(name)=>{window.__smokeReturnDestination=name;};
  });
  await page.evaluate(()=>window.ROUTE_ANALYSIS_UI.render());
  await page.waitForFunction(()=>document.querySelector('#route-ym-select')?.value==='202606');
  await page.evaluate(()=>window.ROUTE_ANALYSIS_UI.openDetail('SMOKE-ROUTE'));
  const unconfirmedKpis=await page.locator('#route-detail-modal .route-detail-kpis').innerText();
  if(!unconfirmedKpis.includes('― / ―'))
    throw Error('Unconfirmed route must not display calculated profit');
  const beforeMoney=await page.locator('#route-detail-modal').innerText();
  const beforeKpis=await page.locator('#route-detail-modal .route-detail-kpis').innerText();
  await page.evaluate(()=>window.ROUTE_ANALYSIS_UI.closeDetail());
  await page.evaluate(()=>window.ROUTE_ANALYSIS_UI.registerRouteWorker('SMOKE-ROUTE'));
  if(await page.locator('#worker-master-table tr[data-worker-row] .wm-name').last().inputValue()!=='SMOKE WORKER')
    throw Error('Route worker name was not prefilled');
  await page.locator('#worker-master-table tr[data-worker-row]').last().locator('.wm-code').fill('SMOKE001');
  await page.evaluate(()=>window.WORKER_MASTER_UI.save());
  if(!await page.getByText('配送分析に戻って再照合').count())
    throw Error('Return to route analysis action missing after save');
  await page.getByText('配送分析に戻って再照合').click();
  const result=await page.evaluate(()=>({
    destination:window.__smokeReturnDestination,
    month:window.STATE.selYM,
    pending:window.ROUTE_ANALYSIS_UI.hasPendingWorkerReturn(),
    saved:window.__smokeWorkers.some(x=>x.workerName==='SMOKE WORKER')
  }));
  if(result.destination!=='route-analysis'||result.month!=='202606'||result.pending||!result.saved)
    throw Error('Route return flow failed: '+JSON.stringify(result));
  console.log('PASS: route -> prefilled worker -> in-memory save -> return to selected month');
  await page.evaluate(()=>window.ROUTE_ANALYSIS_UI.render());
  await page.waitForFunction(()=>document.querySelector('#route-ym-select')?.value==='202606');
  await page.evaluate(()=>window.ROUTE_ANALYSIS_UI.openDetail('SMOKE-ROUTE'));
  const diagnostic=await page.locator('#route-detail-modal').innerText();
  const afterKpis=await page.locator('#route-detail-modal .route-detail-kpis').innerText();
  if(afterKpis!==beforeKpis) throw Error('Route financial KPIs changed after worker registration: '+JSON.stringify({beforeKpis,afterKpis}));
  for(const amount of ['12,500','7,400']){
    if(!beforeMoney.includes(amount)||!diagnostic.includes(amount))
      throw Error('Financial amount changed or disappeared after worker registration: '+amount);
  }
  if(!diagnostic.includes('作業者マスタ：登録済み') || diagnostic.includes('作業者マスタで登録・確認'))
    throw Error('Worker was not positively confirmed as registered after save');
  if(!diagnostic.includes('傭車支払') || !diagnostic.includes('売上'))
    throw Error('Route financial fields disappeared after worker registration');
  if(!diagnostic.includes('売上・利益：未確定・要照合'))
    throw Error('Worker registration must not falsely confirm revenue or profit');
  console.log('PASS: saved worker no longer appears as unregistered in route detail');
  // A registration starting after the delivery date must not count as registered.
  await page.evaluate(()=>{
    window.__smokeWorkers=window.__smokeWorkers.map(r=>r.workerName==='SMOKE WORKER'?{...r,validFrom:'2026-07-01'}:r);
    window.ROUTE_ANALYSIS_UI.closeDetail();
  });
  await page.evaluate(()=>window.ROUTE_ANALYSIS_UI.render());
  await page.evaluate(()=>window.ROUTE_ANALYSIS_UI.openDetail('SMOKE-ROUTE'));
  const expiredDiagnostic=await page.locator('#route-detail-modal').innerText();
  if(!expiredDiagnostic.includes('作業者マスタ：未登録・照合不可'))
    throw Error('Future-effective worker incorrectly matched to June route');
  console.log('PASS: worker validity period respected');

  const rowsBeforeDuplicate=await page.locator('#worker-master-table tr[data-worker-row]').count();
  await page.evaluate(()=>window.ROUTE_ANALYSIS_UI.registerRouteWorker('SMOKE-ROUTE'));
  const rowsAfterDuplicate=await page.locator('#worker-master-table tr[data-worker-row]').count();
  if(rowsAfterDuplicate!==rowsBeforeDuplicate)
    throw Error('Existing worker outside validity period was duplicated');
  console.log('PASS: existing worker outside validity period is not duplicated');


  // A registration ending before the delivery date must also be rejected.
  await page.evaluate(()=>{
    window.__smokeWorkers=window.__smokeWorkers.map(r=>r.workerName==='SMOKE WORKER'?{...r,validFrom:'',validTo:'2026-05-31'}:r);
  });
  await page.evaluate(()=>window.ROUTE_ANALYSIS_UI.render());
  await page.evaluate(()=>window.ROUTE_ANALYSIS_UI.openDetail('SMOKE-ROUTE'));
  const endedDiagnostic=await page.locator('#route-detail-modal').innerText();
  if(!endedDiagnostic.includes('作業者マスタ：未登録・照合不可'))
    throw Error('Expired worker incorrectly matched to June route');
  console.log('PASS: expired worker registration rejected');

  // Boundary date: a worker whose registration starts on the delivery day is valid.
  await page.evaluate(()=>{
    window.__smokeWorkers=window.__smokeWorkers.map(r=>r.workerName==='SMOKE WORKER'?{...r,validFrom:'2026-06-01',validTo:'2026-06-01'}:r);
  });
  await page.evaluate(()=>window.ROUTE_ANALYSIS_UI.render());
  await page.evaluate(()=>window.ROUTE_ANALYSIS_UI.openDetail('SMOKE-ROUTE'));
  const boundaryDiagnostic=await page.locator('#route-detail-modal').innerText();
  if(!boundaryDiagnostic.includes('作業者マスタ：登録済み'))
    throw Error('Worker registration boundaries should be inclusive');
  console.log('PASS: worker validity boundary dates inclusive');
  // Confirmed profitability is shown only when the source explicitly marks it confirmed.
  await page.evaluate(()=>{
    window.CANONICAL_ROUTE_LEDGER.buildMonth=async()=>({routes:[{
      routeId:'SMOKE-CONFIRMED',date:'2026-06-01',headNumber:'SMOKE-CONFIRMED-HEAD',
      worker:'SMOKE WORKER',workerRegistered:false,companyName:'',
      operationType:'',count:1,sales:12500,payment:7400,margin:5100,
      profitabilityConfirmed:true,paymentStatus:'KNOWN',slipRows:[],linkLevel:'未照合'
    }]});
  });
  await page.evaluate(()=>window.ROUTE_ANALYSIS_UI.render());
  await page.evaluate(()=>window.ROUTE_ANALYSIS_UI.openDetail('SMOKE-CONFIRMED'));
  const confirmedDiagnostic=await page.locator('#route-detail-modal').innerText();
  if(!confirmedDiagnostic.includes('5,100円')||!confirmedDiagnostic.includes('40.8%')||
     !confirmedDiagnostic.includes('売上・利益：連動確定'))
    throw Error('Explicitly confirmed profit must remain visible with correct margin rate');
  console.log('PASS: confirmed profit and margin rate displayed only when confirmed');

  // A confirmed zero-sales route must open without a null margin-rate crash.
  await page.evaluate(()=>{
    window.CANONICAL_ROUTE_LEDGER.buildMonth=async()=>({routes:[{
      routeId:'SMOKE-ZERO-SALES',date:'2026-06-01',headNumber:'SMOKE-ZERO',
      worker:'SMOKE WORKER',workerRegistered:true,companyName:'',
      operationType:'',count:1,sales:0,payment:0,margin:0,
      profitabilityConfirmed:true,paymentStatus:'ZERO_PAYMENT',slipRows:[],linkLevel:'未照合'
    }]});
  });
  await page.evaluate(()=>window.ROUTE_ANALYSIS_UI.render());
  await page.evaluate(()=>window.ROUTE_ANALYSIS_UI.openDetail('SMOKE-ZERO-SALES'));
  const zeroSalesKpis=await page.locator('#route-detail-modal .route-detail-kpis').innerText();
  if(!zeroSalesKpis.includes('0円 / ―'))
    throw Error('Zero-sales route should show undefined margin rate, not crash');
  console.log('PASS: confirmed zero-sales route detail renders safely');

  // Missing subcontractor source must remain explicitly unconfirmed, not a numeric zero.
  await page.evaluate(()=>{
    window.CANONICAL_ROUTE_LEDGER.buildMonth=async()=>({routes:[{
      routeId:'SMOKE-NO-PAYMENT-SOURCE',date:'2026-06-01',headNumber:'SMOKE-NO-SOURCE',
      worker:'SMOKE WORKER',workerRegistered:true,companyName:'',
      operationType:'',count:1,sales:12500,payment:0,margin:12500,
      profitabilityConfirmed:false,paymentStatus:'SOURCE_NOT_REGISTERED',
      slipRows:[],linkLevel:'未照合'
    }]});
  });
  await page.evaluate(()=>window.ROUTE_ANALYSIS_UI.render());
  await page.evaluate(()=>window.ROUTE_ANALYSIS_UI.openDetail('SMOKE-NO-PAYMENT-SOURCE'));
  const noPaymentSource=await page.locator('#route-detail-modal').innerText();
  if(!noPaymentSource.includes('傭車料SOURCE未登録')||
     !noPaymentSource.includes('売上・利益：未確定・要照合')||
     !noPaymentSource.includes('― / ―'))
    throw Error('Missing payment source must not be treated as zero or confirmed profit');
  console.log('PASS: missing subcontractor payment source remains unconfirmed');

  // Contradictory flags must fail closed: profit cannot be confirmed without payment evidence.
  await page.evaluate(()=>{
    window.CANONICAL_ROUTE_LEDGER.buildMonth=async()=>({routes:[{
      routeId:'SMOKE-CONFLICT',date:'2026-06-01',headNumber:'SMOKE-CONFLICT',
      worker:'SMOKE WORKER',workerRegistered:true,companyName:'',
      operationType:'',count:1,sales:12500,payment:0,margin:12500,
      profitabilityConfirmed:true,paymentStatus:'SOURCE_NOT_REGISTERED',
      slipRows:[],linkLevel:'完全連動'
    }]});
  });
  await page.evaluate(()=>window.ROUTE_ANALYSIS_UI.render());
  await page.evaluate(()=>window.ROUTE_ANALYSIS_UI.openDetail('SMOKE-CONFLICT'));
  const conflict=await page.locator('#route-detail-modal').innerText();
  if(!conflict.includes('売上・利益：未確定・要照合')||!conflict.includes('― / ―'))
    throw Error('Conflicting profit flag must not override unresolved payment source');
  console.log('PASS: unresolved payment overrides contradictory profit confirmation');

  // Route identifiers containing apostrophes must open from the actual table click.
  await page.evaluate(()=>{
    window.CANONICAL_ROUTE_LEDGER.buildMonth=async()=>({routes:[{
      routeId:"SMOKE-'QUOTE",date:'2026-06-01',headNumber:'SMOKE-QUOTE',
      worker:'SMOKE WORKER',workerRegistered:true,companyName:'',
      operationType:'',count:1,sales:12500,payment:7400,margin:5100,
      profitabilityConfirmed:true,paymentStatus:'KNOWN',
      slipRows:[],linkLevel:'完全連動'
    }]});
  });
  await page.evaluate(()=>window.ROUTE_ANALYSIS_UI.render());
  await page.locator('#route-tbody tr').first().evaluate(el=>el.click());
  const quoteDetail=await page.locator('#route-detail-modal').innerText();
  if(!quoteDetail.includes('SMOKE-QUOTE'))
    throw Error('Quoted route identifier failed to open from table');
  console.log('PASS: apostrophe in route identifier opens detail safely');

  await page.evaluate(()=>{
    window.ROUTE_ANALYSIS_UI.closeDetail();
    window.CANONICAL_ROUTE_LEDGER.buildMonth=async()=>({
      routes:[{
        routeId:'SMOKE-DIAG',date:'2026-06-06',headNumber:'3812456303',
        worker:'SMOKE WORKER',workerRegistered:true,companyName:'',
        operationType:'',count:1,sales:12500,payment:0,margin:12500,
        profitabilityConfirmed:false,paymentStatus:'NO_RECORD',
        slipRows:[],linkLevel:'未照合'
      }],
      diagnostics:{
        sourceStatus:{deliveryPdf:true,workerCsv:true,productCsv:true,headPayment:true},
        unmatchedSalesDetails:[{date:'2026-06-06',headNumber:'3812456303',status:'PARTIAL_MATCH',slipNos:['500026659650']}],
        unmatchedPaymentDetails:[{date:'2026-06-06',headNumber:'3812456303',status:'NO_RECORD'}],
        unregisteredWorkers:[],unmatchedRouteSlipCount:1,routesWithoutPayment:1
      }
    });
  });
  await page.evaluate(()=>window.ROUTE_ANALYSIS_UI.render());
  const diagnosticButtons=page.locator('#route-diagnostic button');
  if(await diagnosticButtons.count()!==2)
    throw Error('Expected separate sales and payment diagnostic route buttons');
  await diagnosticButtons.first().evaluate(el=>el.click());
  const diagnosticDetail=await page.locator('#route-detail-modal').innerText();
  if(!diagnosticDetail.includes('3812456303'))
    throw Error('Sales diagnostic button failed to open matching route');
  await page.evaluate(()=>window.ROUTE_ANALYSIS_UI.closeDetail());
  await diagnosticButtons.last().evaluate(el=>el.click());
  const paymentDetail=await page.locator('#route-detail-modal').innerText();
  if(!paymentDetail.includes('傭車料資料に該当なし'))
    throw Error('Payment diagnostic button failed to open route details');
  console.log('PASS: sales and payment diagnostic entries open matching route details');

  // Build a real Canonical snapshot from synthetic normalized records.
  // Use no customer/production data and never write to browser storage.
  await page.evaluate(()=>{
    window.ROUTE_ANALYSIS_UI.closeDetail();
    const date='2026-06-06';
    const record=(slip_no,amount,source_record_id)=>({
      slip_no,amount,source_record_id,delivery_date:date,year_month:'202606',
      source_shipper_code:'0102',source_work_name:'SMOKE TEST',unit_price:100,quantity:1
    });
    const snapshot=window.CANONICAL_BUILDER.buildSnapshotFromNormalizedSources({
      routeData:[{ym:'202606',routes:[
        {date,headNumber:'SYN-CENTER',worker:'北さいたまセンター',slips:['SYN-EXACT','SYN-NEITHER']},
        {date,headNumber:'SYN-FIELD',worker:'SMOKE WORKER',slips:['SYN-EXACT','SYN-VARIANCE','SYN-WORKER','SYN-SHIPPER']}
      ]}],
      workerSalesRecords:[
        record('SYN-EXACT',100,'W1'),record('SYN-VARIANCE',100,'W2'),record('SYN-WORKER',0,'W3'),record('SYN-BLANK',null,'W4')
      ],
      shipperAreaRecords:[
        record('SYN-EXACT',100,'S1'),record('SYN-VARIANCE',0,'S2'),record('SYN-SHIPPER',0,'S3'),record('SYN-BLANK',0,'S4')
      ]
    });
    snapshot.materialization={current_batches:{DELIVERY_LIST:true,WORKER_SALES:true,SHIPPER_AREA:true,ROUTE_PAYMENT:true}};
    // Model the materializer's normalized payment join by canonical route ID.
    snapshot.entities.ROUTE_PAYMENT=snapshot.entities.DELIVERY_ROUTE.map(r=>({
      route_id:r.route_id,amount:50,absence_status:null
    }));
    const build=window.__smokeOriginal.canonical._internal.build;
    const june=build(snapshot,'202606');
    const diagnostic=june.diagnostics.salesReconciliation;
    const counts=['exact','variance','workerOnly','shipperOnly','neither','unknown'].map(k=>diagnostic[k]);
    if(!diagnostic.available||JSON.stringify(counts)!=='[1,1,1,1,1,1]')
      throw Error('Canonical builder/ledger reconciliation counts: '+JSON.stringify(diagnostic));
    if(!june.routes.some(r=>r.headNumber==='SYN-FIELD'&&r.profitabilityConfirmed&&r.sales===200&&r.payment===50&&r.margin===150))
      throw Error('Fixture must include a route with confirmed sales/payment/profit');
    const noResult=JSON.parse(JSON.stringify(snapshot));
    delete noResult.entities.RECONCILIATION_RESULT;
    const absent=JSON.parse(JSON.stringify(snapshot));
    delete absent.materialization.current_batches.SHIPPER_AREA;
    // Explicitly use the true ledger output; only monthly retrieval is stubbed.
    window.__smokeAudit={june,noResult:build(noResult,'202606'),absent:build(absent,'202607')};
    window.CANONICAL_ROUTE_LEDGER.availableMonths=async()=>['202606','202607'];
    window.CANONICAL_ROUTE_LEDGER.buildMonth=async()=>window.__smokeAudit.noResult;
  });
  await page.evaluate(()=>window.ROUTE_ANALYSIS_UI.render());
  const kpisWithoutAudit=await page.locator('#route-kpi').textContent();
  if(!kpisWithoutAudit.includes('200')||!kpisWithoutAudit.includes('150'))
    throw Error('Confirmed sales and profit required for audit invariance test');
  const auditRegion=page.locator('#route-diagnostic');
  const salesDownloadButton=auditRegion.locator('button').filter({hasText:'売上照合差異CSVを出力'});
  if(!(await auditRegion.textContent()).includes('照合結果未生成（帳票登録済み）')||await salesDownloadButton.count())
    throw Error('Registered sources without reconciliation results must not expose export');
  await page.evaluate(()=>{window.CANONICAL_ROUTE_LEDGER.buildMonth=async ym=>ym==='202606'?window.__smokeAudit.june:window.__smokeAudit.absent;});
  await page.evaluate(()=>window.ROUTE_ANALYSIS_UI.render());
  const auditText=await auditRegion.textContent();
  for(const label of ['金額一致 1件','金額不一致 1件','作業者別のみ 1件','荷主別のみ 1件','両帳票なし 1件','判定不能 1件']){
    if(!auditText.includes(label))throw Error('Missing reconciliation summary: '+label);
  }
  if(await page.locator('#route-kpi').textContent()!==kpisWithoutAudit)
    throw Error('Read-only audit altered financial KPIs');
  const details=auditRegion.locator('details').filter({has:page.locator('summary').filter({hasText:'売上照合の差異明細を表示'})});
  await details.locator('summary').evaluate(el=>el.click());
  if(!await details.evaluate(el=>el.open))throw Error('Sales audit details did not open');
  const detailText=await details.textContent();
  for(const value of ['SYN-VARIANCE','差額（荷主別－作業者別） -100円','作業者別 0円 / 荷主別 未取得','作業者別 未取得 / 荷主別 0円','SYN-NEITHER','SYN-BLANK','金額未確定（空欄・無効値）']){
    if(!detailText.includes(value))throw Error('Missing sales audit detail: '+value);
  }
  if(detailText.includes('SYN-EXACT'))throw Error('Exact match incorrectly included in differences');
  const fs=require('node:fs');
  async function readDownload(button,filename){
    // The route view may be inactive because earlier navigation was isolated.
    const pending=page.waitForEvent('download',{timeout:10000});
    await button.evaluate(el=>el.click());
    const download=await pending;
    if(download.suggestedFilename()!==filename)throw Error('Unexpected CSV filename: '+download.suggestedFilename());
    const csv=fs.readFileSync(await download.path(),'utf8');
    if(!csv.startsWith('\uFEFF'))throw Error('CSV UTF-8 BOM missing');
    return csv;
  }
  const salesCsv=await readDownload(salesDownloadButton,'sales_reconciliation_202606.csv');
  const salesLines=salesCsv.slice(1).split('\r\n');
  if(salesLines.length!==6||!salesLines[0].includes('"原票番号","原票ID","荷主コード","帳票存在状況","照合判定","作業者別売上","荷主別売上","差額（荷主別－作業者別）"'))
    throw Error('Wrong sales reconciliation CSV header or row count');
  const expectedSuffixes={
    'SYN-VARIANCE':'"BOTH","SOURCE_VARIANCE","100","0","-100"',
    'SYN-WORKER':'"WORKER_ONLY","SINGLE_SOURCE","0","",""',
    'SYN-SHIPPER':'"SHIPPER_ONLY","SINGLE_SOURCE","","0",""',
    'SYN-NEITHER':'"NEITHER","SINGLE_SOURCE","","",""',
    'SYN-BLANK':'"BOTH","UNKNOWN_AMOUNT","","0",""'
  };
  for(const [slip,suffix] of Object.entries(expectedSuffixes)){
    if(!salesLines.some(l=>l.startsWith('"'+slip+'",')&&l.endsWith(suffix)))
      throw Error('Incorrect CSV amounts/status for '+slip);
  }
  console.log('PASS: Canonical audit counts, signed differences, zero vs missing, browser CSV download and invariant KPIs');

  const allocationButton=auditRegion.locator('button').filter({hasText:'割当監査CSVを出力'});
  const allocationCsv=await readDownload(allocationButton,'allocation_audit_202606.csv');
  const allocationLines=allocationCsv.slice(1).split('\r\n');
  if(allocationLines.length!==3||
     !allocationLines.some(l=>l.includes('"SYN-EXACT"')&&l.includes('"原票ID一致","SYN-FIELD"'))||
     !allocationLines.some(l=>l.includes('"SYN-NEITHER"')&&l.includes('"割当先未確認"')))
    throw Error('Allocation audit CSV did not preserve same-day assignment evidence');
  console.log('PASS: allocation audit browser CSV download and same-day head evidence');


  // Real Excel download: deliberately make legacy buildMonth unusable.
  // Only the successfully rendered Canonical snapshot may drive the workbook.
  await page.evaluate(()=>{
    window.__smokeOriginal.legacyLedger=window.LEDGER;
    window.LEDGER={...window.LEDGER,buildMonth(){throw Error('Excel attempted legacy ledger');}};
  });
  const Xlsx=require('../assets/libs/xlsx.full.min.js');
  const excelButton=page.locator('button[onclick="ROUTE_ANALYSIS_UI.exportExcel()"]');
  async function readExcel(){
    const pending=page.waitForEvent('download',{timeout:15000});
    await excelButton.evaluate(el=>el.click());
    const download=await pending;
    if(!download.suggestedFilename().endsWith('.xlsx'))throw Error('Excel file extension missing');
    const workbook=Xlsx.read(fs.readFileSync(await download.path()),{type:'buffer'});
    return Xlsx.utils.sheet_to_json(workbook.Sheets['便別採算'],{header:1,raw:true,defval:''});
  }
  const allExcel=await readExcel();
  const centerExcel=allExcel.find(row=>row[1]==='SYN-CENTER');
  const fieldExcel=allExcel.find(row=>row[1]==='SYN-FIELD');
  if(!centerExcel||!fieldExcel||centerExcel[6]!=='未連動'||centerExcel[7]!==50||centerExcel[9]!=='未確定'||
    fieldExcel[5]!==4||fieldExcel[6]!==200||fieldExcel[7]!==50||fieldExcel[9]!==150||fieldExcel[10]!==75)
    throw Error('Excel rows differ from Canonical route view: '+JSON.stringify({centerExcel,fieldExcel}));
  const summaryIndex=allExcel.findIndex(row=>row[0]==='対象便数');
  if(summaryIndex<0||JSON.stringify(allExcel[summaryIndex+1].slice(0,7))!=='[2,6,200,100,0,150,75]')
    throw Error('Excel confirmed financial summary mismatch: '+JSON.stringify(allExcel[summaryIndex+1]));
  // Actual search filter must produce exactly the displayed rows in the workbook.
  await page.locator('#route-search').evaluate(el=>{el.value='SYN-FIELD';el.dispatchEvent(new Event('input',{bubbles:true}));});
  await page.waitForFunction(()=>document.querySelector('#route-result-count')?.textContent==='1件'&&document.querySelector('#route-tbody')?.textContent.includes('SYN-FIELD'));
  const filteredExcel=await readExcel();
  if(filteredExcel.some(row=>row[1]==='SYN-CENTER')||!filteredExcel.some(row=>row[1]==='SYN-FIELD'))
    throw Error('Excel filter differs from the current screen');
  const filteredSummary=filteredExcel.findIndex(row=>row[0]==='対象便数');
  if(JSON.stringify(filteredExcel[filteredSummary+1].slice(0,7))!=='[1,4,200,50,0,150,75]')
    throw Error('Filtered Excel summary mismatch');
  // A month change has begun but its Canonical retrieval has not completed.
  await page.evaluate(()=>{
    window.CANONICAL_ROUTE_LEDGER.buildMonth=()=>new Promise(resolve=>{window.__smokeResolveMonth=resolve;});
    const sel=document.getElementById('route-ym-select');sel.value='202607';
    window.__smokePendingRender=window.ROUTE_ANALYSIS_UI.render();
  });
  await page.waitForFunction(()=>typeof window.__smokeResolveMonth==='function');
  const unsafeCalls=await page.evaluate(async()=>{
    const before=window.EXPORT_SERVICE.toExcel;
    let called=0;
    window.EXPORT_SERVICE.toExcel=async()=>{called++;};
    try{await window.ROUTE_ANALYSIS_UI.exportExcel();}finally{window.EXPORT_SERVICE.toExcel=before;}
    return called;
  });
  if(unsafeCalls)throw Error('Previous month Excel exported while another month was loading');
  await page.evaluate(async()=>{
    window.__smokeResolveMonth(window.__smokeAudit.absent);
    await window.__smokePendingRender;
    document.getElementById('route-search').value='';
    window.CANONICAL_ROUTE_LEDGER.buildMonth=async ym=>ym==='202606'?window.__smokeAudit.june:window.__smokeAudit.absent;
    window.LEDGER=window.__smokeOriginal.legacyLedger;
  });
  console.log('PASS: real Canonical Excel download, correct rows and summary, filters and loading guard');

  // Change month through the actual control; incomplete source must clear prior export.
  await page.locator('#route-ym-select').evaluate(el=>{el.value='202607';el.dispatchEvent(new Event('change',{bubbles:true}));});
  await page.waitForFunction(()=>document.querySelector('#route-diagnostic')?.textContent.includes('売上帳票照合：未登録 荷主別CSV'));
  if(await salesDownloadButton.count())throw Error('Previous-month sales export button remained visible');
  const staleExport=await page.evaluate(()=>{
    let called=0;
    const before=URL.createObjectURL;
    URL.createObjectURL=()=>{called++;return 'blob:synthetic';};
    try{window.ROUTE_ANALYSIS_UI.exportSalesReconciliationCsv();}finally{URL.createObjectURL=before;}
    return called;
  });
  if(staleExport)throw Error('Previous-month CSV remained exportable with missing source');
  console.log('PASS: month change with missing source clears previous export');











  await page.evaluate(()=>{
    const o=window.__smokeOriginal;
    window.CANONICAL_ROUTE_LEDGER=o.canonical;
    window.WORKERS.save=o.save;
    window.WORKERS.all=o.all;
    window.DATA_MANAGEMENT_NAV.go=o.dataGo;
    window.NAV.go=o.navGo;
  });
  if(errors.length)console.log('Non-blocking page errors:',errors.slice(0,5));
  await browser.close();
})().catch(e=>{console.error(e);process.exit(1);});
