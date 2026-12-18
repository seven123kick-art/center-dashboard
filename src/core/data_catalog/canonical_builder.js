/* ============================================================
   D2-1/D2-2: 読取専用 Canonical Builder
   src/core/data_catalog/canonical_builder.js

   目的：
   既存STATE（routeData / workerCsvData / productAddressData）を
   一切変更せずに読み取り、D1改訂後のData Contract
   （DELIVERY_ROUTE / BUSINESS_SLIP / DELIVERY_ATTEMPT /
   ROUTE_WORKER / ROUTE_PAYMENT）に沿った Canonical Snapshot を
   メモリ上に生成する。

   D2-1のlegacy入口 buildSnapshot() はSTATE.routeDataを起点にするため、
   HEADなし原票を生成できない。一方D2-2では、元CSV明細を行単位で
   正規化したWORKER_SALES/SHIPPER_AREA SOURCEを受け取る
   buildSnapshotFromNormalizedSources()/buildSnapshotFromRows()を追加し、
   HEADなし売上を含むBUSINESS_SLIP/SALES_DETAILを生成できる。

   【今回の改訂内容（実業務仕様確認に基づく）】
   - BUSINESS_SLIPの一意性を slip_no 単独に変更した（従来はroute
     単位で暗黙に1件ずつ生成していたが、原票NOはSKKS会社共通の
     番号であり、同一原票が複数センター・複数便に現れても同じ
     原票として扱う）。
   - BUSINESS_SLIPへの単一route_id直接参照を廃止し、新規
     DELIVERY_ATTEMPT（配送試行）を介してDELIVERY_ROUTEと関連付ける
     構造へ変更した。同一原票の複数回の持出（例：不在→再持出）を、
     それぞれ別のDELIVERY_ATTEMPTとして表現する。
   - DELIVERY_ROUTE/ROUTE_PAYMENTのフィールド名を head_number から
     head_no へ改称した（会社共通の強い業務キーであることを明示）。
   - ROUTE_WORKERのworker_position/worker_roleは、現行STATEからは
     作業者1/2を区別できないことを実コードで確認したため、推測で
     設定せず常にnullとする（下記コメント参照）。

   重要な原則（前回から継続）：
   - 本モジュールはpure関数のみで構成する。入力STATE・その配下の
     オブジェクト／配列を直接書き換える処理は一切持たない。
   - STATE / IndexedDB / localStorage / Supabase / Cloud への
     書き込みは一切行わない。
   - 既存データから確実に取得できない値は推測で埋めず、
     DATA_QUALITY（D1で定義済み、ここでは再定義しない）の
     UNMATCHED等で明示する。0による補完は行わない。
   - 既存parser（CSV.parseSKDL / parseWorkerCsvRows /
     parseProductAddressRows / parsePdf / parseHeadPaymentSheet）
     は一切呼び出さない・変更しない。既にSTATEへ格納済みの結果を
     読むだけである。
   - D2-7ではMASTER_RESOLVER / SUBJECT_RESOLVERを任意のresolutionContext
     が与えられた場合にのみ利用する。Context未指定時は従来どおり
     未解決(null)のまま生成するため、既存画面・STATEへの副作用はない。
   - SOURCEの「作業者」欄は人物専用ではない。PERSON / ORGANIZATION /
     OPERATION_UNIT / PROCESS / UNKNOWNの解決結果をSALES_DETAILへ反映し、
     人物以外を架空のWORKER_MASTERへ登録しない。
   - 生成するIDは、D2時点ではメモリ上Snapshot専用の
     deterministic keyであり、永続IDではない。
     BUSINESS_SLIPの一時IDは「年月+slip_no」ではなく「slip_no」
     単独に基づく（原票NOは会社共通の強いキーのため）。
     DELIVERY_ATTEMPTの一時IDは「slip_no+head_no」に基づき、
     同じ原票の再持出（異なるhead_no）を同一Attemptへ潰さない。

   ------------------------------------------------------------
   【実STATE調査結果（今回のセッションで再確認、変更なし）】
   STATE.routeData[].routes[].worker は単一の文字列。
   src/field/route_analysis.js の parsePageText は、単一の
   「作業者」ラベルのみを抽出する既存実装であり、作業者1/2を
   区別する情報を一切保持しない。
   STATE.routeData[].headPayments[].workerCode も、
   parseHeadPaymentSheet が「作業者１」列のみを読む実装であり、
   「作業者２」列に対応する読込は存在しない。
   したがって、現行STATEからはROUTE_WORKERのworker_position
   （1/2）・worker_role（PRIMARY/SECONDARY）を確実に判定できない。
   本Builderはこれをnullのまま生成し、SOURCE情報不足として
   明示する（推測でPRIMARY確定にしない）。
============================================================ */
'use strict';
(function(){
  if (window.__CANONICAL_BUILDER_MODULE_LOADED_20260816__) return;
  window.__CANONICAL_BUILDER_MODULE_LOADED_20260816__ = true;

  function safeArray(v) { return Array.isArray(v) ? v : []; }
  function safeString(v) { return (v === null || v === undefined) ? '' : String(v); }

  function qualityConst(name, fallback) {
    return (window.DATA_QUALITY && window.DATA_QUALITY.STATUS && window.DATA_QUALITY.STATUS[name]) || fallback;
  }

  /* deterministic key: 永続IDではない、メモリ上Snapshot専用の
     一時キー。呼出元にもその旨を明示する。 */
  function tempKey(...parts) {
    return parts.map(p => safeString(p).trim() || 'UNKNOWN').join('_');
  }

  /* ------------------------------------------------------------
     DELIVERY_ROUTE + ROUTE_WORKER + BUSINESS_SLIP + DELIVERY_ATTEMPT
     STATE.routeData を読むだけで、直接の書き換えは行わない。
  ------------------------------------------------------------ */
  function buildRoutesFromState(stateRouteData) {
    const monthEntries = safeArray(stateRouteData);

    const deliveryRoutesById = new Map();     // route_id -> DELIVERY_ROUTE
    const routeWorkers = [];
    const businessSlipsByNo = new Map();      // slip_no -> BUSINESS_SLIP（原票NO単独で一意化。配送有無とは独立）
    const deliveryAttemptsByKey = new Map(); // "slip_no|head_no" -> DELIVERY_ATTEMPT（業務キーでの重複防止）

    // center_idはSTATE.routeData自体に存在しないため、読み取り専用で
    // window.CENTERを参照する（存在すればsource値として保持するのみ。
    // 無ければ null のままにし、勝手なID生成は行わない）。
    const centerIdFromGlobal = (window.CENTER && window.CENTER.id) ? window.CENTER.id : null;
    const centerNameFromGlobal = (window.CENTER && window.CENTER.name) ? window.CENTER.name : null;

    for (const monthEntry of monthEntries) {
      const ym = monthEntry && monthEntry.ym;
      const routes = safeArray(monthEntry && monthEntry.routes);

      for (const r of routes) {
        if (!r) continue;
        const headNo = safeString(r.headNumber).trim();
        const date = safeString(r.date).trim();
        // 月次SOURCEでは同じヘッド番号が別日に再利用され得る。
        // 便の一意性は配達日+ヘッド番号で保持し、別日の便を混在させない。
        const routeId = tempKey('ROUTE', date, headNo);

        if (!deliveryRoutesById.has(routeId)) {
          deliveryRoutesById.set(routeId, {
            route_id: routeId,
            route_id_is_temporary: true, // 永続IDではないことを明示するフラグ
            head_no: headNo || null, // 会社共通の強い業務キー（旧head_numberから改称）
            center_id: centerIdFromGlobal, // 未確定ならnullのまま（推測で確定しない）
            source_center_label: centerNameFromGlobal, // SOURCE側の生の表記を保持
            delivery_date: date || null, // 最初に観測された値。将来の整合確認材料
            source_document_type: 'DELIVERY_LIST',
            source_file_id: null, // STATEにSOURCE_FILE相当の識別子が保持されていないため捏造しない
            source_record_id: null,
            quality_status: (headNo && date) ? qualityConst('OK', 'OK') : qualityConst('PARTIAL', 'PARTIAL'),
          });
        }

        // ---- ROUTE_WORKER（1 : N。現状のsource構造は単一workerだが、
        //      Canonical構造としては配列生成の形をそのまま維持する） ----
        const workerLabel = safeString(r.worker).trim();
        if (workerLabel) {
          routeWorkers.push({
            route_worker_id: tempKey('RW', routeId, workerLabel),
            route_worker_id_is_temporary: true,
            route_id: routeId,
            worker_id: null, // MASTER_RESOLUTION未実施のため未解決のまま
            // 【重要】現行STATEからは作業者1/2を区別できないため
            // worker_position/worker_roleは推測せずnullとする
            // （SOURCE情報不足。DELIVERY_LIST/ROUTE_PAYMENTとも
            // 単一作業者しか保持していないことを実コードで確認済み）。
            worker_position: null,
            worker_role: null,
            company_id_at_delivery: null,
            center_id_at_delivery: centerIdFromGlobal,
            source_worker_code: null, // route.workerはコードではなく氏名文字列のため区別する
            source_worker_name: workerLabel,
            match_method: null,
            match_confidence: null,
            quality_status: qualityConst('UNMATCHED', 'UNMATCHED'), // マスタ照合は今回未実施
            source_document_type: 'DELIVERY_LIST',
            source_file_id: null,
            source_record_id: null,
          });
        }
        // workerLabelが空の場合はROUTE_WORKERを生成しない
        // （0件＝未確定を、架空のレコードで埋めない）。

        // ---- BUSINESS_SLIP（slip_no単独で一意化） + DELIVERY_ATTEMPT ----
        for (const slipNoRaw of safeArray(r.slips)) {
          const slipNo = safeString(slipNoRaw).trim();
          if (!slipNo) continue;

          // BUSINESS_SLIP：原票NOはSKKS会社共通の番号であり、
          // 同一原票が複数センター・複数便に現れても別原票にしない。
          // 一時IDは年月やcenter・routeに依存させず、slip_no単独から
          // 生成する。
          if (!businessSlipsByNo.has(slipNo)) {
            businessSlipsByNo.set(slipNo, {
              slip_id: tempKey('SLIP', slipNo),
              slip_id_is_temporary: true,
              slip_no: slipNo,
              shipper_reference_no: null, // STATE.routeData.routesには保持されていない
              shipper_source_code: null,  // 同上（商品・住所CSV側の情報であり本Builderの対象データには含まれない）
              transaction_type: null,
              completion_status: null,
              completed_at: null,
              business_pattern: null, // HEADがあるだけでSTANDARD_DELIVERY等を推測しない
              source_document_type: 'DELIVERY_LIST',
              source_file_id: null,
              source_record_id: null,
              quality_status: qualityConst('OK', 'OK'),
            });
          }
          const slipId = businessSlipsByNo.get(slipNo).slip_id;

          // DELIVERY_ATTEMPT：この原票がこのheadへ持ち出されたこと
          // 自体はroute.slipsから確実に読み取れるため生成する。
          // ただし完了/不在等の状態はSOURCEに存在しないため常に
          // UNKNOWNとする（「最後に出現した日＝完了」という推測は
          // 行わない）。再持出を正しく残すため業務キーはslip_no+date+head_no。
          const attemptKey = `${slipNo}|${date}|${headNo}`;
          if (!deliveryAttemptsByKey.has(attemptKey)) {
            deliveryAttemptsByKey.set(attemptKey, {
              attempt_id: tempKey('ATTEMPT', slipNo, date, headNo),
              attempt_id_is_temporary: true,
              slip_id: slipId,
              route_id: routeId,
              attempt_date: date || null,
              center_id: centerIdFromGlobal,
              attempt_status: 'UNKNOWN', // SOURCEから確実に判定できないため常にUNKNOWN
              source_document_type: 'DELIVERY_LIST',
              source_file_id: null,
              source_record_id: null,
              quality_status: qualityConst('OK', 'OK'),
            });
          }
        }
      }
    }

    return {
      deliveryRoutes: [...deliveryRoutesById.values()],
      routeWorkers,
      businessSlips: [...businessSlipsByNo.values()],
      deliveryAttempts: [...deliveryAttemptsByKey.values()],
    };
  }

  /* ------------------------------------------------------------
     ROUTE_PAYMENT の生成
     STATE.routeData[].headPayments と routes を突き合わせる。
     NO_RECORD（資料に該当ヘッドが無い）と ZERO_PAYMENT（資料に
     存在し金額0）を区別する。「NO_RECORD＝自社便」という推測は
     一切行わない。ロジック自体は前回から変更していない
     （フィールド名をhead_noへ改称したのみ）。
  ------------------------------------------------------------ */
  function buildRoutePaymentsFromState(stateRouteData) {
    const monthEntries = safeArray(stateRouteData);
    const routePayments = [];

    for (const monthEntry of monthEntries) {
      const ym = monthEntry && monthEntry.ym;
      const routes = safeArray(monthEntry && monthEntry.routes);
      const headPayments = safeArray(monthEntry && monthEntry.headPayments);

      // 傭車料資料側を headNumber|date をキーにインデックス化する
      // （既存データをそのまま読むだけで、値の補正はしない）。
      const paymentIndex = new Map();
      for (const hp of headPayments) {
        if (!hp) continue;
        const key = `${safeString(hp.headNumber).trim()}|${safeString(hp.date).trim()}`;
        paymentIndex.set(key, hp);
      }

      for (const r of routes) {
        if (!r) continue;
        const headNo = safeString(r.headNumber).trim();
        const date = safeString(r.date).trim();
        // route_idはDELIVERY_ROUTE側と同じ規則（head_no単独）で
        // 生成し、参照整合性を保つ。
        const routeId = tempKey('ROUTE', headNo);
        const key = `${headNo}|${date}`;
        const hp = paymentIndex.get(key);

        if (!hp) {
          // 資料そのものに該当ヘッドが存在しない → NO_RECORD。
          // 0円支払として扱わない。「自社便」とも推測しない。
          routePayments.push({
            route_payment_id: tempKey('RP', ym, headNo, date),
            route_payment_id_is_temporary: true,
            route_id: routeId,
            delivery_date: date || null,
            head_no: headNo || null,
            amount: null,
            absence_status: 'NO_RECORD',
            quality_status: qualityConst('MISSING_SOURCE', 'MISSING_SOURCE'),
            source_document_type: 'ROUTE_PAYMENT',
            source_file_id: null,
            source_record_id: null,
          });
          continue;
        }

        /* 資料に存在する場合。既存parser側で既に Number(...)||0 の
           0埋めが行われた後の値をそのまま読む（本Builderはこれ以上
           補正しない）。値が0であれば、資料に明記された0円支払
           （ZERO_PAYMENT）として扱う。
           【既知のSOURCE品質課題】parseHeadPaymentSheetは、Excel
           セルが空欄の場合と正当に0円と記入された場合を区別せず、
           いずれも||0で0埋めしてしまう既存仕様がある。この既存
           parserを今回変更していないため、本Builderもこの2つの
           ケースを区別できない（下記CHANGELOGにも明記する）。 */
        const amount = Number(hp.yoshaFee);
        routePayments.push({
          route_payment_id: tempKey('RP', ym, headNo, date),
          route_payment_id_is_temporary: true,
          route_id: routeId,
          delivery_date: date || null,
          head_no: headNo || null,
          amount: Number.isFinite(amount) ? amount : null,
          absence_status: (Number.isFinite(amount) && amount === 0) ? 'ZERO_PAYMENT' : null,
          source_vehicle_company_code: safeString(hp.vehicleCompanyCode).trim() || null,
          source_worker_code: safeString(hp.workerCode).trim() || null,
          quality_status: qualityConst('OK', 'OK'),
          source_document_type: 'ROUTE_PAYMENT',
          source_file_id: null,
          source_record_id: null,
        });
      }
    }

    return routePayments;
  }

  /* ------------------------------------------------------------
     D2-2: WORKER_SALES / SHIPPER_AREA 明細SOURCEからの読取Canonical

     既存STATE.workerCsvData / productAddressDataは画面向け集計結果で、
     元CSVの行単位の単価・数量・金額・請求/直収等を完全には保持しない。
     そのためD2-2では、SOURCE_NORMALIZERが元CSV行から生成した
     明細レコードを入力とし、集約済みlegacy STATEを売上正本には使わない。

     売上金額の原則：
       WORKER_SALESが存在する原票 → WORKER_SALES明細をCanonical売上の主SOURCE
       WORKER_SALESがない原票    → SHIPPER_AREA明細を単独SOURCEとして保持可能
     両帳票の金額は単純加算しない。SHIPPER_AREAは原則LINK/照合SOURCEとし、
     70%差等を自動補正しない。
  ------------------------------------------------------------ */
  function normalizedLabel(v) {
    return safeString(v).normalize('NFKC').replace(/[\s　]/g, '').toLowerCase();
  }
  function scalarKey(v) {
    if (v === null || v === undefined || v === '') return 'NULL';
    return safeString(v);
  }
  function salesExactKey(r) {
    return [
      safeString(r && r.slip_no).trim(),
      normalizedLabel(r && r.source_work_name),
      scalarKey(r && r.unit_price),
      scalarKey(r && r.quantity),
      scalarKey(r && r.amount),
    ].join('|');
  }
  function salesSupportKey(r) {
    return [
      safeString(r && r.slip_no).trim(),
      normalizedLabel(r && r.source_work_name),
      scalarKey(r && r.unit_price),
      scalarKey(r && r.quantity),
    ].join('|');
  }
  function pushMapArray(map, key, value) {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(value);
  }
  function firstUnconsumed(list, consumed) {
    for (const x of safeArray(list)) if (!consumed.has(x.sales_detail_id)) return x;
    return null;
  }
  function mergeBusinessSlipField(slip, key, value) {
    if (value === null || value === undefined || value === '') return;
    if (slip[key] === null || slip[key] === undefined || slip[key] === '') {
      slip[key] = value;
      return;
    }
    if (safeString(slip[key]) !== safeString(value)) {
      slip.quality_status = qualityConst('CONFLICT', 'CONFLICT');
    }
  }
  function ensureBusinessSlip(map, slipNo) {
    const no = safeString(slipNo).trim();
    if (!no) return null;
    if (!map.has(no)) {
      map.set(no, {
        slip_id: tempKey('SLIP', no),
        slip_id_is_temporary: true,
        slip_no: no,
        shipper_account_id: null,
        shipper_reference_no: null,
        shipper_source_code: null,
        transaction_type: null,
        completion_status: null,
        completed_at: null,
        business_pattern: null,
        source_file_id: null,
        source_record_id: null,
        quality_status: qualityConst('OK', 'OK'),
      });
    }
    return map.get(no);
  }

  function prepareResolutionContext(input) {
    const ctx = input || null;
    if (!ctx || !window.SUBJECT_RESOLVER) return null;
    const subjectIndexes = ctx.subjectIndexes || window.SUBJECT_RESOLVER.buildIndexes(ctx.subjectData || ctx.masterData || {});
    const masterIndexes = ctx.masterIndexes || (window.MASTER_RESOLVER ? window.MASTER_RESOLVER.buildIndexes(ctx.masterData || ctx.subjectData || {}) : null);
    return { subjectIndexes, masterIndexes };
  }

  function applySubjectResolution(detail, sourceRecord, resolutionContext) {
    if (!detail || !sourceRecord || !resolutionContext || !window.SUBJECT_RESOLVER) return detail;
    const resolved = window.SUBJECT_RESOLVER.resolve({
      source_subject_label: sourceRecord.source_worker_name || null,
      source_subject_company_name: sourceRecord.source_worker_company_name || null,
      effective_date: sourceRecord.delivery_date || null,
      center_id: sourceRecord.center_id || null,
    }, resolutionContext.subjectIndexes, resolutionContext.masterIndexes);

    detail.attribution_subject_type = resolved.subject_type || null;
    detail.attribution_subject_id = resolved.resolved_id || null;
    detail.subject_match_method = resolved.match_method || null;
    detail.subject_match_confidence = resolved.match_confidence == null ? null : resolved.match_confidence;
    detail.subject_resolution_status = resolved.status || null;

    if (resolved.subject_type === 'PERSON') {
      detail.worker_id = resolved.resolved_id || null;
      const assignment = resolved.worker_resolution && resolved.worker_resolution.assignment;
      if (assignment) {
        detail.worker_company_id = assignment.company_id || null;
        if (assignment.center_id) detail.attribution_center_id = assignment.center_id;
      }
    } else if (resolved.subject_type === 'ORGANIZATION') {
      detail.worker_company_id = resolved.resolved_id || null;
    } else if (resolved.subject_type === 'OPERATION_UNIT') {
      detail.attribution_center_id = resolved.resolved_id || null;
    } else if (resolved.subject_type === 'PROCESS') {
      detail.process_code = resolved.resolved_id || null;
    }
    return detail;
  }

  function buildDetailedEntitiesFromNormalizedSources(workerSalesRecords, shipperAreaRecords, existingBusinessSlips, resolutionContextInput) {
    const resolutionContext = prepareResolutionContext(resolutionContextInput);
    const workers = safeArray(workerSalesRecords);
    const shippers = safeArray(shipperAreaRecords);
    const businessSlipsByNo = new Map();
    for (const existing of safeArray(existingBusinessSlips)) {
      if (!existing || !existing.slip_no) continue;
      businessSlipsByNo.set(safeString(existing.slip_no).trim(), { ...existing });
    }

    const salesDetails = [];
    const productDetailsByKey = new Map();
    const sourceLinks = [];
    const workerSalesByExact = new Map();
    const workerSalesBySupport = new Map();
    const workerSalesBySlip = new Map();
    const workerAmountBySlip = new Map();
    const shipperAmountBySlip = new Map();
    // Presence is evidence of a SOURCE row, not of a parseable amount.
    // Once any row for an original slip has an unknown amount, its document
    // total is unknown; never compare a partial sum with a complete total.
    function accumulateAuditAmount(map, slipNo, value) {
      if (map.has(slipNo) && map.get(slipNo) === null) return;
      const known = (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Number.isFinite(Number(value));
      if (!known) { map.set(slipNo, null); return; }
      const sum = (map.get(slipNo) || 0) + Number(value);
      map.set(slipNo, Number.isFinite(sum) ? sum : null);
    }
    const consumedWorkerSales = new Set();
    const matchedStatusBySalesId = new Map();

    // 1) WORKER_SALESをCanonical売上の主SOURCEとして明細単位で生成する。
    //    HEADなし直接完了・固定/集計請求等でも正常にBUSINESS_SLIP+SALES_DETAILを作れる。
    workers.forEach((r, idx) => {
      if (!r) return;
      const slipNo = safeString(r.slip_no).trim();
      if (!slipNo) return;
      const slip = ensureBusinessSlip(businessSlipsByNo, slipNo);
      mergeBusinessSlipField(slip, 'shipper_reference_no', r.shipper_reference_no);
      mergeBusinessSlipField(slip, 'transaction_type', r.transaction_type);
      if (r.delivery_date) {
        mergeBusinessSlipField(slip, 'completed_at', r.delivery_date);
        mergeBusinessSlipField(slip, 'completion_status', 'COMPLETED');
      }

      const salesDetailId = tempKey('SALE', 'WORKER', r.source_record_id || idx, slipNo);
      const detail = {
        sales_detail_id: salesDetailId,
        sales_detail_id_is_temporary: true,
        slip_id: slip.slip_id,
        center_id: r.center_id || null,
        attribution_subject_type: null,
        attribution_subject_id: null,
        worker_id: null,
        worker_company_id: null,
        attribution_center_id: null,
        process_code: null,
        year_month: r.year_month || null,
        revenue_class: null, // 作業名称文字列からの自動分類はまだ行わない
        billing_type: r.billing_type || null,
        transaction_type: r.transaction_type || null,
        source_detail_name: r.source_work_name || null,
        unit_price: (r.unit_price === undefined ? null : r.unit_price),
        quantity: (r.quantity === undefined ? null : r.quantity),
        amount: (r.amount === undefined ? null : r.amount),
        source_subject_label: r.source_worker_name || null,
        source_subject_company_name: r.source_worker_company_name || null,
        source_document_type: 'WORKER_SALES',
        source_file_id: r.source_file_id || null,
        source_record_id: r.source_record_id || null,
        subject_match_method: null,
        subject_match_confidence: null,
        subject_resolution_status: null,
      };
      applySubjectResolution(detail, r, resolutionContext);
      salesDetails.push(detail);
      pushMapArray(workerSalesByExact, salesExactKey(r), detail);
      pushMapArray(workerSalesBySupport, salesSupportKey(r), detail);
      pushMapArray(workerSalesBySlip, slipNo, detail);
      accumulateAuditAmount(workerAmountBySlip, slipNo, r.amount);
    });

    // 2) SHIPPER_AREAは荷主コード・商品・作業明細SOURCEとして利用する。
    //    WORKER_SALESと一致する売上を再加算せず、SOURCE_LINKで根拠を束ねる。
    shippers.forEach((r, idx) => {
      if (!r) return;
      const slipNo = safeString(r.slip_no).trim();
      if (!slipNo) return;
      const slip = ensureBusinessSlip(businessSlipsByNo, slipNo);
      accumulateAuditAmount(shipperAmountBySlip, slipNo, r.amount);
      mergeBusinessSlipField(slip, 'shipper_reference_no', r.shipper_reference_no);
      mergeBusinessSlipField(slip, 'shipper_source_code', r.source_shipper_code);
      if (r.delivery_date) {
        mergeBusinessSlipField(slip, 'completed_at', r.delivery_date);
        mergeBusinessSlipField(slip, 'completion_status', 'COMPLETED');
      }

      // 商品名/商品コードは作業内容とは別のSOURCE事実として保持する。
      // 同一原票で同じ商品が料金明細ごとに反復されてもPRODUCT_DETAILを重複生成しない。
      if (r.source_product_name || r.source_product_code) {
        const productKey = [slipNo, normalizedLabel(r.source_product_code), normalizedLabel(r.source_product_name)].join('|');
        if (!productDetailsByKey.has(productKey)) {
          productDetailsByKey.set(productKey, {
            product_detail_id: tempKey('PRODUCT', slipNo, r.source_product_code || '', r.source_product_name || ''),
            product_detail_id_is_temporary: true,
            slip_id: slip.slip_id,
            source_product_code: r.source_product_code || null,
            source_product_name: r.source_product_name || null,
            source_work_name: null,
            detail_nature: null,
            product_category: null,
            size_category: null,
            amount: null, // 商品名自体の価格とは限らないため作業明細金額を転記しない
            source_file_id: r.source_file_id || null,
            source_record_id: r.source_record_id || null,
          });
        }
      }

      const exact = firstUnconsumed(workerSalesByExact.get(salesExactKey(r)), consumedWorkerSales);
      let matched = exact;
      let matchStatus = exact ? 'EXACT' : null;
      let method = exact ? 'SLIP+WORK+UNIT_PRICE+QUANTITY+AMOUNT' : null;
      if (!matched) {
        const supportCandidates = safeArray(workerSalesBySupport.get(salesSupportKey(r))).filter(x => !consumedWorkerSales.has(x.sales_detail_id));
        // 金額だけ違う候補が1件に絞れる場合のみSOURCE_VARIANCEとして結ぶ。
        // 70%差等の理由推測・金額補正は一切しない。
        if (supportCandidates.length === 1) {
          matched = supportCandidates[0];
          matchStatus = 'SOURCE_VARIANCE';
          method = 'SLIP+WORK+UNIT_PRICE+QUANTITY';
        }
      }

      if (matched) {
        consumedWorkerSales.add(matched.sales_detail_id);
        matchedStatusBySalesId.set(matched.sales_detail_id, matchStatus);
        sourceLinks.push({
          source_link_id: tempKey('SLINK', matched.sales_detail_id, r.source_record_id || idx),
          target_entity: 'SALES_DETAIL',
          target_id: matched.sales_detail_id,
          source_record_id: r.source_record_id || tempKey('SHIPPER_AREA', idx),
          link_status: matchStatus,
          link_method: method,
        });
        return;
      }

      const workerSlipDetails = safeArray(workerSalesBySlip.get(slipNo));
      if (workerSlipDetails.length === 0) {
        // WORKER_SALESに原票自体が無い場合のみ、SHIPPER_AREAの0円を含む
        // 売上事実を単独SOURCEとしてCanonicalへ保持する。
        const salesDetailId = tempKey('SALE', 'SHIPPER', r.source_record_id || idx, slipNo);
        salesDetails.push({
          sales_detail_id: salesDetailId,
          sales_detail_id_is_temporary: true,
          slip_id: slip.slip_id,
          center_id: r.center_id || null,
          worker_id: null,
          worker_company_id: null,
          year_month: r.year_month || null,
          revenue_class: null,
          billing_type: null,
          transaction_type: null,
          source_detail_name: r.source_work_name || null,
          unit_price: (r.unit_price === undefined ? null : r.unit_price),
          quantity: (r.quantity === undefined ? null : r.quantity),
          amount: (r.amount === undefined ? null : r.amount),
          source_subject_label: null,
          source_subject_company_name: null,
          source_document_type: 'SHIPPER_AREA',
          source_file_id: r.source_file_id || null,
          source_record_id: r.source_record_id || null,
        });
        sourceLinks.push({
          source_link_id: tempKey('SLINK', salesDetailId, r.source_record_id || idx),
          target_entity: 'SALES_DETAIL',
          target_id: salesDetailId,
          source_record_id: r.source_record_id || tempKey('SHIPPER_AREA', idx),
          link_status: 'SINGLE_SOURCE',
          link_method: 'SHIPPER_AREA_ONLY_FOR_SLIP',
        });
      } else {
        // 同じ原票のWORKER_SALESは存在するが行単位で安全に対応付けられない。
        // 二重売上を避けるため新しいSALES_DETAILは作らず、原票へのSOURCE_LINKだけ残す。
        sourceLinks.push({
          source_link_id: tempKey('SLINK', slip.slip_id, r.source_record_id || idx),
          target_entity: 'BUSINESS_SLIP',
          target_id: slip.slip_id,
          source_record_id: r.source_record_id || tempKey('SHIPPER_AREA', idx),
          link_status: 'SINGLE_SOURCE',
          link_method: 'SLIP_MATCH_ONLY_SALES_LINE_UNRESOLVED',
        });
      }
    });

    // 3) WORKER_SALES側の根拠LINK。SHIPPER_AREAと一致/差異LINKしたものは
    //    同じstatus、相手がないものはSINGLE_SOURCEとする。
    salesDetails.filter(x => x.source_document_type === 'WORKER_SALES').forEach(detail => {
      sourceLinks.push({
        source_link_id: tempKey('SLINK', detail.sales_detail_id, detail.source_record_id || 'WORKER'),
        target_entity: 'SALES_DETAIL',
        target_id: detail.sales_detail_id,
        source_record_id: detail.source_record_id || tempKey('WORKER_SALES', detail.sales_detail_id),
        link_status: matchedStatusBySalesId.get(detail.sales_detail_id) || 'SINGLE_SOURCE',
        link_method: matchedStatusBySalesId.has(detail.sales_detail_id) ? 'WORKER_SALES_PRIMARY_WITH_SHIPPER_AREA_SUPPORT' : 'WORKER_SALES_ONLY',
      });
    });

    const reconciliations = [];
    for (const [slipNo, slip] of businessSlipsByNo.entries()) {
      const hasWorker = workerAmountBySlip.has(slipNo);
      const hasShipper = shipperAmountBySlip.has(slipNo);
      const left = hasWorker ? workerAmountBySlip.get(slipNo) : null;
      const right = hasShipper ? shipperAmountBySlip.get(slipNo) : null;
      let status = 'SINGLE_SOURCE';
      let difference = null;
      let ratio = null;
      if ((hasWorker && left === null) || (hasShipper && right === null)) {
        status = 'UNKNOWN_AMOUNT';
      } else if (hasWorker && hasShipper) {
        difference = right - left;
        status = difference === 0 ? 'EXACT' : 'SOURCE_VARIANCE';
        if (left !== 0) ratio = right / left;
      }
      reconciliations.push({
        reconciliation_id: tempKey('RECON', 'SALES_AMOUNT', slipNo),
        reconciliation_id_is_temporary: true,
        target_entity: 'BUSINESS_SLIP',
        target_id: slip.slip_id,
        metric: 'SALES_AMOUNT',
        left_document_type: hasWorker ? 'WORKER_SALES' : null,
        right_document_type: hasShipper ? 'SHIPPER_AREA' : null,
        left_value: left,
        right_value: right,
        difference,
        ratio,
        status,
        source_presence: hasWorker && hasShipper ? 'BOTH' : hasWorker ? 'WORKER_ONLY' : hasShipper ? 'SHIPPER_ONLY' : 'NEITHER',
      });
    }

    return {
      businessSlips: [...businessSlipsByNo.values()],
      salesDetails,
      productDetails: [...productDetailsByKey.values()],
      sourceLinks,
      reconciliations,
    };
  }

  function buildCanonicalSnapshotFromNormalizedSources(input) {
    const opt = input || {};
    const routeDataInput = opt.routeData || (opt.state && opt.state.routeData) || [];
    const routePart = buildRoutesFromState(routeDataInput);
    const routePayments = buildRoutePaymentsFromState(routeDataInput);
    const detailed = buildDetailedEntitiesFromNormalizedSources(
      opt.workerSalesRecords,
      opt.shipperAreaRecords,
      routePart.businessSlips,
      opt.resolutionContext || null
    );

    return {
      generated_at: new Date().toISOString(),
      is_persistent: false,
      source_granularity: 'ROW_LEVEL_NORMALIZED_SOURCE',
      entities: {
        DELIVERY_ROUTE: routePart.deliveryRoutes,
        BUSINESS_SLIP: detailed.businessSlips,
        DELIVERY_ATTEMPT: routePart.deliveryAttempts,
        ROUTE_WORKER: routePart.routeWorkers,
        ROUTE_PAYMENT: routePayments,
        SALES_DETAIL: detailed.salesDetails,
        PRODUCT_DETAIL: detailed.productDetails,
        SOURCE_LINK: detailed.sourceLinks,
        RECONCILIATION_RESULT: detailed.reconciliations,
      },
      counts: {
        DELIVERY_ROUTE: routePart.deliveryRoutes.length,
        BUSINESS_SLIP: detailed.businessSlips.length,
        DELIVERY_ATTEMPT: routePart.deliveryAttempts.length,
        ROUTE_WORKER: routePart.routeWorkers.length,
        ROUTE_PAYMENT: routePayments.length,
        SALES_DETAIL: detailed.salesDetails.length,
        PRODUCT_DETAIL: detailed.productDetails.length,
        SOURCE_LINK: detailed.sourceLinks.length,
        RECONCILIATION_RESULT: detailed.reconciliations.length,
      },
    };
  }

  function buildCanonicalSnapshotFromRows(input) {
    const opt = input || {};
    if (!window.SOURCE_NORMALIZER) throw new Error('SOURCE_NORMALIZERがロードされていません');
    const workerSalesRecords = opt.workerSales && Array.isArray(opt.workerSales.rows)
      ? window.SOURCE_NORMALIZER.normalizeWorkerSalesRows(opt.workerSales.rows, opt.workerSales.meta || {})
      : [];
    const shipperAreaRecords = opt.shipperArea && Array.isArray(opt.shipperArea.rows)
      ? window.SOURCE_NORMALIZER.normalizeShipperAreaRows(opt.shipperArea.rows, opt.shipperArea.meta || {})
      : [];
    return buildCanonicalSnapshotFromNormalizedSources({
      state: opt.state || null,
      routeData: opt.routeData || null,
      workerSalesRecords,
      shipperAreaRecords,
      resolutionContext: opt.resolutionContext || null,
    });
  }

  /* ------------------------------------------------------------
     Canonical Snapshot 全体の組み立て（pure関数）
     入力STATEオブジェクト自体・その配下は一切変更しない。
  ------------------------------------------------------------ */
  function buildCanonicalSnapshot(sourceState) {
    const state = sourceState || (typeof window !== 'undefined' ? window.STATE : null);
    const routeDataInput = state ? state.routeData : [];

    const { deliveryRoutes, routeWorkers, businessSlips, deliveryAttempts } = buildRoutesFromState(routeDataInput);
    const routePayments = buildRoutePaymentsFromState(routeDataInput);

    return {
      generated_at: new Date().toISOString(),
      is_persistent: false, // メモリ上のみ。STATE/IndexedDB/Supabaseへは保存していない
      entities: {
        DELIVERY_ROUTE: deliveryRoutes,
        BUSINESS_SLIP: businessSlips,
        DELIVERY_ATTEMPT: deliveryAttempts,
        ROUTE_WORKER: routeWorkers,
        ROUTE_PAYMENT: routePayments,
      },
      counts: {
        DELIVERY_ROUTE: deliveryRoutes.length,
        BUSINESS_SLIP: businessSlips.length,
        DELIVERY_ATTEMPT: deliveryAttempts.length,
        ROUTE_WORKER: routeWorkers.length,
        ROUTE_PAYMENT: routePayments.length,
      },
    };
  }

  const CANONICAL_BUILDER = {
    /* 開発者向け・テスト向けの呼出しのみを想定する。
       既存画面（便別採算・データ確認・データ取込等）からは
       今回一切呼び出されていない。 */
    buildSnapshot: buildCanonicalSnapshot,
    buildSnapshotFromNormalizedSources: buildCanonicalSnapshotFromNormalizedSources,
    buildSnapshotFromRows: buildCanonicalSnapshotFromRows,
    _internal: {
      buildRoutesFromState,
      buildRoutePaymentsFromState,
      buildDetailedEntitiesFromNormalizedSources,
      tempKey,
      salesExactKey,
      salesSupportKey,
      prepareResolutionContext,
      applySubjectResolution,
    },
  };

  window.CANONICAL_BUILDER = CANONICAL_BUILDER;
})();
