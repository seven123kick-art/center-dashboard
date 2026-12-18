/* ============================================================================
   Version6 D4-34: Canonical Route Profitability Safety Adapter
   ----------------------------------------------------------------------------
   便別採算をCanonicalへ切り替える際の安全条件を厳格化する。

   原則
   - DELIVERY_LIST CURRENTが存在する月だけCanonical便基盤を使用。
   - DELIVERY_LISTがなければ月全体をLegacyへfallbackし、同一集計内で混在させない。
   - ROUTE_PAYMENTのNO_RECORD / ZERO_PAYMENT / UNKNOWNを区別する。
   - 売上・傭車料のどちらかが未確定なら利益は確定しない。
   - 0円による補完や自社便推定は行わない。
============================================================================ */
'use strict';
(function(){
  if(window.CANONICAL_ROUTE_LEDGER) return;

  const arr=v=>Array.isArray(v)?v:[];
  const clean=v=>String(v??'').trim();
  const finite=v=>(typeof v==='number'||(typeof v==='string'&&v.trim()!==''))&&Number.isFinite(Number(v));
  const cache=new Map();

  function paymentState(pay,hasPaymentBatch){
    if(!hasPaymentBatch) return 'SOURCE_NOT_REGISTERED';
    if(!pay || pay.absence_status==='NO_RECORD') return 'NO_RECORD';
    if(pay.absence_status==='ZERO_PAYMENT') return 'ZERO_PAYMENT';
    if(!finite(pay.amount)) return 'UNKNOWN_AMOUNT';
    return Number(pay.amount)===0?'ZERO_PAYMENT':'KNOWN';
  }

  function salesState(details,slipIds,hasDetailBatch){
    if(!slipIds.length) return 'NO_SLIPS';
    if(!hasDetailBatch) return 'SOURCE_NOT_REGISTERED';
    if(!details.length) return 'UNMATCHED';
    if(details.some(x=>!finite(x?.amount))) return 'UNKNOWN_AMOUNT';
    return 'KNOWN';
  }

  function statusText({rw,slipIds,salesStatus,paymentStatus}){
    if(!rw) return '作業者未一致';
    if(!slipIds.length) return '原票未取得';
    if(salesStatus==='SOURCE_NOT_REGISTERED') return '売上SOURCE未登録';
    if(salesStatus==='UNMATCHED') return '売上未一致';
    if(salesStatus==='PARTIAL_MATCH') return '売上一部未一致';
    if(salesStatus==='UNKNOWN_AMOUNT') return '売上金額UNKNOWN';
    if(paymentStatus==='SOURCE_NOT_REGISTERED') return '傭車料SOURCE未登録';
    if(paymentStatus==='NO_RECORD') return '傭車料資料に該当なし';
    if(paymentStatus==='UNKNOWN_AMOUNT') return '傭車料金額UNKNOWN';
    if(paymentStatus==='ZERO_PAYMENT') return '傭車料0円';
    return '完全連動';
  }

  function build(snapshot,period){
    const e=snapshot?.entities||{};
    const mat=snapshot?.materialization||{};
    const batches=mat.current_batches||{};
    const routes=arr(e.DELIVERY_ROUTE);
    const workers=arr(e.ROUTE_WORKER);
    const attempts=arr(e.DELIVERY_ATTEMPT);
    const slips=arr(e.BUSINESS_SLIP);
    const sales=arr(e.SALES_DETAIL);
    const payments=arr(e.ROUTE_PAYMENT);

    const hasDeliveryList=!!batches.DELIVERY_LIST;
    const hasPaymentBatch=!!batches.ROUTE_PAYMENT;
    const hasWorkerSales=!!batches.WORKER_SALES;
    const hasShipperArea=!!batches.SHIPPER_AREA;
    const hasDetailBatch=hasWorkerSales||hasShipperArea;

    const slipNoById=new Map(slips.map(x=>[x.slip_id,clean(x.slip_no)]));
    const salesBySlip=new Map();
    sales.forEach(x=>{
      if(!x?.slip_id)return;
      if(!salesBySlip.has(x.slip_id))salesBySlip.set(x.slip_id,[]);
      salesBySlip.get(x.slip_id).push(x);
    });

    const attemptsByRoute=new Map();
    attempts.forEach(x=>{
      if(!x?.route_id)return;
      if(!attemptsByRoute.has(x.route_id))attemptsByRoute.set(x.route_id,[]);
      attemptsByRoute.get(x.route_id).push(x);
    });

    const workerByRoute=new Map();
    workers.forEach(x=>{
      if(x?.route_id&&!workerByRoute.has(x.route_id))workerByRoute.set(x.route_id,x);
    });

    const paymentByRoute=new Map();
    payments.forEach(x=>{
      if(x?.route_id&&!paymentByRoute.has(x.route_id))paymentByRoute.set(x.route_id,x);
    });

    const rows=routes.map(r=>{
      const ats=attemptsByRoute.get(r.route_id)||[];
      const slipIds=[...new Set(ats.map(x=>x.slip_id).filter(Boolean))];
      const slipNos=slipIds.map(id=>slipNoById.get(id)).filter(Boolean);
      const details=slipIds.flatMap(id=>salesBySlip.get(id)||[]);
      let sState=salesState(details,slipIds,hasDetailBatch);
      const matchedSlipIds=[...new Set(details.map(x=>x?.slip_id).filter(Boolean))];
      const missingSalesSlipIds=slipIds.filter(id=>!matchedSlipIds.includes(id));
      // 便に複数原票がある場合、一部だけ売上明細が見つかっても「完全連動」にしない。
      // 全原票に売上明細が存在し、かつ全金額が確定した時だけKNOWN。
      if(sState==='KNOWN'&&missingSalesSlipIds.length) sState='PARTIAL_MATCH';
      const salesKnown=sState==='KNOWN';
      const salesAmount=salesKnown?details.reduce((a,x)=>a+Number(x.amount),0):null;

      const pay=paymentByRoute.get(r.route_id)||null;
      const pState=paymentState(pay,hasPaymentBatch);
      const paymentKnown=pState==='KNOWN'||pState==='ZERO_PAYMENT';
      const paymentAmount=paymentKnown?Number(pay?.amount||0):null;

      const rw=workerByRoute.get(r.route_id)||null;
      const workerName=clean(rw?.source_worker_name);
      const master=workerName&&window.WORKERS?.find?WORKERS.find(workerName,r.delivery_date):null;

      const profitabilityConfirmed=
        slipIds.length>0 &&
        salesKnown &&
        paymentKnown;

      let linkLevel='未連動';
      const linkedParts=[
        !!rw,
        slipIds.length>0,
        salesKnown,
        paymentKnown
      ].filter(Boolean).length;
      if(profitabilityConfirmed) linkLevel='完全連動';
      else if(linkedParts>1) linkLevel='部分連動';

      return {
        routeId:r.route_id,
        ym:period,
        date:clean(r.delivery_date),
        headNumber:clean(r.head_no),
        worker:workerName,
        companyName:clean(master?.companyName),
        operationType:clean(master?.operationType),
        workerRegistered:!!master,

        // 配送件数はDELIVERY_LISTに載っている原票件数。売上照合の成否で0件にしない。
        slipIds:slipIds,
        slips:slipNos,
        slipRows:[],
        count:slipIds.length,
        listedCount:slipIds.length,

        sales:salesAmount,
        salesStatus:sState,
        payment:paymentAmount,
        paymentStatus:pState,
        paymentSource:paymentKnown?'Canonical ROUTE_PAYMENT':'',
        headPayment:pay||null,

        vehicleCompanyCode:clean(pay?.source_vehicle_company_code),
        workerCode:clean(pay?.source_worker_code),
        toll:finite(pay?.toll_amount)?Number(pay.toll_amount):null,

        linkLevel,
        profitabilityConfirmed,
        margin:profitabilityConfirmed?salesAmount-paymentAmount:null,
        avg:salesKnown&&slipIds.length?salesAmount/slipIds.length:null,
        status:statusText({rw,slipIds,salesStatus:sState,paymentStatus:pState}),
        matchMode:'Canonical',
        partner:'',
        yoshaCode:'',
        canonical:true
      };
    });

    // 北埼玉の「でんきち」センター台帳は現場ヘッドへの振分前に登録される。
    // 原票の同日・別ヘッド重複だけを検出する（他荷主や傭車料には適用しない）。
    // 荷主コードの確定までは自動除外せず、監査用の分類にとどめる。
    const shipperCodesBySlipNo=new Map();
    const ambiguousShipperSlips=new Set();
    slips.forEach(x=>{const no=clean(x.slip_id),code=clean(x.shipper_source_code),quality=clean(x.quality_status);if(quality==='CONFLICT')ambiguousShipperSlips.add(no);if(!no)return;if(!shipperCodesBySlipNo.has(no)){shipperCodesBySlipNo.set(no,code);return;}const prior=shipperCodesBySlipNo.get(no);if(prior&&code&&prior!==code)ambiguousShipperSlips.add(no);if(!prior&&code)shipperCodesBySlipNo.set(no,code);});
    ambiguousShipperSlips.forEach(no=>shipperCodesBySlipNo.set(no,''));
    const allocationAudit=[];
    const centerWorkerNames=new Set(['北さいたまセンター','北埼玉センター']);
    const fieldRoutesByDateSlip=new Map();
    rows.forEach(row=>{
      if(!clean(row.worker)||centerWorkerNames.has(clean(row.worker)))return;
      for(const id of row.slipIds||[]){
        const key=JSON.stringify([row.date,id]);
        if(!fieldRoutesByDateSlip.has(key))fieldRoutesByDateSlip.set(key,[]);
        fieldRoutesByDateSlip.get(key).push(row);
      }
    });
    const fieldRoutesByDateNumber=new Map();
    rows.forEach(row=>{
      if(!clean(row.worker)||centerWorkerNames.has(clean(row.worker)))return;
      for(const id of row.slipIds||[]){
        const no=slipNoById.get(id);
        if(!no)continue;
        const key=JSON.stringify([row.date,no]);
        if(!fieldRoutesByDateNumber.has(key))fieldRoutesByDateNumber.set(key,[]);
        fieldRoutesByDateNumber.get(key).push({route:row,slipId:id});
      }
    });
    rows.forEach(row=>{
      if(!centerWorkerNames.has(clean(row.worker)))return;
      const assigned=[];
      const unassigned=[];
      const slipAudit=[];
      for(const id of row.slipIds||[]){
        const no=slipNoById.get(id)||'';
        const others=id?(fieldRoutesByDateSlip.get(JSON.stringify([row.date,id]))||[]).filter(x=>x.routeId!==row.routeId):[];
        const numberMatches=no?(fieldRoutesByDateNumber.get(JSON.stringify([row.date,no]))||[]).filter(x=>x.route.routeId!==row.routeId&&x.slipId!==id):[];
        const centerShipper=shipperCodesBySlipNo.get(id)||'';
        const numberOnlyMatches=numberMatches.filter(x=>!centerShipper||!shipperCodesBySlipNo.get(x.slipId)||shipperCodesBySlipNo.get(x.slipId)===centerShipper);
        const differentShipperMatches=numberMatches.filter(x=>centerShipper&&shipperCodesBySlipNo.get(x.slipId)&&shipperCodesBySlipNo.get(x.slipId)!==centerShipper);
        const confirmedNumberMatches=numberOnlyMatches.filter(x=>centerShipper&&shipperCodesBySlipNo.get(x.slipId)===centerShipper);
        const unknownShipperMatches=numberOnlyMatches.filter(x=>!centerShipper||!shipperCodesBySlipNo.get(x.slipId));
        const numberOnlyHeads=others.length?[]:[...new Set(confirmedNumberMatches.map(x=>x.route.headNumber))];
        const unknownShipperHeads=others.length?[]:[...new Set(unknownShipperMatches.map(x=>x.route.headNumber))];
        if(others.length)assigned.push(no);else unassigned.push(no);
        slipAudit.push({slipNo:no,slipId:id,shipperCode:shipperCodesBySlipNo.get(id)||'',allocationStatus:others.length?'ASSIGNED_TO_OTHER_HEAD':'NOT_FOUND_ON_OTHER_HEAD',otherHeadNumbers:[...new Set(others.map(x=>x.headNumber))],numberOnlyHeadNumbers:numberOnlyHeads,unknownShipperHeadNumbers:unknownShipperHeads,differentShipperHeadNumbers:[...new Set(differentShipperMatches.map(x=>x.route.headNumber))]});
      }
      if(assigned.length||unassigned.length){
        row.allocationAudit={status:'REVIEW_REQUIRED',slipAudit,assignedSlipNos:assigned,unassignedSlipNos:unassigned,shipperCodes:[...new Set(row.slipIds.map(id=>shipperCodesBySlipNo.get(id)).filter(Boolean))],unknownShipperCount:row.slipIds.filter(id=>!shipperCodesBySlipNo.get(id)).length,numberOnlyCount:slipAudit.filter(x=>x.numberOnlyHeadNumbers.length).length,unknownShipperMatchCount:slipAudit.filter(x=>x.unknownShipperHeadNumbers.length).length,differentShipperCount:slipAudit.filter(x=>x.differentShipperHeadNumbers.length).length};
        allocationAudit.push({date:row.date,headNumber:row.headNumber,worker:row.worker,slipAudit,assignedCount:assigned.length,unassignedCount:unassigned.length,unassignedSlipNos:unassigned,shipperCodes:row.allocationAudit.shipperCodes,unknownShipperCount:row.allocationAudit.unknownShipperCount,numberOnlyCount:row.allocationAudit.numberOnlyCount,unknownShipperMatchCount:row.allocationAudit.unknownShipperMatchCount,differentShipperCount:row.allocationAudit.differentShipperCount});
      }
    });

    const sourceStatus={
      routePdf:hasDeliveryList,
      headPayment:hasPaymentBatch,
      workerCsv:hasWorkerSales,
      productCsv:hasShipperArea,
      skdl0001:false
    };

    // Read-only reconciliation summary; never use it to adjust route revenue.
    const salesReconciliation={available:hasWorkerSales&&hasShipperArea&&Array.isArray(e.RECONCILIATION_RESULT),exact:0,variance:0,workerOnly:0,shipperOnly:0,neither:0,unknown:0,details:[]};
    if(salesReconciliation.available){
      for(const item of arr(e.RECONCILIATION_RESULT)){
        if(item.metric!=='SALES_AMOUNT')continue;
        const presence=item.source_presence;
        // UNKNOWN_AMOUNT takes precedence over presence buckets. Retain presence
        // in detail/CSV so "present but blank" cannot be mistaken for an absent source.
        const missingAmount=((presence==='BOTH'||presence==='WORKER_ONLY')&&!finite(item.left_value))
          ||((presence==='BOTH'||presence==='SHIPPER_ONLY')&&!finite(item.right_value));
        const status=missingAmount?'UNKNOWN_AMOUNT':item.status;
        if(status==='UNKNOWN_AMOUNT')salesReconciliation.unknown++;
        else if(presence==='BOTH'&&status==='EXACT')salesReconciliation.exact++;
        else if(presence==='BOTH'&&status==='SOURCE_VARIANCE')salesReconciliation.variance++;
        else if(presence==='WORKER_ONLY')salesReconciliation.workerOnly++;
        else if(presence==='SHIPPER_ONLY')salesReconciliation.shipperOnly++;
        else if(presence==='NEITHER')salesReconciliation.neither++;
        else salesReconciliation.unknown++;
        if(presence!=='BOTH'||status!=='EXACT'){
          salesReconciliation.details.push({
            slipNo:slipNoById.get(item.target_id)||'',
            slipId:clean(item.target_id),
            shipperCode:shipperCodesBySlipNo.get(item.target_id)||'',
            presence:presence||'UNKNOWN',
            status:clean(status),
            workerAmount:finite(item.left_value)?Number(item.left_value):null,
            shipperAmount:finite(item.right_value)?Number(item.right_value):null,
            difference:status!=='UNKNOWN_AMOUNT'&&finite(item.difference)?Number(item.difference):null
          });
        }
      }
    }

    const routeSlipTotal=rows.reduce((a,r)=>a+r.listedCount,0);
    const salesLinkedSlipTotal=rows
      .filter(r=>r.salesStatus==='KNOWN')
      .reduce((a,r)=>a+r.listedCount,0);

    return {
      ym:period,
      rows:[],
      routes:rows,
      source:'CANONICAL',
      diagnostics:{
        ym:period,
        allocationAudit,
        salesReconciliation,
        sourceStatus,
        routeCount:rows.length,
        routeSlipTotal,
        matchedRouteSlipCount:salesLinkedSlipTotal,
        unmatchedRouteSlipCount:Math.max(0,routeSlipTotal-salesLinkedSlipTotal),
        workerSlipTotal:0,
        unmatchedWorkerSlipCount:0,
        productSlipTotal:0,
        unmatchedProductSlipCount:0,
        paymentRowTotal:payments.length,

        routesWithoutPayment:rows.filter(r=>!['KNOWN','ZERO_PAYMENT'].includes(r.paymentStatus)).length,
        routesNoPaymentRecord:rows.filter(r=>r.paymentStatus==='NO_RECORD').length,
        routesZeroPayment:rows.filter(r=>r.paymentStatus==='ZERO_PAYMENT').length,
        routesUnknownPayment:rows.filter(r=>r.paymentStatus==='UNKNOWN_AMOUNT').length,
        routesPaymentSourceMissing:rows.filter(r=>r.paymentStatus==='SOURCE_NOT_REGISTERED').length,

        routesWithoutWorker:rows.filter(r=>r.status==='作業者未一致').length,
        routesWithUnregisteredWorker:rows.filter(r=>r.worker&&!r.workerRegistered).length,
        unregisteredWorkers:[...new Set(rows.filter(r=>r.worker&&!r.workerRegistered).map(r=>r.worker))],
        pdfNoiseWorkerCount:0,
        routesWithoutSales:rows.filter(r=>r.salesStatus!=='KNOWN').length,
        unmatchedSalesDetails:rows.filter(r=>r.salesStatus!=='KNOWN').map(r=>({
          date:r.date,headNumber:r.headNumber,status:r.salesStatus,
          slipNos:[...(r.slips||[])]
        })),
        unmatchedPaymentDetails:rows.filter(r=>!['KNOWN','ZERO_PAYMENT'].includes(r.paymentStatus)).map(r=>({
          date:r.date,headNumber:r.headNumber,status:r.paymentStatus
        })),

        integrationRate:routeSlipTotal?salesLinkedSlipTotal/routeSlipTotal*100:0,
        fullyLinkedRoutes:rows.filter(r=>r.linkLevel==='完全連動').length,
        partiallyLinkedRoutes:rows.filter(r=>r.linkLevel==='部分連動').length,
        unlinkedRoutes:rows.filter(r=>r.linkLevel==='未連動').length,
        headLinkedRoutes:rows.filter(r=>r.paymentStatus==='KNOWN'||r.paymentStatus==='ZERO_PAYMENT').length,
        headPaymentRowTotal:payments.filter(x=>x.absence_status!=='NO_RECORD').length,

        dataPath:'CANONICAL',
        noMixedAggregation:true,
        note:'DELIVERY_LIST CURRENTを便の基礎SOURCEとし、他SOURCE不足は部分連動として保持。Legacyとの混在集計はしない。'
      }
    };
  }

  async function availableMonths(){
    const legacy=window.LEDGER?.availableMonths?.()||[];
    if(!window.Repository?.NormalizedSource?.listPeriods) return [...new Set(legacy)].sort();
    try{
      const r=await Repository.NormalizedSource.listPeriods('DELIVERY_LIST');
      // 便別採算の月一覧は便の基礎SOURCEであるDELIVERY_LISTを正本とする。
      // Legacy月も移行期間中は残し、Normalized CURRENT登録月を必ず選択可能にする。
      return [...new Set([...(r?.periods||[]),...legacy])].filter(x=>/^\d{6}$/.test(String(x))).sort();
    }catch(e){
      console.warn('[CanonicalRouteLedger] period index load failed',e);
      return [...new Set(legacy)].sort();
    }
  }

  async function buildMonth(period,{force=false}={}){
    const ym=clean(period);
    if(!/^\d{6}$/.test(ym)) return {ym,routes:[],rows:[],diagnostics:null,source:'EMPTY'};
    if(!force&&cache.has(ym)) return cache.get(ym);

    if(!window.CANONICAL_MATERIALIZER?.materialize){
      const legacy=window.LEDGER?.buildMonth?.(ym)||{ym,routes:[],rows:[],diagnostics:null};
      return {...legacy,source:'LEGACY_FALLBACK',fallbackReason:'Canonical Materializer unavailable'};
    }

    try{
      const m=await CANONICAL_MATERIALIZER.materialize({period:ym});
      const batches=m?.snapshot?.materialization?.current_batches||{};

      // D4-34: Canonical便集計の基礎SOURCEはDELIVERY_LIST。
      // PL_ACTUALやWORKER_SALESだけが存在してもCanonical便へ切り替えない。
      if(!batches.DELIVERY_LIST){
        const legacy=window.LEDGER?.buildMonth?.(ym)||{ym,routes:[],rows:[],diagnostics:null};
        const out={
          ...legacy,
          source:'LEGACY_FALLBACK',
          fallbackReason:'DELIVERY_LIST CURRENT not registered',
          canonicalSourceStatus:{
            DELIVERY_LIST:false,
            ROUTE_PAYMENT:!!batches.ROUTE_PAYMENT,
            WORKER_SALES:!!batches.WORKER_SALES,
            SHIPPER_AREA:!!batches.SHIPPER_AREA
          }
        };
        cache.set(ym,out);
        return out;
      }

      const out=build(m.snapshot,ym);
      cache.set(ym,out);
      return out;
    }catch(e){
      console.warn('[CanonicalRouteLedger] materialize failed',e);
      const legacy=window.LEDGER?.buildMonth?.(ym)||{ym,routes:[],rows:[],diagnostics:null};
      return {...legacy,source:'LEGACY_FALLBACK',fallbackReason:e?.message||String(e)};
    }
  }

  function invalidate(period){
    if(period) cache.delete(clean(period));
    else cache.clear();
  }

  window.addEventListener?.('normalized-source-updated',ev=>{
    const p=clean(ev?.detail?.period);
    if(p) invalidate(p);
  });

  window.CANONICAL_ROUTE_LEDGER=Object.freeze({buildMonth,availableMonths,invalidate,_internal:Object.freeze({build,paymentState,salesState})});
})();
