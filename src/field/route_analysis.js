/* route_analysis.js : DELIVERY_LIST × WORKER_SALES / SHIPPER_AREA × ROUTE_PAYMENT の便別採算分析 */
'use strict';
(function(){
  if (window.ROUTE_ANALYSIS_UI) return;

  const norm = v => String(v ?? '').normalize('NFKC').replace(/[\s　]+/g,'').trim();
  const fmt = v => Math.round(Number(v||0)).toLocaleString('ja-JP');
  const esc = v => String(v ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  const ymOfDate = d => String(d||'').replace(/\D/g,'').slice(0,6);

  async function pdfjs(){
    if (window.pdfjsLib) return window.pdfjsLib;
    const mod = await import('https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.4.168/pdf.min.mjs');
    mod.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.4.168/pdf.worker.min.mjs';
    return mod;
  }

  let latestPdfjsPromise=null;
  async function latestPdfjs(){
    if(latestPdfjsPromise) return latestPdfjsPromise;
    latestPdfjsPromise=(async()=>{
      const mod=await import('https://cdn.jsdelivr.net/npm/pdfjs-dist@6.2.108/build/pdf.min.mjs');
      mod.GlobalWorkerOptions.workerSrc='https://cdn.jsdelivr.net/npm/pdfjs-dist@6.2.108/build/pdf.worker.min.mjs';
      return mod;
    })();
    return latestPdfjsPromise;
  }

  async function readTextContent(page){
    // 通常APIが空配列を返す旧式PDF向けに、同じPDF.jsのstream APIも試す。
    const normal=await page.getTextContent({includeMarkedContent:true,disableNormalization:false});
    if((normal?.items||[]).length) return {items:normal.items,source:'text'};
    if(typeof page.streamTextContent!=='function') return {items:[],source:'text-empty'};
    const stream=page.streamTextContent({includeMarkedContent:true,disableNormalization:false});
    const reader=stream.getReader();
    const items=[];
    try{
      while(true){
        const {value,done}=await reader.read();
        if(done) break;
        if(Array.isArray(value?.items)) items.push(...value.items);
      }
    }finally{
      try{reader.releaseLock();}catch(_){ }
    }
    return {items,source:items.length?'stream':'stream-empty'};
  }


  function pdfTextLines(items){
    const rows=[];
    for(const it of (items||[])){
      const text=String(it?.str||'').normalize('NFKC').replace(/\u0000/g,' ').trim();
      if(!text) continue;
      const tr=Array.isArray(it?.transform)?it.transform:[];
      const x=Number(tr[4]||0), y=Number(tr[5]||0);
      let row=rows.find(r=>Math.abs(r.y-y)<=3.2);
      if(!row){ row={y,parts:[]}; rows.push(row); }
      row.parts.push({x,text});
    }
    return rows
      .sort((a,b)=>b.y-a.y)
      .map(r=>r.parts.sort((a,b)=>a.x-b.x).map(v=>v.text).join(' ').replace(/\s+/g,' ').trim())
      .filter(Boolean);
  }

  function parsePageText(text, items){
    // 配達持出リスト実帳票向けの堅牢抽出。
    // PDF.js はラベルと値を視覚順とは異なる順序で返すことがあるため、
    // 「ラベル直後」だけに依存せず、ページ全体の候補から確定する。
    const rawItems=(items||[]).map(it=>String(it?.str||'').normalize('NFKC').replace(/\u0000/g,' ').trim()).filter(Boolean);
    const clean=String(text||rawItems.join(' ')).normalize('NFKC').replace(/\u0000/g,' ').replace(/[　\t]+/g,' ');
    const spaced=clean.replace(/\s+/g,' ').trim();
    const dense=rawItems.join('').replace(/\s+/g,'') || clean.replace(/\s+/g,'');
    const lines=pdfTextLines(items);

    // ヘッド番号：実帳票は 38 で始まる10桁。まずページ全体から直接取得。
    // 数字がPDF itemで分割されても rawItems.join('') なら復元できる。
    let head='';
    let hm=dense.match(/38\d{8}/);
    if(!hm) hm=spaced.match(/(?:^|\D)(\d{8,12})(?=\D|$)/);
    if(hm) head=(hm[1]||hm[0]||'').replace(/\D/g,'');

    // 配達日：ページには右上の印刷日時もあるため、全日付候補のうち
    // 「配達日」近傍を最優先。それでも取れなければ最後の日付を採用する。
    const datePattern=/(20\d{2})[\/\-年](\d{1,2})[\/\-月](\d{1,2})日?/g;
    let date='';
    let dateSource='';
    const labelPos=dense.indexOf('配達日');
    if(labelPos>=0){
      const near=dense.slice(labelPos, labelPos+160);
      const m=[...near.matchAll(datePattern)][0];
      if(m){ dateSource='label'; date=`${m[1]}-${String(m[2]).padStart(2,'0')}-${String(m[3]).padStart(2,'0')}`; }
    }
    if(!date){
      const all=[...dense.matchAll(datePattern)];
      const m=all.length ? all[all.length-1] : null;
      if(m){ dateSource='last'; date=`${m[1]}-${String(m[2]).padStart(2,'0')}-${String(m[3]).padStart(2,'0')}`; }
    }

    let worker='';
    const workerLine=lines.find(v=>/作業者(?!TEL)/.test(v))||'';
    let wm=workerLine.match(/作業者\s*[:：]?\s*(.+?)(?=\s+配達持出リスト|\s+作業者TEL|\s+支店|\s+20\d{2}[\/\-]\d{1,2}[\/\-]\d{1,2}|\s+Page\s*\d|$)/);
    if(!wm) wm=spaced.match(/作業者\s*[:：]?\s*(.+?)(?=\s+配達持出リスト|\s+作業者TEL|\s+支店|\s+20\d{2}[\/\-]\d{1,2}[\/\-]\d{1,2}|\s+Page\s*\d)/);
    if(wm) worker=wm[1].replace(/^[:：]\s*/,'').trim();
    // v7解析の既知の問題：ページによっては「作業者」ラベル直後の行に、
    // 印刷日時やページ番号（フッター相当）が同じ行として結合されるレイアウトがあり、
    // 従来の終端条件（配達持出リスト／作業者TEL／支店／行末）だけでは取り切れず、
    // 作業者名へ混入していた。抽出後に既知のノイズパターンを除去する（原因調査済み）。
    worker = worker
      .replace(/\s*20\d{2}[\/\-]\d{1,2}[\/\-]\d{1,2}\s+\d{1,2}:\d{2}(:\d{2})?.*$/,'')
      .replace(/\s*Page\s*\d+\s*\/\s*\d+.*$/i,'')
      .trim();
    // 北埼玉の配達持出リストには、割当前のセンターヘッドが「作業者」欄に
    // 明記される場合がある。視覚行でラベル・コロン・既知の名称が揃った
    // 場合だけSOURCE表記をそのまま保持し、割当監査に渡す。
    // それ以外のセンター名は従来どおりヘッダーノイズとして未確定にする。
    const explicitCenterWorker = /^(?:北さいたまセンター|北埼玉センター)$/.test(worker) &&
      /(?:^|\s)作業者\s*[:：]\s*(?:北さいたまセンター|北埼玉センター)(?=\s|$)/.test(workerLine);
    if (!explicitCenterWorker && /センター$/.test(worker) && worker.replace(/センター$/,'').length <= 6 && !/[　\s]/.test(worker.replace(/センター$/,''))) worker='';

    const slips=[...new Set((spaced.match(/(?:^|\D)([59]\d{11})(?=\D|$)/g)||[])
      .map(v=>(v.match(/[59]\d{11}/)||[])[0]).filter(Boolean))];
    return {headNumber:head,date,worker,slips,_debug:{dateSource,itemCount:rawItems.length,denseHead:dense.slice(0,220)}};
  }

  function parsePageRoutes(text,items){
    const base=parsePageText(text,items);
    const lines=pdfTextLines(items);

    // 便の正本アンカーは帳票ヘッダーの「配達日」「ヘッド番号」。
    // 実PDFでは日付とヘッドが別text item/別列になるため、
    // 数字を連結して「日付8桁+ヘッド10桁」が隣接することを要求しない。
    // 各ページのヘッダーから日付・ヘッドを確定し、同一ヘッドの複数ページは後段で統合する。
    const routes=new Map();
    const validYmd=ymd=>{
      if(!/^20\d{6}$/.test(ymd))return '';
      const yyyy=Number(ymd.slice(0,4)),mm=Number(ymd.slice(4,6)),dd=Number(ymd.slice(6,8));
      const dt=new Date(Date.UTC(yyyy,mm-1,dd));
      if(yyyy<2000||yyyy>2099||mm<1||mm>12||dd<1||dd>31||
        dt.getUTCFullYear()!==yyyy||dt.getUTCMonth()!==mm-1||dt.getUTCDate()!==dd)return '';
      return `${ymd.slice(0,4)}-${ymd.slice(4,6)}-${ymd.slice(6,8)}`;
    };
    // 文字アイテムの順序と視覚行の両方を利用し、印刷日時を配達日と誤認しない。
    const headerLines=lines.slice(0,16).map(v=>String(v||'').normalize('NFKC'));
    const headerText=headerLines.join(' ');
    const rawHeader=String(text||'').normalize('NFKC');
    const parseDate=source=>{
      const m=source.match(/配達日\s*[:：]?\s*(20\d{2})\s*[\/\-年]\s*(\d{1,2})\s*[\/\-月]\s*(\d{1,2})日?/);
      return m?validYmd(m[1]+m[2].padStart(2,'0')+m[3].padStart(2,'0')):'';
    };
    let date=parseDate(headerText)||parseDate(rawHeader);
    let head=(headerText.match(/ヘッド番号\s*[:：]?\s*(38\d{8})/)||rawHeader.match(/ヘッド番号\s*[:：]?\s*(38\d{8})/))?.[1]||'';
    // 実帳票では「202606013812440015」と連続した数字列として取得される。
    // 印刷日時ではなく、妥当な配達日8桁＋ヘッド10桁の組を優先する。
    const headerDigits=headerLines.map(line=>line.replace(/\D/g,''));
    const candidates=[...headerDigits,rawHeader.replace(/\D/g,'')];
    for(const digits of candidates){
      for(const m of digits.matchAll(/(20\d{6})(38\d{8})/g)){
        const verified=validYmd(m[1]);
        if(verified){date=verified;head=m[2];break;}
      }
      if(date&&head)break;
    }
    // ラベルと値が別アイテムでも、各ページのヘッダー内から検出する。
    if(!head)head=(headerText.match(/38\d{8}/)||rawHeader.match(/38\d{8}/))?.[0]||'';
    if(!date){
      const labelIndex=headerText.indexOf('配達日');
      const near=labelIndex>=0?headerText.slice(labelIndex,labelIndex+140):'';
      const m=near.match(/20\d{6}/);
      if(m)date=validYmd(m[0]);
    }
    if(date&&head){
      routes.set(date+'|'+head,{...base,date,headNumber:head,slips:[],_debug:{...(base._debug||{}),anchor:'page-header'}});
    }
    // 伝票行は行番号（10,20,...）と原票番号12桁で判定する。
    // 荷主側伝票番号は7～14桁など変動するため桁数で除外しない。
    // 余白・PDF文字分割に対応し、行の最後に現れる原票番号を採用する。
    const slips=[];
    for(const line of lines){
      const normalized=String(line||'').normalize('NFKC').trim();
      if(!/^\d{1,4}\s+\S/.test(normalized))continue;
      if(/^\d{1,4}\s+(?:小計|合計|件数)/.test(normalized))continue;
      const beforeStatus=normalized.split(/(?:\s(?:OK|NG|留守電|伝票)\b|伝票[:：])/)[0];
      const matches=[...beforeStatus.matchAll(/(?:^|[^\d])([59]\d{11})(?!\d)/g)];
      if(matches.length)slips.push(matches[matches.length-1][1]);
    }
    for(const r of routes.values())r.slips=[...new Set(slips)];

    if(routes.size)return [...routes.values()];
    // ヘッダー未確定のページを推測で1便として登録しない。
    return [];
  }

  async function operatorTextFallback(page, lib){
    // Some legacy/encrypted PDFs return zero items from getTextContent() even though
    // PDF.js can decode the page's text drawing operators.  Read those decoded
    // glyphs as a fallback; this does not OCR or change the source PDF.
    const opList=await page.getOperatorList();
    const out=[];
    const OPS=lib.OPS||{};
    const textFns=new Set([OPS.showText, OPS.showSpacedText, OPS.nextLineShowText, OPS.nextLineSetSpacingShowText].filter(v=>v!==undefined));
    const append=v=>{
      if(v==null) return;
      if(typeof v==='string'){ out.push(v); return; }
      if(Array.isArray(v)){ v.forEach(append); return; }
      if(typeof v==='object'){
        if(typeof v.unicode==='string') out.push(v.unicode);
        else if(typeof v.fontChar==='string') out.push(v.fontChar);
      }
    };
    for(let i=0;i<(opList.fnArray||[]).length;i++){
      if(!textFns.has(opList.fnArray[i])) continue;
      append(opList.argsArray?.[i]);
      out.push(' ');
    }
    return out.join('').replace(/\s+/g,' ').trim();
  }

  async function parsePdfWithEngine(file, lib, engineName, assetBase){
    const data=new Uint8Array(await file.arrayBuffer());
    const task=lib.getDocument({
      data,
      cMapUrl:`${assetBase}cmaps/`,
      cMapPacked:true,
      standardFontDataUrl:`${assetBase}standard_fonts/`,
      isEvalSupported:false,
      useWorkerFetch:false
    });
    const pdf=await task.promise;
    const map=new Map();
    const diagnostics=[];
    for(let p=1;p<=pdf.numPages;p++){
      const page=await pdf.getPage(p);
      let items=[];
      let source='';
      let fallbackChars=0;
      try{
        const tr=await readTextContent(page);
        items=tr.items||[];
        source=tr.source||'';
      }catch(e){
        source=`text-error:${e?.name||'Error'}`;
      }
      let text=items.map(x=>x?.str||'').join(' ');
      if(!items.length){
        try{
          text=await operatorTextFallback(page,lib);
          fallbackChars=text.length;
          if(fallbackChars) source='operator';
        }catch(_){ }
      }
      const pageRoutes=parsePageRoutes(text,items);
      const compact=String(text||'').normalize('NFKC').replace(/\u0000/g,' ').replace(/\s+/g,' ').trim();
      const visualLines=pdfTextLines(items)||[];
      const digitRuns=visualLines.map(x=>String(x||'').replace(/\D/g,'')).filter(Boolean);
      // 診断は「結果」だけでなく、便抽出に使う実際の視覚行を残す。
      // これで同一PDF内の2便目以降が、日付省略・別列・別ページ等のどの構造なのかを
      // 推測せずブラウザ上で確認できる。
      const routeEvidence=visualLines.map((line,i)=>{
        const normalized=String(line||'').normalize('NFKC');
        const dense=normalized.replace(/\D/g,'');
        const hasHead=/38\d{8}/.test(dense);
        const hasSlip=/[59]\d{11}/.test(dense);
        const hasDate=/20\d{6}/.test(dense);
        return (hasHead||hasSlip||hasDate)?{line:i+1,text:normalized.slice(0,420),digits:dense.slice(0,220)}:null;
      }).filter(Boolean).slice(0,120);
      diagnostics.push({
        page:p,head:pageRoutes.map(r=>r.headNumber).join(','),date:pageRoutes[0]?.date||'',routeCount:pageRoutes.length,
        slipCount:[...new Set(pageRoutes.flatMap(r=>r.slips||[]))].length,
        items:items.length,fallbackChars,engine:engineName,source,
        textChars:compact.length,
        textSample:compact.slice(0,500),
        digitSamples:digitRuns.slice(0,40),
        routeEvidence
      });
      for(const r of pageRoutes){
        r._source_page=p;
        if(!r.headNumber||!r.date) continue;
        const key=`${r.date}|${r.headNumber}`;
        const old=map.get(key)||{...r,slips:[]};
        if(!old.worker&&r.worker) old.worker=r.worker;
        old.slips=[...new Set([...(old.slips||[]),...(r.slips||[])])];
        map.set(key,old);
      }
    }
    try{await pdf.destroy();}catch(_){ }
    const routes=[...map.values()];
    routes._diagnostics=diagnostics;
    return routes;
  }

  async function parsePdf(file){
    // v7: 旧4.4系で文字レイヤーが空になる帳票は、最新安定版PDF.jsへ自動フォールバック。
    // 抽出ルールや保存形式は変えず、PDF解釈エンジンだけを二段構えにする。
    const attempts=[];
    let firstRoutes=[];
    try{
      const lib=await pdfjs();
      const r=await parsePdfWithEngine(file,lib,'pdfjs-4.4.168','https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.4.168/');
      firstRoutes=r;
      attempts.push(...(r._diagnostics||[]));
      // A non-empty route array is not proof of a valid extraction: older PDF.js can
      // return one header-only route per file while dropping all detail slips.
      // Retry with the second engine whenever detail extraction is empty.
      if(r.length && r.some(route=>(route.slips||[]).length>0)) return r;
    }catch(e){
      attempts.push({page:0,head:'',date:'',items:0,fallbackChars:0,engine:'pdfjs-4.4.168',source:`engine-error:${e?.name||'Error'}`});
    }
    try{
      const lib=await latestPdfjs();
      const r=await parsePdfWithEngine(file,lib,'pdfjs-6.2.108','https://cdn.jsdelivr.net/npm/pdfjs-dist@6.2.108/');
      r._diagnostics=[...attempts,...(r._diagnostics||[])];
      const quality=rows=>({routes:rows.length,slips:rows.reduce((n,x)=>n+(x.slips||[]).length,0)});
      const firstQuality=quality(firstRoutes),retryQuality=quality(r);
      if(firstRoutes.length && (firstQuality.slips>retryQuality.slips ||
        (firstQuality.slips===retryQuality.slips && firstQuality.routes>retryQuality.routes))){
        firstRoutes._diagnostics=r._diagnostics;
        return firstRoutes;
      }
      return r;
    }catch(e){
      const routes=[];
      routes._diagnostics=[...attempts,{page:0,head:'',date:'',items:0,fallbackChars:0,engine:'pdfjs-6.2.108',source:`engine-error:${e?.name||'Error'}`}];
      if(firstRoutes.length){firstRoutes._diagnostics=routes._diagnostics;return firstRoutes;}
      return routes;
    }
  }


  function joinedRows(ym){
    if (!window.LEDGER?.buildMonth) return [];
    return LEDGER.buildMonth(ym).routes;
  }

  async function isPdfMagicBytes(file){
    try{
      const head = await file.slice(0,5).arrayBuffer();
      const bytes = new Uint8Array(head);
      const s = String.fromCharCode(...bytes);
      return s === '%PDF-';
    }catch(_){ return true; } // 読めない場合は既存の解析処理側の判定に委ねる（過検知を避ける）
  }

  // DELIVERY_LIST is imported per delivery day but CURRENT is monthly.
  // Keep existing date/head/slip evidence; a repeated PDF is not a new delivery.
  // Do not infer deletion from an omitted slip or promote legacy rows into SOURCE.
  const deliveryRouteKey=r=>JSON.stringify([String(r?.delivery_date||r?.date||'').trim(),String(r?.head_no||r?.headNumber||'').trim()]);
  const deliveryRecordKey=r=>JSON.stringify([deliveryRouteKey(r),String(r?.slip_no??'').trim()]);
  function mergeDeliveryCurrentRecords(prior,incoming,ym){
    const recordsByKey=new Map();
    const checkRows=rows=>{
      for(const row of rows){
        if(!row||row.document_type!=='DELIVERY_LIST'||String(row.delivery_date||'').replace(/\D/g,'').slice(0,6)!==ym||!String(row.head_no||'').trim()||!row.source_record_id)
          throw new Error('正規化配達持出データの年月・ヘッド・原票キーに不備があります。CURRENTは変更していません。');
        const key=deliveryRecordKey(row), old=recordsByKey.get(key);
        if(!old){recordsByKey.set(key,row);continue;}
        // Keep an existing source row unless the new observation supplies a
        // previously missing label or explicitly re-observes a deleted record.
        if((old.is_deleted&&!row.is_deleted)||(!old.source_worker1_label&&row.source_worker1_label&&!row.is_deleted)){
          recordsByKey.set(key,row);
        }
      }
    };
    const labelsByRoute=new Map();
    for(const row of [...prior,...incoming]){
      if(row?.is_deleted||!String(row?.source_worker1_label||'').trim())continue;
      const route=deliveryRouteKey(row), label=norm(row.source_worker1_label);
      const comparable=(label==='北さいたまセンター'||label==='北埼玉センター')?'北埼玉センター':label;
      const old=labelsByRoute.get(route);
      if(old&&old!==comparable)throw new Error('同日・同ヘッドの作業者表記が既存資料と異なります。元資料を確認してください。CURRENTは変更していません。');
      labelsByRoute.set(route,comparable);
    }
    checkRows(prior);
    const beforeKeys=new Set(recordsByKey.keys());
    const beforeRows=new Map(recordsByKey);
    checkRows(incoming);
    const records=[...recordsByKey.values()];
    const added=records.filter(x=>!beforeKeys.has(deliveryRecordKey(x))).length;
    const updated=records.filter(x=>beforeKeys.has(deliveryRecordKey(x))&&beforeRows.get(deliveryRecordKey(x))!==x).length;
    return {records,added,updated,unchanged:added===0&&updated===0&&records.length===prior.length};
  }

  function countLegacyOnlyRoutes(legacyRoutes,records){
    const active=records.filter(r=>!r.is_deleted);
    const routeKeys=new Set(active.map(deliveryRouteKey));
    const slipKeys=new Set(active.map(deliveryRecordKey));
    return (legacyRoutes||[]).filter(r=>{
      if(!r?.headNumber||!r?.date)return false;
      const key=deliveryRouteKey(r);
      if(!routeKeys.has(key))return true;
      return (r.slips||[]).some(s=>!slipKeys.has(deliveryRecordKey({date:r.date,headNumber:r.headNumber,slip_no:s})));
    }).length;
  }

  let deliveryImportInProgress=false;
  async function importFiles(files,expectedYm=''){
    const all=[...files];
    const arr=all.filter(f=>/\.pdf$/i.test(f.name));
    const msg=document.getElementById('route-import-msg');
    if(!arr.length||arr.length!==all.length){
      const error='この欄はPDF専用です。選択されたファイルを確認してください。登録は行っていません。';
      if(msg) msg.innerHTML='<span style="color:#991b1b;font-weight:700">'+esc(error)+'</span>';
      return {ok:false,error};
    }
    if(deliveryImportInProgress){
      const error='配達持出PDFを取込中です。完了後に再実行してください。';
      window.UI?.toast?.(error,'warn');
      return {ok:false,error};
    }
    deliveryImportInProgress=true;
    try{
      if(msg) msg.innerHTML='<span style="color:#334155;font-weight:700">PDFを解析中です…</span>';
      const repo=window.Repository?.NormalizedSource;
      if(!repo?.loadCurrent||!repo?.saveBatch||!window.SOURCE_NORMALIZER?.normalizeDeliveryListRoutes)
        throw new Error('正規化SOURCEの取込機能が未読込です。登録は行っていません。');
      const nonPdf=[];
      for(const f of arr)if(!(await isPdfMagicBytes(f)))nonPdf.push(f.name);
      if(nonPdf.length)throw new Error('PDF形式ではないファイルが含まれています：'+nonPdf.join('、')+'。登録は行っていません。');
      const byYm=new Map();
      const normalizedDeliveryByYm=new Map();
      let headerOnlyRoutes=0;
      for(const f of arr){
        const routes=await parsePdf(f);
        // Header-only results can mean text extraction failed. Do not save a
        // selected file if none of its routes has detail evidence.
        if(!routes.length||!routes.some(r=>(r.slips||[]).length>0)){
          const d=(routes._diagnostics||[]).slice(-6).map(x=>(x.engine||'?')+' P'+x.page+':日付='+(x.date||'×')+' / ヘッド='+(x.head||'×')+' / Text='+x.items+' / '+(x.source||''));
          throw new Error(f.name+'：配達便・原票明細を確認できませんでした。登録は行っていません。診断: '+(d.join('、')||'PDF文字情報なし'));
        }
        headerOnlyRoutes+=routes.filter(r=>!(r.slips||[]).length).length;
        const normalized=SOURCE_NORMALIZER.normalizeDeliveryListRoutes(routes,{file_name:f.name,center_id:window.CENTER?.id||null});
        if(!normalized.length)throw new Error(f.name+'：正規化SOURCEを生成できませんでした。登録は行っていません。');
        for(const rec of normalized){
          const nym=String(rec.year_month||'');
          if(!/^\d{6}$/.test(nym))throw new Error(f.name+'：配達年月を確定できませんでした。');
          if(!normalizedDeliveryByYm.has(nym))normalizedDeliveryByYm.set(nym,[]);
          normalizedDeliveryByYm.get(nym).push(rec);
        }
        for(const r of routes){
          const ym=ymOfDate(r.date);
          if(!ym)continue;
          if(!byYm.has(ym))byYm.set(ym,[]);
          byYm.get(ym).push(r);
        }
      }
      const detectedYms=[...new Set([...byYm.keys(),...normalizedDeliveryByYm.keys()])].sort();
      if(expectedYm&&(detectedYms.length!==1||detectedYms[0]!==expectedYm)){
        const actual=detectedYms.length?detectedYms.map(x=>x.slice(0,4)+'年'+Number(x.slice(4))+'月').join('、'):'判定不能';
        throw new Error('PDF内部の配達日は '+actual+' です。画面の対象年月 '+expectedYm.slice(0,4)+'年'+Number(expectedYm.slice(4))+'月 と一致しないため保存を中止しました。');
      }

      // Read and validate every affected CURRENT before any writes. If the
      // existing batch cannot be read, never create a replacement from the new PDF.
      const legacyData=Array.isArray(STATE.routeData)?STATE.routeData:[];
      const plans=[];
      for(const [ym,incoming] of normalizedDeliveryByYm){
        const current=await repo.loadCurrent('DELIVERY_LIST',ym,{preferCache:false});
        if(!current?.ok||!Array.isArray(current.records))
          throw new Error(ym+'：登録済みCURRENTを確認できません。既存データを保護するため取込を中止しました。');
        const priorId=current.batch?.batch_id||null;
        if(current.manifest?.current_batch_id && current.manifest.current_batch_id!==priorId)
          throw new Error(ym+'：CURRENTの参照が一致しません。保存を中止しました。');
        const merged=mergeDeliveryCurrentRecords(current.records,incoming,ym);
        const legacy=legacyData.find(x=>x.ym===ym);
        const legacyOnly=countLegacyOnlyRoutes(legacy?.routes,merged.records);
        // Initial migration must not hide previously visible legacy routes.
        // Require their original PDFs; never invent normalized evidence from STATE.
        if(!priorId&&legacyOnly)
          throw new Error(ym+'：旧データの未収録便が '+legacyOnly+' 便あります。初回CURRENT登録には該当月の元PDF一式が必要です。登録は行っていません。');
        plans.push({ym,priorId,legacyOnly,...merged,routes:byYm.get(ym)||[]});
      }

      const successful=[];
      const failures=[];
      let unchangedMonths=0;
      if(msg)msg.innerHTML='<span style="color:#334155;font-weight:700">既存CURRENTを保護しながら登録中です…</span>';
      for(const plan of plans){
        const {ym,priorId,records,unchanged}=plan;
        try{
          if(priorId&&unchanged){
            // No new logical records. Verify that the observed revision is
            // still current before accepting an idempotent re-import.
            const verified=await repo.loadCurrent('DELIVERY_LIST',ym,{preferCache:false});
            if(!verified?.ok||verified.batch?.batch_id!==priorId)throw new Error('CURRENTが変更されました。再取込してください。');
            unchangedMonths++;
            try{
              await window.DATA_PIPELINE_STATUS?.setStage?.(ym,'DELIVERY_LIST','SOURCE','OK',{message:'PDF matches verified CURRENT'});
              await window.DATA_PIPELINE_STATUS?.markNormalizedResult?.(ym,'DELIVERY_LIST',{ok:true,batch_id:priorId,record_count:verified.records.length});
            }catch(_e){}
          }else{
            const suffix=(globalThis.crypto&&typeof globalThis.crypto.randomUUID==='function')?globalThis.crypto.randomUUID().replace(/-/g,''):Date.now()+'_'+Math.random().toString(36).slice(2,10);
            const nr=await repo.saveBatch({document_type:'DELIVERY_LIST',period:ym,batch_id:'DELIVERY_LIST_'+ym+'_'+suffix,expected_current_batch_id:priorId,supersedes_batch_id:priorId,source_file_id:null,records,meta:{imported_at:new Date().toISOString()}});
            if(!nr?.ok)throw new Error(nr?.error||'CURRENT保存を確認できませんでした。');
            if(nr.period_index_ok===false)plan.indexWarning=true;
          }
          // Ensure the confirmed revision can be selected in the month list.
          // A failed index write does not undo CURRENT; repair only this verified month.
          try{
            const listed=await repo.listPeriods?.('DELIVERY_LIST');
            if(!listed?.ok||!listed.periods?.includes(ym)){
              const repaired=await repo.bootstrapPeriods?.('DELIVERY_LIST',[ym]);
              plan.indexWarning=!repaired?.ok||!repaired.periods?.includes(ym);
            }else plan.indexWarning=false;
          }catch(_e){plan.indexWarning=true;}
          successful.push(plan);
        }catch(e){
          failures.push({ym,error:e?.message||String(e)});
          console.warn('[DELIVERY_LIST] CURRENT save not confirmed',ym,e);
        }
      }

      // Update compatibility STATE only for months whose CURRENT was saved or
      // verified unchanged; preserve all unrelated fields (e.g. headPayments).
      let legacySaveOk=true;
      if(successful.length){
        const nextState=legacyData.slice();
        let legacyChanged=false;
        for(const plan of successful){
          const idx=nextState.findIndex(x=>x.ym===plan.ym);
          const previous=idx>=0?nextState[idx]:{};
          const merged=new Map();
          [...(previous.routes||[]),...plan.routes].forEach(r=>{
            const key=deliveryRouteKey(r);
            const prev=merged.get(key)||{...r,slips:[]};
            prev.worker=r.worker||prev.worker;
            prev.slips=[...new Set([...(prev.slips||[]),...(r.slips||[])])];
            merged.set(key,prev);
          });
          const mergedRoutes=[...merged.values()];
          if(idx<0||JSON.stringify(previous.routes||[])!==JSON.stringify(mergedRoutes)){
            const next={...previous,ym:plan.ym,routes:mergedRoutes,importedAt:new Date().toISOString(),source:'delivery_list_pdf'};
            if(idx>=0)nextState[idx]=next;else nextState.push(next);
            legacyChanged=true;
          }
          window.LEDGER?.invalidate?.(plan.ym);
          window.CANONICAL_ROUTE_LEDGER?.invalidate?.(plan.ym);
        }
        if(legacyChanged){
          STATE.routeData=nextState.sort((a,b)=>a.ym.localeCompare(b.ym));
          try{const saved=await Repository.Storage.save();if(saved===false)throw new Error('旧データ保存未確認');}
          catch(e){legacySaveOk=false;console.warn('[DELIVERY_LIST] compatibility STATE save failed',e);}
        }
        if(legacyChanged&&legacySaveOk&&window.CLOUD?.pushAll)SYNC_COORDINATOR.syncPush({onlyChanged:true}).then(r=>{if(!r?.ok)throw new Error(r?.error||'クラウド同期に失敗しました');}).catch(e=>{console.warn('[DELIVERY_LIST] compatibility STATE cloud sync failed',e);window.UI?.toast?.('CURRENT登録済みですが、旧データの同期を確認できませんでした。','warn');});
      }
      const count=new Set([...byYm.values()].flat().map(deliveryRouteKey)).size;
      const addedRecords=successful.reduce((sum,p)=>sum+p.added,0);
      const updatedRecords=successful.reduce((sum,p)=>sum+p.updated,0);
      const warningMonths=successful.filter(p=>p.indexWarning||p.legacyOnly).map(p=>p.ym+(p.indexWarning?' 月一覧未確認':'')+(p.legacyOnly?' 旧データのみ '+p.legacyOnly+'便':''));
      const warnings=[...warningMonths,...(headerOnlyRoutes?['原票明細のないヘッド '+headerOnlyRoutes+'便（要確認）']:[]),...(!legacySaveOk?['旧データ互換保存未確認']:[])];
      const error=failures.map(x=>x.ym+'：'+x.error).join('、');
      const note=arr.length+'ファイル・取込対象 '+count+'便 / CURRENT確認済 '+successful.length+'ヶ月（追加 '+addedRecords+'原票行・更新 '+updatedRecords+'行・変更なし '+unchangedMonths+'ヶ月）';
      if(msg)msg.innerHTML='<span style="color:'+(failures.length?'#991b1b':'#065f46')+';font-weight:700">'+esc(note+(error?' / 未確認 '+error:''))+'</span>'+(warnings.length?'<br><span style="color:#92400e">'+esc(warnings.join('、'))+'</span>':'');
      // Await the actual render so caller can reliably inspect CURRENT-derived UI.
      if(successful.length){
        if(successful.length===1){
          STATE.selYM=successful[0].ym;
          const sel=document.getElementById('route-ym-select');
          if(sel)sel.value=successful[0].ym;
        }
        try{await render();}
        catch(e){console.warn('[DELIVERY_LIST] CURRENT confirmed but render failed',e);warnings.push('配送分析の表示更新未確認');if(msg)msg.innerHTML+='<br><span style="color:#92400e">配送分析の表示更新未確認</span>';}
      }
      return {ok:failures.length===0&&successful.length>0,count,savedMonths:successful.length,failedMonths:failures.length,addedRecords,updatedRecords,unchangedMonths,legacySaveOk,warnings,error:error||undefined};
    }catch(e){
      console.error(e);
      if(msg)msg.innerHTML='<span style="color:#991b1b;font-weight:700">取込エラー：'+esc(e.message)+'</span>';
      if(expectedYm)throw e;
      return {ok:false,error:e?.message||String(e)};
    }finally{deliveryImportInProgress=false;}
  }

  function normalizeHeadPaymentDate(v){
    if(v instanceof Date && !Number.isNaN(v.getTime())){
      const y=v.getFullYear(),m=String(v.getMonth()+1).padStart(2,'0'),d=String(v.getDate()).padStart(2,'0');
      return `${y}-${m}-${d}`;
    }
    const d=String(v??'').replace(/\D/g,'').slice(0,8);
    return d.length===8 ? `${d.slice(0,4)}-${d.slice(4,6)}-${d.slice(6,8)}` : '';
  }

  function parseHeadPaymentSheet(rows){
    if(!Array.isArray(rows)||!rows.length) return [];
    const header=(rows[0]||[]).map(v=>String(v??'').replace(/[\s　]/g,''));
    const col=name=>header.findIndex(v=>v===name);
    const cHead=col('ヘッド番号'),cDate=col('配達日'),cCompany=col('車両所属コード'),cWorker=col('作業者１');
    const cFee=col('傭車料'),cCalc=col('傭車計算区分'),cToll=col('通行料'),cDeleted=col('削除フラグ'),cConfirmed=col('支払確定済フラグ');
    if(cHead<0||cDate<0||cFee<0) throw new Error('必要列（ヘッド番号・配達日・傭車料）を確認できません');
    const out=[];
    for(let i=1;i<rows.length;i++){
      const r=rows[i]||[];
      if(String(r[cDeleted]??'').trim()==='1') continue;
      const head=String(r[cHead]??'').replace(/\D/g,'');
      const date=normalizeHeadPaymentDate(r[cDate]);
      if(!head||!date) continue;
      const fee=Number(String(r[cFee]??'').replace(/,/g,'').replace(/[^\d.-]/g,''))||0;
      const toll=Number(String(r[cToll]??'').replace(/,/g,'').replace(/[^\d.-]/g,''))||0;
      out.push({
        headNumber:head,date,
        vehicleCompanyCode:String(r[cCompany]??'').trim(),
        workerCode:String(r[cWorker]??'').trim(),
        yoshaFee:fee,toll,
        calcType:String(r[cCalc]??'').trim(),
        paymentConfirmed:String(r[cConfirmed]??'').trim()==='1'
      });
    }
    return out;
  }

  async function importHeadPaymentFiles(files,expectedYm=''){
    const all=[...files];
    const arr=all.filter(f=>/\.(xls|xlsx)$/i.test(f.name));
    const msg=document.getElementById('route-head-payment-import-msg');
    if(!arr.length) {
      if (all.length && msg) msg.innerHTML='<span style="color:#991b1b;font-weight:700">この欄はExcel（xls/xlsx）専用です。選択されたファイルは対応形式ではありません。</span>';
      return;
    }
    try{
      if(msg) msg.innerHTML='<span style="color:#334155;font-weight:700">配達ヘッド傭車料を解析中です…</span>';
      if(window.EXPORT_SERVICE?.ensureXLSX) await EXPORT_SERVICE.ensureXLSX();
      else if(window.ASSETS?.xlsx) await ASSETS.xlsx();
      if(!window.XLSX) throw new Error('XLSXライブラリを読み込めませんでした');
      const byYm=new Map();
      const normalizedByYm=new Map();
      let total=0;
      for(const f of arr){
        const buf=await f.arrayBuffer();
        const wb=XLSX.read(buf,{type:'array',cellDates:false});
        for(const sheetName of wb.SheetNames){
          const rows=XLSX.utils.sheet_to_json(wb.Sheets[sheetName],{header:1,defval:''});
          let parsed=[];
          try{ parsed=parseHeadPaymentSheet(rows); }catch(e){ continue; }
          if(!window.SOURCE_NORMALIZER?.normalizeRoutePaymentRows) throw new Error('SOURCE_NORMALIZERがロードされていません');
          const normalized=SOURCE_NORMALIZER.normalizeRoutePaymentRows(rows,{
            file_name:`${f.name}#${sheetName}`, center_id:window.CENTER?.id||null
          });
          for(const rec of normalized){
            const nym=ymOfDate(rec.delivery_date); if(!nym) continue;
            rec.year_month=nym;
            if(!normalizedByYm.has(nym)) normalizedByYm.set(nym,[]);
            normalizedByYm.get(nym).push(rec);
          }
          for(const rec of parsed){
            const ym=ymOfDate(rec.date); if(!ym) continue;
            if(!byYm.has(ym)) byYm.set(ym,[]);
            byYm.get(ym).push(rec); total++;
          }
        }
      }
      if(!total) throw new Error('配達ヘッド傭車料データを1件も取得できませんでした');
      const detectedYms=[...new Set([...byYm.keys(),...normalizedByYm.keys()])].sort();
      if(expectedYm && (detectedYms.length!==1 || detectedYms[0]!==expectedYm)){
        const actual=detectedYms.length?detectedYms.map(x=>`${x.slice(0,4)}年${Number(x.slice(4))}月`).join('、'):'判定不能';
        throw new Error(`Excel内部の配達日は ${actual} です。画面の対象年月 ${expectedYm.slice(0,4)}年${Number(expectedYm.slice(4))}月 と一致しないため保存を中止しました。`);
      }
      STATE.routeData=Array.isArray(STATE.routeData)?STATE.routeData:[];
      for(const [ym,items] of byYm){
        const old=STATE.routeData.find(x=>x.ym===ym)||{ym,routes:[]};
        const merged=new Map();
        [...(old.headPayments||[]),...items].forEach(x=>merged.set(`${x.date}|${x.headNumber}`,x));
        const next={...old,ym,routes:Array.isArray(old.routes)?old.routes:[],headPayments:[...merged.values()],headPaymentsImportedAt:new Date().toISOString()};
        STATE.routeData=STATE.routeData.filter(x=>x.ym!==ym); STATE.routeData.push(next);
      }
      STATE.routeData.sort((a,b)=>String(a.ym).localeCompare(String(b.ym)));
      Repository.Storage.save();
      if(window.CLOUD?.pushAll) SYNC_COORDINATOR.syncPush({onlyChanged:true}).then(r=>{ if(!r?.ok) throw new Error(r?.error||'クラウド同期に失敗しました'); }).catch(e=>{ console.warn('[D4-16] route payment cloud sync failed',e); window.UI?.toast?.('配達ヘッド傭車料はローカル保存済みですが、クラウド同期に失敗しました','warn'); });

      let normalizedSaved=0, normalizedFailed=0;
      if(!window.Repository?.NormalizedSource?.saveBatch) {
        normalizedFailed=normalizedByYm.size;
      } else {
        for(const [ym,records] of normalizedByYm){
          try{
            const suffix=(globalThis.crypto&&typeof globalThis.crypto.randomUUID==='function')
              ? globalThis.crypto.randomUUID().replace(/-/g,'')
              : `${Date.now()}_${Math.random().toString(36).slice(2,10)}`;
            const nr=await Repository.NormalizedSource.saveBatch({
              document_type:'ROUTE_PAYMENT', period:ym, batch_id:`ROUTE_PAYMENT_${ym}_${suffix}`,
              source_file_id:null, records, meta:{source_file_names:arr.map(x=>x.name),imported_at:new Date().toISOString()}
            });
            if(nr?.ok) normalizedSaved++; else normalizedFailed++;
          }catch(e){ normalizedFailed++; console.warn('[D3-6B] ROUTE_PAYMENT normalized save failed',ym,e); }
        }
      }
      window.LEDGER?.invalidate?.(); window.CANONICAL_ROUTE_LEDGER?.invalidate?.();
      const normalizedNote=normalizedFailed
        ? ` <span style="color:#92400e">/ 正規化SOURCE保存未確認 ${normalizedFailed}ヶ月</span>`
        : ` / 正規化SOURCE保存済 ${normalizedSaved}ヶ月`;
      if(msg) msg.innerHTML=`<span style="color:#065f46;font-weight:700">${arr.length}ファイルから${total}件の配達ヘッド傭車料を取り込みました。${normalizedNote}</span>`;
      render();
      return {ok:normalizedFailed===0,count:total,savedMonths:normalizedSaved,failedMonths:normalizedFailed};
    }catch(e){
      console.error(e); if(msg) msg.innerHTML=`<span style="color:#991b1b;font-weight:700">取込エラー：${esc(e.message)}</span>`;
      if(expectedYm) throw e;
      return {ok:false,error:e?.message||String(e)};
    }
  }

  function setup(){
    const zone=document.getElementById('route-pdf-upload-zone');
    const input=document.getElementById('route-pdf-file-input');
    if(!zone||!input||zone.dataset.bound) return;
    zone.dataset.bound='1';
    input.addEventListener('change',()=>{ importFiles(input.files); input.value=''; });
    ['dragenter','dragover'].forEach(ev=>zone.addEventListener(ev,e=>{e.preventDefault();zone.classList.add('dragover');}));
    ['dragleave','drop'].forEach(ev=>zone.addEventListener(ev,e=>{e.preventDefault();zone.classList.remove('dragover');}));
    zone.addEventListener('drop',e=>importFiles(e.dataTransfer.files));
    const hpZone=document.getElementById('route-head-payment-upload-zone');
    const hpInput=document.getElementById('route-head-payment-file-input');
    if(hpZone&&hpInput&&!hpZone.dataset.bound){
      hpZone.dataset.bound='1';
      hpInput.addEventListener('change',()=>{ importHeadPaymentFiles(hpInput.files); hpInput.value=''; });
      ['dragenter','dragover'].forEach(ev=>hpZone.addEventListener(ev,e=>{e.preventDefault();hpZone.classList.add('dragover');}));
      ['dragleave','drop'].forEach(ev=>hpZone.addEventListener(ev,e=>{e.preventDefault();hpZone.classList.remove('dragover');}));
      hpZone.addEventListener('drop',e=>importHeadPaymentFiles(e.dataTransfer.files));
    }
  }

  let viewMode = 'table';
  let currentRows = [];
  let currentAllRows = [];

  function statusClass(status){
    return status === '完全連動' ? 'ok' : 'warn';
  }

  function isProfitConfirmed(r){
    if(r?.paymentStatus !== undefined && !['KNOWN','ZERO_PAYMENT'].includes(r.paymentStatus)) return false;
    return r?.profitabilityConfirmed === true || r?.linkLevel === '完全連動';
  }

  /* ---------- D4-35: 傭車料状態の一意な表示・判定関数 ----------
     一覧表・カード・詳細モーダル・KPI・Excel出力の全てが、
     この2関数だけを使って傭車料の表示・確定判定を行う
     （場所ごとに別判定を書かない、というご指示に従う）。

     r.paymentStatus はCanonical経路（D4-34 CANONICAL_ROUTE_LEDGER）
     でのみ設定される。Legacy経路（LEGACY_FALLBACK、D4-34以前の
     src/core/ledger.js）はpaymentStatus自体を持たないため、
     既存の表示・確定判定（r.paymentを常に確定額として扱う）を
     そのまま維持する。これはLegacy側の内部ロジック
     （src/core/ledger.jsのnum()による0埋め等）を今回変更しない
     という原則、および既存機能を壊さないという原則に基づく
     意図的な分岐であり、D4-34のCanonical/Legacy非混在原則
     （同一集計内でCanonicalとLegacyを混在させない）自体は
     一切変更していない。 */
  function paymentText(r){
    if (r?.paymentStatus === undefined) {
      // Legacy経路：D4-34以前からの既存表示をそのまま維持する。
      return Number(r?.payment) ? `${fmt(r.payment)}円` : (r?.payment === 0 ? '0円' : '―');
    }
    switch (r.paymentStatus) {
      case 'KNOWN': return `${fmt(r.payment)}円`;
      case 'ZERO_PAYMENT': return '0円（資料確認済）';
      case 'NO_RECORD': return '傭車料資料に該当なし';
      case 'SOURCE_NOT_REGISTERED': return '傭車料SOURCE未登録';
      case 'UNKNOWN_AMOUNT': return '傭車料金額UNKNOWN';
      default: return '―';
    }
  }

  function isPaymentConfirmed(r){
    if (r?.paymentStatus === undefined) return true; // Legacy経路は既存動作を維持
    return r.paymentStatus === 'KNOWN' || r.paymentStatus === 'ZERO_PAYMENT';
  }

  function marginRate(r){
    return isProfitConfirmed(r) && Number(r.sales) ? Number(r.margin) / Number(r.sales) * 100 : null;
  }

  function salesCellValue(r){
    // A known Canonical sales amount remains known even when subcontractor cost is missing.
    // Preserve a genuine 0 or negative adjustment; never coerce an unknown amount to zero.
    if(r?.salesStatus!==undefined){
      return r.salesStatus==='KNOWN' && r.sales!=null && String(r.sales).trim()!=='' && Number.isFinite(Number(r.sales))
        ? Number(r.sales) : '未連動';
    }
    return Number(r?.sales)>0 ? Number(r.sales) : (isProfitConfirmed(r)?(Number(r.sales)||0):'未連動');
  }
  function salesText(r){
    const value=salesCellValue(r);
    return typeof value==='number' ? `${fmt(value)}円` : value;
  }

  function marginText(r){
    return isProfitConfirmed(r) ? `${fmt(r.margin)}円` : '―';
  }

  function setOptions(select, values, selected, allLabel='すべて'){
    if(!select) return;
    select.innerHTML = `<option value="">${esc(allLabel)}</option>` + values.map(v=>`<option value="${esc(v)}">${esc(v)}</option>`).join('');
    select.value = values.includes(selected) ? selected : '';
  }


  function resolveWorkerMaster(workerName, date=''){
    const name=String(workerName||'');
    if(!name) return null;
    const day=String(date||'').replace(/\D/g,'').slice(0,8);
    const validOnDate=r=>{
      if(!r) return false;
      if(!day) return true;
      const from=String(r.validFrom||'').replace(/\D/g,'').slice(0,8);
      const to=String(r.validTo||'').replace(/\D/g,'').slice(0,8);
      return (!from||from<=day)&&(!to||day<=to);
    };
    const direct=window.WORKERS?.find ? WORKERS.find(name,date) : null;
    if(direct&&validOnDate(direct)) return direct;
    const key=norm(name);
    if(!key || !window.WORKERS?.all) return null;
    return WORKERS.all().find(r=>norm(r?.workerName)===key&&validOnDate(r)) || null;
  }

  function enrichRouteRows(rows){
    return (Array.isArray(rows)?rows:[]).map(r=>{
      const master=resolveWorkerMaster(r?.worker,r?.date);
      if(!master) return r;
      return {
        ...r,
        companyName:r.companyName || master.companyName || '',
        operationType:r.operationType || master.operationType || '',
        workerRegistered:r.workerRegistered || !!master
      };
    });
  }

  // Excel and print must use the exact successfully rendered month/filter snapshot.
  // Do not re-read the legacy ledger or export while asynchronous rendering is pending.
  let renderedExportContext=null;
  function readyExportContext(){
    const ctx=exportContext();
    return renderedExportContext && renderedExportContext.key===ctx.key ? renderedExportContext : null;
  }

  function setView(mode){
    viewMode = mode === 'card' ? 'card' : 'table';
    document.getElementById('route-view-table')?.classList.toggle('active', viewMode==='table');
    document.getElementById('route-view-card')?.classList.toggle('active', viewMode==='card');
    const table=document.getElementById('route-table-wrap');
    const cards=document.getElementById('route-card-grid');
    if(table) table.style.display=viewMode==='table'?'block':'none';
    if(cards) cards.style.display=viewMode==='card'?'grid':'none';
  }

  function openDiagnosticRoute(date, headNumber){
    const matches=currentAllRows.filter(r=>String(r.date||'')===String(date||'')&&String(r.headNumber||'')===String(headNumber||''));
    if(matches.length===1){openDetail(matches[0].routeId);return;}
    window.UI?.toast?.(matches.length?'同じ日付・ヘッドの便が複数あります。一覧から対象便を選択してください。':'該当便が現在の一覧にありません。絞り込み条件を解除して確認してください。','error');
  }

  function diagnosticRouteButton(x, suffix){
    const date=encodeURIComponent(String(x.date||'')).replace(/'/g,'%27');
    const head=encodeURIComponent(String(x.headNumber||'')).replace(/'/g,'%27');
    return `<button type="button" class="btn btn-ghost" style="display:block;text-align:left;white-space:normal;margin:3px 0;padding:5px 8px;height:auto" onclick="ROUTE_ANALYSIS_UI.openDiagnosticRoute(decodeURIComponent('${date}'),decodeURIComponent('${head}'))">${esc(x.date)} / ヘッド ${esc(x.headNumber)} / ${esc(x.status)}${suffix||''}　<span style="text-decoration:underline">便詳細を見る</span></button>`;
  }

  function openDetail(routeId){
    const r=currentRows.find(x=>x.routeId===routeId);
    const root=document.getElementById('route-detail-modal');
    if(!r||!root) return;
    const rate=marginRate(r);
    const slips=(r.slipRows||[]);
    root.innerHTML=`<div class="route-detail-overlay" onclick="if(event.target===this)ROUTE_ANALYSIS_UI.closeDetail()">
      <section class="route-detail-panel" role="dialog" aria-modal="true" aria-label="便詳細">
        <div class="route-detail-head">
          <div><div class="saas-eyebrow">ROUTE DETAIL</div><h2>${esc(r.date)} / ${esc(r.headNumber)}</h2><div style="font-size:11px;color:var(--text2)">${esc(r.companyName||'未設定')}　${esc(r.worker||'未取得')}　${esc(r.operationType||'')}</div></div>
          <button class="route-detail-close" onclick="ROUTE_ANALYSIS_UI.closeDetail()">×</button>
        </div>
        <div class="route-detail-body">
          <div class="route-detail-kpis">
            <div class="route-detail-kpi"><span>配送件数</span><strong>${fmt(r.count)}件</strong></div>
            <div class="route-detail-kpi"><span>売上</span><strong>${salesText(r)}</strong></div>
            <div class="route-detail-kpi"><span>傭車支払</span><strong>${paymentText(r)}</strong></div>
            <div class="route-detail-kpi"><span>一次利益 / 利益率</span><strong class="${isProfitConfirmed(r)?(r.margin>=0?'profit-positive':'profit-negative'):''}">${isProfitConfirmed(r)?`${fmt(r.margin)}円 / ${rate===null?'―':rate.toFixed(1)+'%'}`:'― / ―'}</strong></div>
          </div>
          <div class="saas-content-card" style="box-shadow:none;padding:16px;margin-bottom:12px">
            <strong>連動・登録状況</strong>
            <div style="font-size:12px;line-height:1.9;margin-top:8px">
              作業者：${esc(r.worker||'未取得')}<br>
              作業者マスタ：${r.workerRegistered?'登録済み':'未登録・照合不可'}<br>
              原票明細：${slips.length?fmt(slips.length)+'件':'紐付く明細なし'}<br>
              売上・利益：${isProfitConfirmed(r)?'連動確定':'未確定・要照合'}<br>
              傭車料：${paymentText(r)}<br>
              判定理由：${esc(r.status||r.linkLevel||'未照合')}
            </div>
            ${!r.workerRegistered?'<p style="font-size:12px;margin-top:8px">作業者名がある場合はマスタ管理で同名・所属会社・適用日を確認してください。名前が未取得の場合は元資料を確認してください。</p>':''}
          </div>
            ${!r.workerRegistered&&r.worker?'<button class="btn btn-primary" type="button" onclick="ROUTE_ANALYSIS_UI.registerRouteWorker('+esc(JSON.stringify(r.routeId))+')">作業者マスタで登録・確認</button>':''}
          <div class="saas-content-card" style="box-shadow:none">
            <div class="saas-content-head"><div><strong>原票明細</strong><span>${fmt(slips.length)}件</span></div><span class="route-status ${statusClass(r.linkLevel)}">${esc(r.linkLevel||'未照合')}</span></div>
            <div class="scroll-x"><table class="tbl saas-table"><thead><tr><th>原票番号</th><th>荷主</th><th>商品・カテゴリ</th><th>エリア</th><th class="r">売上</th><th>照合</th></tr></thead><tbody>
              ${slips.length?slips.map(x=>`<tr><td><strong>${esc(x.slip)}</strong></td><td>${esc(x.shipperName||x.shipperCode||'未取得')}</td><td>${esc(x.product||x.category||'未取得')}</td><td>${esc(x.city||x.area||'未取得')}</td><td class="r">${fmt(x.sales)}円</td><td><span class="route-status ${x.workerMatched?'ok':'warn'}">${x.workerMatched?'一致':'未一致'}</span></td></tr>`).join(''):`<tr><td colspan="6" style="padding:28px;text-align:center;color:var(--text3)">原票明細を取得できませんでした。</td></tr>`}
            </tbody></table></div>
          </div>
        </div>
      </section>
    </div>`;
  }

  let pendingWorkerReturn=null;
  function hasPendingWorkerReturn(){return !!pendingWorkerReturn;}
  function returnFromWorkerMaster(){
    if(!pendingWorkerReturn)return;
    const ym=pendingWorkerReturn.ym;
    pendingWorkerReturn=null;
    if(ym){STATE.selYM=ym;const sel=document.getElementById('route-ym-select');if(sel)sel.value=ym;}
    window.LEDGER?.invalidate?.();
    window.NAV?.go?.('route-analysis');
  }
  function registerRouteWorker(routeId){
    const r=currentRows.find(x=>x.routeId===routeId);
    if(!r || !String(r.worker||'').trim()){window.UI?.toast?.('作業者名が未取得です。元資料を確認してください。','error');return;}
    pendingWorkerReturn={ym:document.getElementById('route-ym-select')?.value||''};
    closeDetail();
    window.DATA_MANAGEMENT_NAV?.go?.('worker-master');
    window.WORKER_MASTER_UI?.showTab?.('worker');
    const table=document.querySelector('#worker-master-table tbody');
    if(!table){window.UI?.toast?.('マスタ管理画面を開いてください。','error');return;}
    const existingName=window.WORKERS?.all?.().some(w=>norm(w?.workerName)===norm(r.worker));
    if(existingName){window.UI?.toast?.('同名または表記ゆれの登録があります。新規追加せず、既存の作業者コード・所属会社・適用期間を確認してください。');return;}
    window.WORKER_MASTER_UI.addRow({workerName:r.worker,analysisTarget:true});
    const last=table.querySelector('tr[data-worker-row]:last-child');
    last?.scrollIntoView?.({block:'center'});
    last?.querySelector('.wm-code')?.focus();
    window.UI?.toast?.('作業者名を仮入力しました。コード・所属会社・有効期間を確認して保存後、配送分析へ戻ってください。');
  }

  function closeDetail(){
    const root=document.getElementById('route-detail-modal');
    if(root) root.innerHTML='';
  }

  function exportContext(){
    const ym=document.getElementById('route-ym-select')?.value || '';
    const company=document.getElementById('route-company-select')?.value || '';
    const type=document.getElementById('route-type-select')?.value || '';
    const q=String(document.getElementById('route-search')?.value || '').trim();
    const period=ym && ym.length===6 ? `${ym.slice(0,4)}年${Number(ym.slice(4,6))}月` : ym;
    const filters=[company && `所属会社:${company}`, type && `運行区分:${type}`, q && `検索:${q}`].filter(Boolean).join(' / ');
    return {ym,period,filters,key:JSON.stringify([ym,company,type,q])};
  }

  function buildExportData(){
    const ctx=readyExportContext();
    if(!ctx)return null;
    const exportRows=currentRows;
    const rows=exportRows.map(r=>[
      r.date || '',
      r.headNumber || '',
      r.worker || '未取得',
      r.companyName || '未設定',
      r.operationType || '',
      Number(r.count)||0,
      salesCellValue(r),
      // D4-35: 未確定の傭車料（NO_RECORD/SOURCE_NOT_REGISTERED/UNKNOWN_AMOUNT）を
      // 0円として出力しない。ZERO_PAYMENTだけは資料に基づく確定値のため数値0を出す。
      // Legacy経路（paymentStatus未定義）は既存動作（Number(r.payment)||0）を維持する。
      (r.paymentStatus===undefined) ? (Number(r.payment)||0)
        : (isPaymentConfirmed(r) ? (Number(r.payment)||0) : paymentText(r)),
      // 傭車料状態列：金額列だけでは「確定した0円」か「未確定」かを区別できないため、
      // 状態が文字で判別できる専用列を追加する（一覧・カード・詳細と同じpaymentText()を使用）。
      r.paymentStatus===undefined ? '' : paymentText(r),
      isProfitConfirmed(r) ? (Number(r.margin)||0) : '未確定',
      isProfitConfirmed(r) ? marginRate(r) : '',
      r.status || ''
    ]);
    const totalCount=exportRows.reduce((s,r)=>s+(Number(r.count)||0),0);
    const confirmedRows=exportRows.filter(isProfitConfirmed);
    const totalSales=confirmedRows.reduce((s,r)=>s+(Number(r.sales)||0),0);
    // D4-35: 傭車支払の合計は「金額が確定している便」だけを合算する
    // （未確定便を0円扱いして全便分の支払が確定しているように見せない）。
    const paymentConfirmedRows=exportRows.filter(isPaymentConfirmed);
    const totalPay=paymentConfirmedRows.reduce((s,r)=>s+(Number(r.payment)||0),0);
    const unconfirmedPaymentCount=exportRows.length-paymentConfirmedRows.length;
    const totalMargin=confirmedRows.reduce((s,r)=>s+(Number(r.margin)||0),0);
    return {
      title:'便別採算',
      center:(typeof CENTER !== 'undefined' && CENTER?.name) || '',
      period:ctx.period,
      filters:ctx.filters,
      filename:(window.EXPORT_SERVICE?.buildFilename)
        ? EXPORT_SERVICE.buildFilename([(typeof CENTER !== 'undefined' && CENTER?.name) || '', '便別採算', ctx.ym], 'xlsx')
        : undefined,
      sheets:[{
        name:'便別採算',
        summary:[{
          label:'集計',
          // D4-35: 傭車支払は金額確定便だけの合計であることが分かるよう、
          // 見出し自体に明記する（未確定便が混在していても全便確定に見せない）。
          columns:['対象便数','配送件数','連動確定売上（部分集計）','傭車支払（金額確定便のみ）','傭車料未確定便数','連動確定一次利益（部分集計）','利益率'],
          rows:[[exportRows.length,totalCount,confirmedRows.length?totalSales:'未連動',totalPay,unconfirmedPaymentCount,confirmedRows.length?totalMargin:'未確定',confirmedRows.length&&totalSales ? totalMargin/totalSales*100 : '']]
        }],
        columns:['配達日','便・ヘッドNo','作業者','所属会社','運行区分','件数','売上','傭車支払','傭車料状態','一次利益','利益率(%)','状態'],
        rows
      }]
    };
  }

  async function exportExcel(){
    if(!window.EXPORT_SERVICE){ window.UI?.toast?.('出力機能を読み込めませんでした','error'); return; }
    const data=buildExportData();
    if(!data){ window.UI?.toast?.('表示の更新完了後にExcelを出力してください。','error'); return; }
    try{ await EXPORT_SERVICE.toExcel(data); }
    catch(e){
      console.error('[route_analysis export]',e);
      window.UI?.toast?.('Excel出力に失敗しました','error');
    }
  }

  function printView(){
    if(!window.EXPORT_SERVICE){ if(window.UI?.toast) window.UI.toast('出力機能を読み込めませんでした','error'); return; }
    const ctx=readyExportContext();
    if(!ctx){ window.UI?.toast?.('表示の更新完了後に印刷してください。','error'); return; }
    EXPORT_SERVICE.toPrint({
      title:'便別採算',
      center:(typeof CENTER !== 'undefined' && CENTER?.name) || '',
      period:[ctx.period,ctx.filters].filter(Boolean).join(' / ')
    });
  }

  function buildAllocationAuditCsv(audits){
    const safe=v=>{
      let value=String(v??'');
      if(/^[\s\u0000-\u001f]*[=+@-]/.test(value))value="'"+value;
      return '"'+value.replace(/"/g,'""')+'"';
    };
    const rows=[['配達日','センターヘッド','原票番号','原票ID','荷主コード','判定','ID一致ヘッド','番号のみ一致ヘッド','荷主未確認ヘッド','荷主相違ヘッド']];
    audits.forEach(a=>(a.slipAudit||[]).forEach(x=>rows.push([
      a.date,a.headNumber,x.slipNo,x.slipId,x.shipperCode,
      x.allocationStatus==='ASSIGNED_TO_OTHER_HEAD'?'原票ID一致':(x.numberOnlyHeadNumbers||[]).length?'番号のみ一致（要確認）':(x.differentShipperHeadNumbers||[]).length?'荷主相違（重複候補外）':(x.unknownShipperHeadNumbers||[]).length?'荷主未確認・番号一致（要確認）':'割当先未確認',
      (x.otherHeadNumbers||[]).join(' / '),(x.numberOnlyHeadNumbers||[]).join(' / '),
      (x.unknownShipperHeadNumbers||[]).join(' / '),(x.differentShipperHeadNumbers||[]).join(' / ')
    ])));
    return '\uFEFF'+rows.map(row=>row.map(safe).join(',')).join('\r\n');
  }

  function exportAllocationAuditCsv(){
    if(!latestAllocationAudit.length)return;
    const blob=new Blob([buildAllocationAuditCsv(latestAllocationAudit)],{type:'text/csv;charset=utf-8;'});
    const url=URL.createObjectURL(blob);
    const link=document.createElement('a');
    link.href=url;link.download='allocation_audit_'+latestAllocationMonth+'.csv';
    document.body.appendChild(link);link.click();link.remove();
    URL.revokeObjectURL(url);
  }

  function buildSalesReconciliationCsv(details){
    const safe=v=>{
      let value=String(v??'');
      if(typeof v!=='number' && /^[\s\u0000-\u001f]*[=+@-]/.test(value))value="'"+value;
      return '"'+value.replace(/"/g,'""')+'"';
    };
    const rows=[['原票番号','原票ID','荷主コード','帳票存在状況','照合判定','作業者別売上','荷主別売上','差額（荷主別－作業者別）']];
    details.forEach(x=>rows.push([x.slipNo,x.slipId,x.shipperCode,x.presence,x.status,x.workerAmount,x.shipperAmount,x.difference]));
    return '\uFEFF'+rows.map(row=>row.map(safe).join(',')).join('\r\n');
  }
  function exportSalesReconciliationCsv(){
    if(!latestSalesReconciliation.length)return;
    const blob=new Blob([buildSalesReconciliationCsv(latestSalesReconciliation)],{type:'text/csv;charset=utf-8;'});
    const url=URL.createObjectURL(blob);
    const link=document.createElement('a');
    link.href=url;link.download='sales_reconciliation_'+latestAllocationMonth+'.csv';
    document.body.appendChild(link);link.click();link.remove();
    URL.revokeObjectURL(url);
  }
  let latestSalesReconciliation=[];
  let latestAllocationAudit=[];
  let latestAllocationMonth='';
  let renderToken=0;
  async function render(){
    const token=++renderToken;
    renderedExportContext=null;
    latestSalesReconciliation=[];
    latestAllocationAudit=[];
    latestAllocationMonth='';
    setup();
    const sel=document.getElementById('route-ym-select');
    const legacyMonths=window.LEDGER?.availableMonths ? LEDGER.availableMonths() : [...new Set([...(STATE.routeData||[]).map(x=>x.ym), ...(STATE.workerCsvData||[]).map(x=>x.ym), ...(STATE.datasets||[]).map(x=>x.ym)])].filter(Boolean).sort();
    const yms=window.CANONICAL_ROUTE_LEDGER?.availableMonths
      ? await CANONICAL_ROUTE_LEDGER.availableMonths()
      : legacyMonths;
    if(token!==renderToken)return;
    if(sel){
      const cur=sel.value;
      sel.innerHTML=yms.map(ym=>`<option value="${ym}">${ym.slice(0,4)}年${Number(ym.slice(4,6))}月</option>`).join('');
      sel.value=yms.includes(cur)?cur:(STATE.selYM&&yms.includes(STATE.selYM)?STATE.selYM:(yms.at(-1)||''));
    }
    const ym=sel?.value||'';
    let ledger;
    if(window.CANONICAL_ROUTE_LEDGER?.buildMonth){
      const diagnostic=document.getElementById('route-diagnostic');
      if(diagnostic) diagnostic.innerHTML='<div class="msg msg-info">確認済みデータを読み込んでいます…</div>';
      ledger=await CANONICAL_ROUTE_LEDGER.buildMonth(ym);
      if(token!==renderToken || (sel?.value||'')!==ym)return;
    }else{
      ledger=window.LEDGER?.buildMonth ? LEDGER.buildMonth(ym) : {routes:joinedRows(ym),diagnostics:null,source:'LEGACY_FALLBACK'};
    }
    const allRows=enrichRouteRows(ledger.routes || []);
    const diag=ledger.diagnostics;
    latestAllocationAudit=ledger.source==='CANONICAL'?(diag?.allocationAudit||[]):[];
    latestAllocationMonth=ym;
    latestSalesReconciliation=ledger.source==='CANONICAL'&&diag?.salesReconciliation?.available?(diag.salesReconciliation.details||[]):[];

    const companySel=document.getElementById('route-company-select');
    const typeSel=document.getElementById('route-type-select');
    const prevCompany=companySel?.value||'';
    const prevType=typeSel?.value||'';
    const companies=[...new Set(allRows.map(r=>r.companyName).filter(Boolean))].sort((a,b)=>a.localeCompare(b,'ja'));
    const types=[...new Set(allRows.map(r=>r.operationType).filter(Boolean))].sort((a,b)=>a.localeCompare(b,'ja'));
    setOptions(companySel,companies,prevCompany);
    setOptions(typeSel,types,prevType);
    const company=companySel?.value||'';
    const type=typeSel?.value||'';
    const q=String(document.getElementById('route-search')?.value||'').trim().toLowerCase();
    const rows=allRows.filter(r=>(!company||r.companyName===company)&&(!type||r.operationType===type)&&(!q||`${r.worker} ${r.headNumber} ${r.companyName}`.toLowerCase().includes(q)));
    currentAllRows=allRows;
    currentRows=rows;

    const totalCount=rows.reduce((s,r)=>s+r.count,0);
    const confirmedRows=rows.filter(isProfitConfirmed);
    const unconfirmedSalesCount=rows.length-confirmedRows.length;
    const totalSales=confirmedRows.reduce((s,r)=>s+(Number(r.sales)||0),0);
    // D4-35: 未確定の傭車料（NO_RECORD/SOURCE_NOT_REGISTERED/UNKNOWN_AMOUNT）を
    // 0円扱いで合算しない。金額が確定している便（KNOWN/ZERO_PAYMENT、または
    // Legacy経路）だけを対象にする。
    const paymentConfirmedRows=rows.filter(isPaymentConfirmed);
    const totalPay=paymentConfirmedRows.reduce((s,r)=>s+(Number(r.payment)||0),0);
    const unconfirmedPaymentCount=rows.length-paymentConfirmedRows.length;
    const confirmedMargin=confirmedRows.reduce((s,r)=>s+(Number(r.margin)||0),0);
    const confirmedCount=confirmedRows.reduce((s,r)=>s+(Number(r.count)||0),0);
    const kpi=document.getElementById('route-kpi');
    if(kpi) kpi.innerHTML=`
      <div class="kpi-card"><div class="kpi-label">対象便数</div><div class="kpi-value">${fmt(rows.length)}<small style="font-size:11px;margin-left:4px">便</small></div><div style="font-size:10px;color:var(--text3);margin-top:7px">配送 ${fmt(totalCount)}件</div></div>
      <div class="kpi-card"><div class="kpi-label">連動確定売上（部分集計）</div><div class="kpi-value">${confirmedRows.length?`${fmt(totalSales)}<small style="font-size:11px;margin-left:4px">円</small>`:'未連動'}</div><div style="font-size:10px;color:var(--text3);margin-top:7px">完全連動 ${fmt(confirmedRows.length)}便${unconfirmedSalesCount?` / 未確定 ${fmt(unconfirmedSalesCount)}便は含まない`:''}${confirmedRows.length&&confirmedCount?` / 1件平均 ${fmt(totalSales/confirmedCount)}円`:''}</div></div>
      <div class="kpi-card"><div class="kpi-label">金額確認済み傭車支払（部分集計）</div><div class="kpi-value">${fmt(totalPay)}<small style="font-size:11px;margin-left:4px">円</small></div><div style="font-size:10px;color:var(--text3);margin-top:7px">金額確定 ${fmt(paymentConfirmedRows.length)}便の支払合計${unconfirmedPaymentCount?`（未確定 ${fmt(unconfirmedPaymentCount)}便を除く）`:''}</div></div>
      <div class="kpi-card"><div class="kpi-label">連動確定便の一次利益（部分集計）</div><div class="kpi-value ${confirmedRows.length?(confirmedMargin>=0?'profit-positive':'profit-negative'):''}">${confirmedRows.length?`${fmt(confirmedMargin)}<small style="font-size:11px;margin-left:4px">円</small>`:'未確定'}</div><div style="font-size:10px;color:var(--text3);margin-top:7px">${confirmedRows.length?`完全連動 ${fmt(confirmedRows.length)}便のみの集計${totalSales?`（利益率 ${(confirmedMargin/totalSales*100).toFixed(1)}%）`:''}`:'売上・傭車料が連動した便が確定後に表示'}</div></div>`;

    const diagnostic=document.getElementById('route-diagnostic');
    if(diagnostic && diag){
      const missing=[];
      if(!diag.sourceStatus.routePdf) missing.push('配達持出リストPDF');
      if(!diag.sourceStatus.workerCsv) missing.push('作業者別CSV');
      if(!diag.sourceStatus.productCsv) missing.push('荷主別CSV');
      if(!diag.sourceStatus.headPayment) missing.push('配達ヘッド傭車料（ROUTE_PAYMENT）');
      const notices=[];
      const reconciliation=diag.salesReconciliation;
      if(reconciliation){
        if(!reconciliation.available){
          const missingSales=[];
          if(!diag.sourceStatus.workerCsv)missingSales.push('作業者別CSV');
          if(!diag.sourceStatus.productCsv)missingSales.push('荷主別CSV');
          notices.push('<div class="msg msg-info">売上帳票照合：'+(missingSales.length?'未登録 '+esc(missingSales.join('・')):'照合結果未生成（帳票登録済み）')+'。照合件数は未確定です。</div>');
        }else{
          notices.push('<details class="msg msg-info" open><summary>月別売上帳票照合（原票単位・収支集計未変更）</summary>'+
            '金額一致 '+fmt(reconciliation.exact)+'件 / 金額不一致 '+fmt(reconciliation.variance)+'件 / 作業者別のみ '+fmt(reconciliation.workerOnly)+'件 / 荷主別のみ '+fmt(reconciliation.shipperOnly)+'件 / 両帳票なし '+fmt(reconciliation.neither)+'件 / 判定不能 '+fmt(reconciliation.unknown)+'件</details>');
        }
      }
      if(reconciliation?.available && reconciliation.details?.length){
        notices.push('<div class="msg msg-info"><button type="button" onclick="ROUTE_ANALYSIS_UI.exportSalesReconciliationCsv()">売上照合差異CSVを出力</button></div>');
        const amount=v=>v==null?'未取得':fmt(v)+'円';
        const labels={BOTH:'両帳票あり',WORKER_ONLY:'作業者別のみ',SHIPPER_ONLY:'荷主別のみ',NEITHER:'両帳票なし',UNKNOWN:'判定不能'};
        notices.push('<details class="msg msg-info"><summary>売上照合の差異明細を表示（'+fmt(reconciliation.details.length)+'件）</summary>'+
          reconciliation.details.map(x=>esc(x.slipNo||'原票番号不明')+' / 荷主 '+esc(x.shipperCode||'未取得')+' / '+esc(labels[x.presence]||'判定不能')+(x.status==='UNKNOWN_AMOUNT'?' / 金額未確定（空欄・無効値）':'')+' / 作業者別 '+amount(x.workerAmount)+' / 荷主別 '+amount(x.shipperAmount)+' / 差額（荷主別－作業者別） '+amount(x.difference)).join('<hr>')+'</details>');
      }
      const allocationAudits=diag.allocationAudit||[];
      const allocationAssigned=allocationAudits.reduce((sum,a)=>sum+(a.assignedCount||0),0);
      const allocationUnassigned=allocationAudits.reduce((sum,a)=>sum+(a.unassignedCount||0),0);
      const allocationUnknownShipper=allocationAudits.reduce((sum,a)=>sum+(a.unknownShipperCount||0),0);
      const allocationNumberOnly=allocationAudits.reduce((sum,a)=>sum+(a.numberOnlyCount||0),0);
      const allocationDifferentShipper=allocationAudits.reduce((sum,a)=>sum+(a.differentShipperCount||0),0);
      const allocationUnknownShipperMatches=allocationAudits.reduce((sum,a)=>sum+(a.unknownShipperMatchCount||0),0);
      const allocationByDate=new Map();
      allocationAudits.forEach(a=>{
        const d=String(a.date||'日付不明');
        if(!allocationByDate.has(d))allocationByDate.set(d,{heads:0,assigned:0,numberOnly:0,unmatched:0});
        const x=allocationByDate.get(d);
        x.heads++;x.assigned+=a.assignedCount||0;x.numberOnly+=a.numberOnlyCount||0;x.unmatched+=a.unassignedCount||0;
      });
      if(allocationAudits.length) notices.push('<div class="msg msg-info">センター台帳の割当監査：'+fmt(allocationAudits.length)+'ヘッド / 現場割当候補 '+fmt(allocationAssigned)+'件 / ID不一致・番号一致 '+fmt(allocationNumberOnly)+'件 / 荷主未確認の番号一致 '+fmt(allocationUnknownShipperMatches)+'件 / 荷主相違 '+fmt(allocationDifferentShipper)+'件 / ID一致なし '+fmt(allocationUnassigned)+'件 / 荷主未取得 '+fmt(allocationUnknownShipper)+'件（集計未変更）</div>');
      if(allocationAudits.length) notices.push('<div class="msg msg-info"><button type="button" onclick="ROUTE_ANALYSIS_UI.exportAllocationAuditCsv()">割当監査CSVを出力</button>（原票番号・ID・荷主・候補ヘッド）</div>');
      if(allocationAudits.length) notices.push('<details class="msg msg-info"><summary>割当監査の日別集計を表示</summary>'+[...allocationByDate].sort((a,b)=>a[0].localeCompare(b[0])).map(([d,x])=>esc(d)+'：'+fmt(x.heads)+'ヘッド / ID一致 '+fmt(x.assigned)+'件 / 番号のみ一致 '+fmt(x.numberOnly)+'件 / ID一致なし '+fmt(x.unmatched)+'件').join('<hr>')+'</details>');
      if(allocationAudits.length) notices.push('<details class="msg msg-info"><summary>割当監査の原票明細を表示</summary>'+allocationAudits.map(a=>esc(a.date)+' / '+esc(a.headNumber)+'：'+(a.slipAudit||[]).map(x=>esc(x.slipNo)+'［ID '+esc(x.slipId||'不明')+' / '+esc(x.shipperCode||'荷主未取得')+'］'+(x.allocationStatus==='ASSIGNED_TO_OTHER_HEAD'?'→ 割当候補ヘッド '+(x.otherHeadNumbers||[]).map(esc).join(','):((x.numberOnlyHeadNumbers||[]).length?'→ 番号一致・ID相違（要確認） '+(x.numberOnlyHeadNumbers||[]).map(esc).join(','):((x.differentShipperHeadNumbers||[]).length?'→ 荷主相違（重複候補外） '+(x.differentShipperHeadNumbers||[]).map(esc).join(','):((x.unknownShipperHeadNumbers||[]).length?'→ 荷主未確認・番号一致（要確認） '+(x.unknownShipperHeadNumbers||[]).map(esc).join(','):'→ 割当先未確認'))))).join('、')).join('<hr>')+'</details>');
      if(ledger.source==='CANONICAL') notices.push('<div class="msg msg-info">データ経路：Canonical（確認済みCURRENT SOURCEから再構築）</div>');
      else if(ledger.source==='LEGACY_FALLBACK') notices.push(`<div class="msg msg-warn">データ経路：旧データ互換表示。Canonicalへ移行できない理由：${esc(ledger.fallbackReason||'正規化SOURCE未登録')}</div>`);
      if(missing.length) notices.push(`<div class="msg msg-warn">不足データ：${missing.map(esc).join('、')}。データ管理から取り込んでください。</div>`);
      else notices.push(`<div class="msg msg-info">完全連動 <strong>${fmt(diag.fullyLinkedRoutes||0)}便</strong>　配達ヘッド ${fmt(diag.headLinkedRoutes||0)}便　未一致原票 ${fmt(diag.unmatchedRouteSlipCount)}件　傭車費未一致便 ${fmt(diag.routesWithoutPayment)}便</div>`);
      if((diag.unmatchedSalesDetails||[]).length) {
        const items=diag.unmatchedSalesDetails;
        notices.push(`<details class="msg msg-warn" style="cursor:pointer"><summary>売上未一致の便 ${fmt(items.length)}件（クリックで詳細）</summary><div style="margin-top:8px;font-weight:400">${items.map(x=>diagnosticRouteButton(x,` / 原票 ${(x.slipNos||[]).map(esc).join('、')||'取得なし'}`)).join('')}</div></details>`);
      }
      if((diag.unmatchedPaymentDetails||[]).length) {
        const items=diag.unmatchedPaymentDetails;
        notices.push(`<details class="msg msg-warn" style="cursor:pointer"><summary>傭車料未一致の便 ${fmt(items.length)}件（クリックで詳細）</summary><div style="margin-top:8px;font-weight:400">${items.map(x=>diagnosticRouteButton(x,'')).join('')}</div></details>`);
      }
      if((diag.unregisteredWorkers||[]).length) {
        const n = diag.unregisteredWorkers.length;
        notices.push(`<details class="msg msg-warn" style="cursor:pointer"><summary>要確認データ：マスタ未登録の作業者 ${fmt(n)}件（クリックで詳細）</summary><div style="margin-top:8px;font-weight:400">${diag.unregisteredWorkers.map(esc).join('、')}<br><span style="font-weight:700">マスタ管理から所属会社を登録してください。</span></div></details>`);
      }
      diagnostic.innerHTML=notices.join('');
    }

    const count=document.getElementById('route-result-count');
    if(count) count.textContent=`${fmt(rows.length)}件`;
    const body=document.getElementById('route-tbody');
    if(body) body.innerHTML=rows.length?rows.map(r=>{const rate=marginRate(r);return `<tr onclick="ROUTE_ANALYSIS_UI.openDetail(decodeURIComponent('${encodeURIComponent(String(r.routeId||'')).replace(/'/g,'%27')}'))">
      <td>${esc(r.date)}</td><td><strong>${esc(r.headNumber)}</strong></td><td>${esc(r.worker||'未取得')}</td><td>${r.workerRegistered?`${esc(r.companyName||'未設定')}<div style="font-size:10px;color:var(--text3);margin-top:2px">${esc(r.operationType||'')}</div>`:'<span class="route-status warn">未登録</span>'}</td>
      <td class="r">${fmt(r.count)}件</td><td class="r">${salesText(r)}</td><td class="r">${paymentText(r)}</td><td class="r"><strong class="${isProfitConfirmed(r)?(r.margin>=0?'profit-positive':'profit-negative'):''}">${marginText(r)}</strong></td><td class="r">${isProfitConfirmed(r)&&rate!==null?rate.toFixed(1)+'%':'—'}</td><td><span class="route-status ${statusClass(r.linkLevel)}">${esc(r.linkLevel||'未照合')}</span><div style="font-size:10px;color:var(--text3);margin-top:3px">${esc(r.status||'')}</div></td>
    </tr>`}).join(''):`<tr><td colspan="10" style="padding:38px;text-align:center;color:var(--text3)">条件に一致する便がありません。</td></tr>`;

    const cards=document.getElementById('route-card-grid');
    if(cards) cards.innerHTML=rows.length?rows.map(r=>{const rate=marginRate(r);return `<article class="route-profit-card" onclick="ROUTE_ANALYSIS_UI.openDetail(decodeURIComponent('${encodeURIComponent(String(r.routeId||'')).replace(/'/g,'%27')}'))"><div class="route-card-top"><div><div class="route-card-date">${esc(r.date)}</div><div class="route-card-title">${esc(r.headNumber)}</div><div class="route-card-worker">${esc(r.companyName||'未設定')} / ${esc(r.worker||'未取得')}</div></div><div><div class="route-card-profit-label">一次利益</div><div class="route-card-profit ${isProfitConfirmed(r)?(r.margin>=0?'profit-positive':'profit-negative'):''}">${marginText(r)}</div><div style="text-align:right;margin-top:5px"><span class="route-status ${statusClass(r.linkLevel)}">${esc(r.linkLevel||'未照合')}</span></div></div></div><div class="route-card-metrics"><div>売上<strong>${salesText(r)}</strong></div><div>傭車支払<strong>${paymentText(r)}</strong></div><div>利益率<strong>${isProfitConfirmed(r)&&rate!==null?rate.toFixed(1)+'%':'—'}</strong></div></div></article>`}).join(''):`<div style="grid-column:1/-1;padding:38px;text-align:center;color:var(--text3)">条件に一致する便がありません。</div>`;
    setView(viewMode);
    renderedExportContext=exportContext();
  }

  window.ROUTE_ANALYSIS_UI={render,setup,importFiles,importHeadPaymentFiles,parseDeliveryPdf:parsePdf,joinedRows,setView,openDetail,openDiagnosticRoute,closeDetail,registerRouteWorker,hasPendingWorkerReturn,returnFromWorkerMaster,exportExcel,exportAllocationAuditCsv,exportSalesReconciliationCsv,printView,_internal:{buildAllocationAuditCsv,buildSalesReconciliationCsv,parsePageRoutes,mergeDeliveryCurrentRecords,countLegacyOnlyRoutes}};
})();
