'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const win={addEventListener(){}};
vm.runInNewContext(fs.readFileSync('src/core/data_catalog/canonical_route_ledger.js','utf8'),{window:win,console});
assert.equal(typeof win.CANONICAL_ROUTE_LEDGER._internal.build,'function');
const route=(id,date,head)=>({route_id:id,delivery_date:date,head_no:head});
const attempt=(id,no)=>({route_id:id,slip_id:'S'+no});
const snapshot={materialization:{current_batches:{DELIVERY_LIST:true}},entities:{
 DELIVERY_ROUTE:[route('center','2026-06-06','H1'),route('driver','2026-06-06','H2'),route('otherday','2026-06-07','H3'),route('unknown','2026-06-06','H4'),route('center2','2026-06-06','H5'),route('driver2','2026-06-06','H6'),route('differentId','2026-06-06','H7'),route('center3','2026-06-06','H8')],
 ROUTE_WORKER:[{route_id:'center',source_worker_name:'北埼玉センター'},{route_id:'driver',source_worker_name:'作業者A'},{route_id:'otherday',source_worker_name:'作業者B'},{route_id:'center2',source_worker_name:'北さいたまセンター'},{route_id:'driver2',source_worker_name:'作業者C'},{route_id:'differentId',source_worker_name:'作業者D'},{route_id:'center3',source_worker_name:'北埼玉センター'}],
 DELIVERY_ATTEMPT:[attempt('center','100'),attempt('center','200'),attempt('driver','100'),attempt('otherday','200'),attempt('unknown','200'),attempt('center2','200'),attempt('driver2','100'),{route_id:'differentId',slip_id:'S300'},{route_id:'center3',slip_id:'S400'}],
 BUSINESS_SLIP:[{slip_id:'S100',slip_no:'100',shipper_source_code:'D'},{slip_id:'S200',slip_no:'200',shipper_source_code:'OTHER'},{slip_id:'S200',slip_no:'200',shipper_source_code:'CONFLICT'},{slip_id:'S300',slip_no:'200',shipper_source_code:'CONFLICT'},{slip_id:'S400',slip_no:'100',shipper_source_code:'OTHER_SHIPPER'}],
 SALES_DETAIL:[],ROUTE_PAYMENT:[]
}};
const result=win.CANONICAL_ROUTE_LEDGER._internal.build(snapshot,'202606');
const audit=result.diagnostics.allocationAudit[0];
assert.equal(audit.assignedCount,1);
assert.equal(audit.slipAudit.find(x=>x.slipNo==='100').slipId,'S100');
assert.equal(audit.slipAudit.find(x=>x.slipNo==='100').otherHeadNumbers.length,2);
assert.equal(audit.unassignedCount,1);
assert.equal(audit.numberOnlyCount,0);
assert.equal(audit.unknownShipperMatchCount,1);
assert.equal(audit.slipAudit.find(x=>x.slipNo==='200').numberOnlyHeadNumbers.length,0);
assert.equal(result.diagnostics.allocationAudit.find(x=>x.headNumber==='H8').numberOnlyCount,0);
assert.equal(result.diagnostics.allocationAudit.find(x=>x.headNumber==='H8').differentShipperCount,1);
assert.equal(result.diagnostics.allocationAudit.length,3);
assert.equal(result.diagnostics.allocationAudit.find(x=>x.headNumber==='H8').slipAudit[0].shipperCode,'OTHER_SHIPPER');
assert.equal(result.diagnostics.allocationAudit.find(x=>x.headNumber==='H5').assignedCount,0);
assert.equal(audit.slipAudit.find(x=>x.slipNo==='100').shipperCode,'D');
assert.equal(audit.slipAudit.find(x=>x.slipNo==='200').shipperCode,'');
assert.equal(audit.unknownShipperCount,1);
assert.equal(result.routes.find(x=>x.routeId==='center').count,2);
assert.equal(result.routes.find(x=>x.routeId==='center').sales,null);
assert.equal(result.routes.find(x=>x.routeId==='center').payment,null);
assert.equal(audit.slipAudit.find(x=>x.slipNo==='200').allocationStatus,'NOT_FOUND_ON_OTHER_HEAD');
assert.equal(audit.slipAudit.find(x=>x.slipNo==='200').otherHeadNumbers.length,0);
assert.equal(audit.slipAudit.find(x=>x.slipNo==='200').unknownShipperHeadNumbers.includes('H7'),true);
const repeated=JSON.parse(JSON.stringify(snapshot));
repeated.entities.BUSINESS_SLIP.push({slip_id:'S500',slip_no:'100',shipper_source_code:'ANOTHER'});
repeated.entities.DELIVERY_ATTEMPT.push({route_id:'center',slip_id:'S500'});
const repeatedAudit=win.CANONICAL_ROUTE_LEDGER._internal.build(repeated,'202606').diagnostics.allocationAudit[0];
assert.equal(repeatedAudit.slipAudit.length,3);
assert.equal(repeatedAudit.slipAudit.filter(x=>x.slipNo==='100').length,2);
assert.equal(repeatedAudit.assignedCount,1);
assert.equal(repeatedAudit.unassignedCount,2);
const conflicted=JSON.parse(JSON.stringify(snapshot));
conflicted.entities.BUSINESS_SLIP.find(x=>x.slip_id==='S100').quality_status='CONFLICT';
const conflictedAudit=win.CANONICAL_ROUTE_LEDGER._internal.build(conflicted,'202606').diagnostics.allocationAudit[0];
assert.equal(conflictedAudit.slipAudit.find(x=>x.slipId==='S100').shipperCode,'');
const auditUi=fs.readFileSync('src/field/route_analysis.js','utf8');
assert.match(auditUi,/割当監査の日別集計を表示/);
assert.match(auditUi,/allocationByDate/);
assert.match(auditUi,/exportAllocationAuditCsv/);
assert.match(auditUi,/割当監査CSVを出力/);
const exported=[];
const mockLink={click(){exported.push(this.download);},remove(){}};
const mockDocument={createElement(){return mockLink;},body:{appendChild(){}},getElementById(){return null;}};
const mockUrl={createObjectURL(){return 'blob:test';},revokeObjectURL(){}};
const uiWindow={};
vm.runInNewContext(auditUi,{window:uiWindow,document:mockDocument,URL:mockUrl,Blob,console});
assert.equal(typeof uiWindow.ROUTE_ANALYSIS_UI.exportAllocationAuditCsv,'function');
uiWindow.ROUTE_ANALYSIS_UI.exportAllocationAuditCsv();
assert.equal(exported.length,0);
const csv=uiWindow.ROUTE_ANALYSIS_UI._internal.buildAllocationAuditCsv(result.diagnostics.allocationAudit);
assert.ok(csv.startsWith('\uFEFF'));
assert.ok(csv.includes('"原票番号","原票ID"'));
assert.ok(csv.includes('"100","S100"'));
assert.ok(csv.includes('"荷主未確認・番号一致（要確認）"'));
assert.ok(csv.includes('"荷主相違（重複候補外）"'));
assert.ok(csv.includes('"原票ID一致"'));
assert.ok(csv.includes('\r\n'));

const salesCsv=uiWindow.ROUTE_ANALYSIS_UI._internal.buildSalesReconciliationCsv([
  {slipNo:'TEST',slipId:'SYNTH',shipperCode:'0102',presence:'BOTH',status:'SOURCE_VARIANCE',workerAmount:100,shipperAmount:0,difference:-100},
  {slipNo:'=TEST',presence:'WORKER_ONLY',workerAmount:0,shipperAmount:null,difference:null}
]);
assert.ok(salesCsv.startsWith('\uFEFF'));
assert.ok(salesCsv.includes('"100","0","-100"'));
assert.ok(salesCsv.includes('"0","",""'));
assert.ok(salesCsv.includes("\"'=TEST\""));
assert.equal(typeof uiWindow.ROUTE_ANALYSIS_UI.exportSalesReconciliationCsv,'function');
uiWindow.ROUTE_ANALYSIS_UI.exportSalesReconciliationCsv();
assert.equal(exported.length,0);

const salesSnapshot=JSON.parse(JSON.stringify(snapshot));
salesSnapshot.materialization.current_batches.WORKER_SALES=true;
salesSnapshot.materialization.current_batches.SHIPPER_AREA=true;
const rec=(target_id,source_presence,status,left_value,right_value,difference)=>({metric:'SALES_AMOUNT',target_id,source_presence,status,left_value,right_value,difference});
salesSnapshot.entities.RECONCILIATION_RESULT=[
 rec('S100','BOTH','EXACT',0,0,0),
 rec('S200','BOTH','SOURCE_VARIANCE',100,0,-100),
 rec('S300','WORKER_ONLY','SINGLE_SOURCE',0,null,null),
 rec('S400','SHIPPER_ONLY','SINGLE_SOURCE',null,0,null),
 rec('S500','NEITHER','SINGLE_SOURCE',null,null,null),
 rec('S600',undefined,'SINGLE_SOURCE',null,null,null)
];
const salesAudit=win.CANONICAL_ROUTE_LEDGER._internal.build(salesSnapshot,'202606').diagnostics.salesReconciliation;
assert.equal(salesAudit.available,true);
for(const key of ['exact','variance','workerOnly','shipperOnly','neither','unknown'])assert.equal(salesAudit[key],1,key);
assert.equal(salesAudit.details.length,5);
assert.equal(salesAudit.details.find(x=>x.slipId==='S200').difference,-100);
assert.equal(salesAudit.details.find(x=>x.slipId==='S300').workerAmount,0);
assert.equal(salesAudit.details.find(x=>x.slipId==='S300').shipperAmount,null);
delete salesSnapshot.materialization.current_batches.SHIPPER_AREA;
assert.equal(win.CANONICAL_ROUTE_LEDGER._internal.build(salesSnapshot,'202606').diagnostics.salesReconciliation.available,false);

salesSnapshot.materialization.current_batches.SHIPPER_AREA=true;
delete salesSnapshot.entities.RECONCILIATION_RESULT;
const missingResults=win.CANONICAL_ROUTE_LEDGER._internal.build(salesSnapshot,'202606').diagnostics.salesReconciliation;
assert.equal(missingResults.available,false);
assert.equal(missingResults.details.length,0);
assert.match(auditUi,/照合結果未生成（帳票登録済み）/);


// PDF parser must preserve only explicitly labeled, known center assignment heads.
const parsePage=uiWindow.ROUTE_ANALYSIS_UI._internal.parsePageRoutes;
function syntheticPdf(workerLine,head){
  const lines=[workerLine,'配達持出リスト 作業者TEL : 000-0000-0000','配達日 : 2026/06/06 ヘッド番号 : '+head,'10 SAMPLE 500000000001 OK'];
  const items=lines.map((str,i)=>({str,transform:[1,0,0,1,10,800-i*20]}));
  return parsePage(lines.join(' '),items)[0];
}
const parsedCenter=syntheticPdf('作業者 : 北さいたまセンター 2026/07/01 12:00:00 Page 1/1','3810000000');
assert.equal(parsedCenter.worker,'北さいたまセンター');
assert.equal(syntheticPdf('作業者 : 北埼玉センター','3810000000').worker,'北埼玉センター');
assert.equal(syntheticPdf('作業者 : 他センター','3810000000').worker,'');
assert.equal(syntheticPdf('作業者 北さいたまセンター','3810000000').worker,'');
const parsedField=syntheticPdf('作業者 : SMOKE WORKER','3810000001');
assert.equal(parsedField.worker,'SMOKE WORKER');
assert.equal(parsedCenter.slips.length,1);
assert.equal(parsedField.slips[0],parsedCenter.slips[0]);

// Run the parsed page output through the actual Canonical builder + ledger.
vm.runInNewContext(fs.readFileSync('src/core/data_catalog/canonical_builder.js','utf8'),{window:win,console});
const parsedSnapshot=win.CANONICAL_BUILDER.buildSnapshotFromNormalizedSources({
  routeData:[{ym:'202606',routes:[parsedCenter,parsedField]}]
});
parsedSnapshot.materialization={current_batches:{DELIVERY_LIST:true}};
const parsedAudit=win.CANONICAL_ROUTE_LEDGER._internal.build(parsedSnapshot,'202606').diagnostics.allocationAudit;
assert.equal(parsedAudit.length,1);
assert.equal(parsedAudit[0].worker,'北さいたまセンター');
assert.equal(parsedAudit[0].assignedCount,1);
assert.equal(parsedAudit[0].slipAudit[0].otherHeadNumbers[0],'3810000001');
console.log('Explicit PDF center worker label reaches Canonical allocation audit');


// Reconcile real normalized records. A blank/invalid row must make the
// document amount unknown, even when remaining rows happen to match.
const auditRecord=(slip_no,amount,source_record_id)=>({
  slip_no,amount,source_record_id,year_month:'202606',delivery_date:'2026-06-06',
  source_work_name:'SYNTHETIC',unit_price:100,quantity:1,source_shipper_code:'0102'
});
const blankSnapshot=win.CANONICAL_BUILDER.buildSnapshotFromNormalizedSources({
  routeData:[{ym:'202606',routes:[{date:'2026-06-06',headNumber:'BLANK-TEST',worker:'SMOKE WORKER',slips:['NEITHER','PARTIAL-W']}]}],
  workerSalesRecords:[
    auditRecord('ZERO',0,'W1'),auditRecord('BOTH-BLANK',null,'W2'),
    auditRecord('PARTIAL-W',50,'W3'),auditRecord('PARTIAL-W',null,'W4'),
    auditRecord('PARTIAL-S',50,'W5'),auditRecord('WORKER-BLANK',' ','W6'),
    auditRecord('WORKER-ZERO',0,'W7'),auditRecord('NEGATIVE',-100,'W8')
  ],
  shipperAreaRecords:[
    auditRecord('ZERO',0,'S1'),auditRecord('BOTH-BLANK',0,'S2'),
    auditRecord('PARTIAL-W',50,'S3'),auditRecord('PARTIAL-S',null,'S4'),
    auditRecord('PARTIAL-S',50,'S5'),auditRecord('SHIPPER-BLANK','invalid','S6'),
    auditRecord('SHIPPER-ZERO',0,'S7'),auditRecord('NEGATIVE',-150,'S8')
  ]
});
blankSnapshot.materialization={current_batches:{DELIVERY_LIST:true,WORKER_SALES:true,SHIPPER_AREA:true}};
const blankById=new Map(blankSnapshot.entities.BUSINESS_SLIP.map(x=>[x.slip_id,x.slip_no]));
const bySlip=new Map(blankSnapshot.entities.RECONCILIATION_RESULT.map(x=>[blankById.get(x.target_id),x]));
const expected={
  'ZERO':['BOTH','EXACT',0,0,0],
  'BOTH-BLANK':['BOTH','UNKNOWN_AMOUNT',null,0,null],
  'PARTIAL-W':['BOTH','UNKNOWN_AMOUNT',null,50,null],
  'PARTIAL-S':['BOTH','UNKNOWN_AMOUNT',50,null,null],
  'WORKER-BLANK':['WORKER_ONLY','UNKNOWN_AMOUNT',null,null,null],
  'SHIPPER-BLANK':['SHIPPER_ONLY','UNKNOWN_AMOUNT',null,null,null],
  'WORKER-ZERO':['WORKER_ONLY','SINGLE_SOURCE',0,null,null],
  'SHIPPER-ZERO':['SHIPPER_ONLY','SINGLE_SOURCE',null,0,null],
  'NEGATIVE':['BOTH','SOURCE_VARIANCE',-100,-150,-50],
  'NEITHER':['NEITHER','SINGLE_SOURCE',null,null,null]
};
for(const [no,expectedValues] of Object.entries(expected)){
  const row=bySlip.get(no);
  assert.ok(row,no);
  assert.deepEqual([row.source_presence,row.status,row.left_value,row.right_value,row.difference],expectedValues,no);
}
const blankAudit=win.CANONICAL_ROUTE_LEDGER._internal.build(blankSnapshot,'202606').diagnostics.salesReconciliation;
assert.deepEqual([blankAudit.exact,blankAudit.variance,blankAudit.workerOnly,blankAudit.shipperOnly,blankAudit.neither,blankAudit.unknown],[1,1,1,1,1,5]);
assert.equal(blankAudit.details.filter(x=>x.status==='UNKNOWN_AMOUNT').length,5);
assert.equal(blankAudit.details.find(x=>x.slipNo==='WORKER-BLANK').presence,'WORKER_ONLY');
assert.equal(blankAudit.details.find(x=>x.slipNo==='PARTIAL-W').workerAmount,null);
assert.equal(blankAudit.details.find(x=>x.slipNo==='PARTIAL-S').shipperAmount,null);
const blankCsv=uiWindow.ROUTE_ANALYSIS_UI._internal.buildSalesReconciliationCsv(blankAudit.details);
assert.ok(blankCsv.includes('"BOTH","UNKNOWN_AMOUNT","","50",""'));
assert.ok(blankCsv.includes('"SHIPPER_ONLY","UNKNOWN_AMOUNT","","",""'));
// Also reject contradictory pre-existing reconciliation records claiming an
// exact match despite a missing amount.
const contradictory=JSON.parse(JSON.stringify(blankSnapshot));
const bad=contradictory.entities.RECONCILIATION_RESULT.find(x=>blankById.get(x.target_id)==='BOTH-BLANK');
bad.status='EXACT';bad.difference=0;
const guarded=win.CANONICAL_ROUTE_LEDGER._internal.build(contradictory,'202606').diagnostics.salesReconciliation;
assert.equal(guarded.exact,1);
assert.equal(guarded.unknown,5);
assert.equal(guarded.details.find(x=>x.slipNo==='BOTH-BLANK').difference,null);
console.log('PASS: source presence, true zero, negative amounts and unknown partial sums reconciled safely');

console.log('Canonical allocation audit passed');
