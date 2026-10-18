// The controller owns loop display and reads; only an explicit click grants authorization.
const createHedgeLoopController = (() => {
  const states = new Set(['PENDING_CONFIRMATION', 'RUNNING', 'COMPLETED', 'STOPPED']);
  const inputFields = ['spotExchangeId', 'contractExchangeId', 'symbol', 'mode', 'totalBaseQuantity', 'batchBaseQuantity'];
  const progressFields = ['completedBaseQuantity', 'remainingBaseQuantity', 'excessBaseQuantity', 'completedBatches', 'nextRequestedBaseQuantity'];

  return function createController(callbacks) {
    const {
      requestJson, validatedPreview, validatedLoadedInput, validatedLoadedStatusResponse,
      exactObject, positiveDecimalString, nonNegativeDecimalString, matchingString,
      validatedLoopId, canonicalTimestamp, validatedErrorDetail, validationFailure,
      compareDecimals, sumDecimalParts, decimalPartsEqual,
      renderPreflight, renderStatus, setText, setMessage,
      detailLines, operatorFailureMessage, invalidate, readInput, formValid
    } = callbacks;
    const element = id => document.querySelector(`#${id}`);
    const taskType = element('task-type');
    const resumeType = element('resume-type');
    const riskAck = element('risk-ack');
    const confirmButton = element('confirm-button');
    taskType.value = taskType.value || 'SINGLE';
    resumeType.value = resumeType.value || 'SINGLE';
    let revision = 0;
    let id = null;
    let input = null;
    let state = null;
    let pending = false;
    let stale = false;
    let confirmationAttempted = false;
    let timer = null;
    let readController = null;
    let leftPage = false;
    let latestChildId = null;

    const isLoop = () => taskType.value === 'LOOP';
    const isLoadingLoop = () => resumeType.value === 'LOOP';
    const current = (token, expectedId = id) => token === revision && expectedId === id && !leftPage;

    function configureFields() {
      const loop = isLoop();
      element('single-parameters').hidden = loop;
      element('base-quantity').required = !loop;
      element('loop-parameters').hidden = !loop;
      for (const field of ['total-quantity', 'batch-quantity']) element(field).required = loop;
      element('loop-authorization').hidden = !loop;
      confirmButton.textContent = loop ? '确认授权循环开仓' : '确认开仓';
    }

    function updateConfirmButton() {
      confirmButton.disabled = pending || leftPage || stale || id === null
        || state !== 'PENDING_CONFIRMATION' || confirmationAttempted || !riskAck.checked;
    }

    function setPending(value) {
      pending = value;
      element('preflight-button').disabled = value;
      element('load-strategy-button').disabled = value;
      element('refresh-button').disabled = value || id === null || leftPage;
      updateConfirmButton();
    }

    function clearTimer() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    }

    function reset() {
      latestChildId = null;
      element('loop-monitor-child').disabled = true;
      revision += 1;
      clearTimer();
      readController?.abort();
      readController = null;
      id = null;
      input = null;
      state = null;
      pending = false;
      stale = false;
      confirmationAttempted = false;
      element('loop-progress').hidden = true;
      element('loop-progress').dataset.stale = 'false';
      for (const field of ['loop-id', 'loop-state', 'loop-completed', 'loop-remaining', 'loop-excess', 'loop-completed-batches', 'loop-batch']) setText(field, '—');
      setText('loop-issue', '');
      setText('loop-snapshot-age', '');
      configureFields();
    }

    function validateInput(value, expected) {
      const raw = exactObject(value, inputFields, [], 'loop.input');
      const total = positiveDecimalString(raw.totalBaseQuantity, 256, 'loop.input.totalBaseQuantity');
      const batch = positiveDecimalString(raw.batchBaseQuantity, 256, 'loop.input.batchBaseQuantity');
      const common = validatedLoadedInput({ ...raw, requestedBaseQuantity: total });
      if (!/^[A-Z0-9]+\/USDT$/.test(common.symbol)) throw validationFailure('loop.input.symbol', '大写 BASE/USDT', common.symbol);
      const result = Object.freeze({ spotExchangeId: common.spotExchangeId, contractExchangeId: common.contractExchangeId,
        symbol: common.symbol, mode: common.mode, totalBaseQuantity: total, batchBaseQuantity: batch });
      if (expected !== undefined) for (const field of inputFields) matchingString(result[field], expected[field], 256, `loop.input.${field}`);
      return result;
    }

    function childInput(loopInput, quantity) {
      return { spotExchangeId: loopInput.spotExchangeId, contractExchangeId: loopInput.contractExchangeId,
        symbol: loopInput.symbol, mode: loopInput.mode, requestedBaseQuantity: quantity };
    }

    function validatePreflight(value, expected) {
      const raw = exactObject(value, ['id', 'state', 'input', 'preflight'], [], 'loop preflight');
      const loopId = validatedLoopId(raw.id, 'loop preflight.id');
      matchingString(raw.state, 'PENDING_CONFIRMATION', 32, 'loop preflight.state');
      const loopInput = validateInput(raw.input, expected);
      const selectedQuantity = compareDecimals(loopInput.totalBaseQuantity, loopInput.batchBaseQuantity) < 0
        ? loopInput.totalBaseQuantity : loopInput.batchBaseQuantity;
      // The derived child Q is canonical; the frozen parent T/B retain their original text.
      const [whole, fraction = ''] = selectedQuantity.split('.');
      const trimmedFraction = fraction.replace(/0+$/, '');
      const firstQuantity = trimmedFraction === '' ? whole : `${whole}.${trimmedFraction}`;
      return { id: loopId, state: raw.state, input: loopInput,
        preflight: validatedPreview(raw.preflight, childInput(loopInput, firstQuantity)) };
    }

    function validateProgress(value, loopInput) {
      const raw = exactObject(value, progressFields, [], 'progress');
      const completed = nonNegativeDecimalString(raw.completedBaseQuantity, 1_000_000, 'progress.completedBaseQuantity');
      const remaining = nonNegativeDecimalString(raw.remainingBaseQuantity, 1_000_000, 'progress.remainingBaseQuantity');
      const excess = nonNegativeDecimalString(raw.excessBaseQuantity, 1_000_000, 'progress.excessBaseQuantity');
      if (!Number.isSafeInteger(raw.completedBatches) || raw.completedBatches < 0) throw validationFailure('progress.completedBatches', '非负安全整数', String(raw.completedBatches));
      // Check the server's summary; never derive cumulative fills from the latest child.
      if (!decimalPartsEqual(sumDecimalParts([completed, remaining]), sumDecimalParts([loopInput.totalBaseQuantity, excess]))
        || (compareDecimals(remaining, '0') > 0 && compareDecimals(excess, '0') > 0)) {
        throw validationFailure('progress', 'completed + remaining = total + excess，remaining 与 excess 不同时为正', `completed=${completed}, remaining=${remaining}, total=${loopInput.totalBaseQuantity}, excess=${excess}`);
      }
      let next = null;
      if (compareDecimals(remaining, '0') > 0) {
        next = positiveDecimalString(raw.nextRequestedBaseQuantity, 1_000_000, 'progress.nextRequestedBaseQuantity');
        const expectedNext = compareDecimals(remaining, loopInput.batchBaseQuantity) < 0 ? remaining : loopInput.batchBaseQuantity;
        if (compareDecimals(next, expectedNext) !== 0) throw validationFailure('progress.nextRequestedBaseQuantity', expectedNext, next);
      } else if (raw.nextRequestedBaseQuantity !== null) throw validationFailure('progress.nextRequestedBaseQuantity', 'null（剩余为零）', String(raw.nextRequestedBaseQuantity));
      if ((raw.completedBatches === 0) !== (compareDecimals(completed, '0') === 0)) throw validationFailure('progress.completedBatches', '累计量为零当且仅当完成轮数为零', `${raw.completedBatches} / ${completed}`);
      return { completedBaseQuantity: completed, remainingBaseQuantity: remaining, excessBaseQuantity: excess,
        completedBatches: raw.completedBatches, nextRequestedBaseQuantity: next };
    }

    async function validateSnapshot(value, expectedId, expectedInput) {
      const raw = exactObject(value, ['loop', 'progress', 'latestBatch'], [], 'loop status');
      const loop = exactObject(raw.loop, ['id', 'state', 'input', 'confirmedAt', 'createdAt', 'updatedAt', 'issue'], [], 'loop');
      matchingString(validatedLoopId(loop.id), expectedId, 36, 'loop.id');
      if (!states.has(loop.state)) throw validationFailure('loop.state', [...states].join(', '), String(loop.state));
      const loopInput = validateInput(loop.input, expectedInput);
      const createdAt = canonicalTimestamp(loop.createdAt, 'loop.createdAt');
      const updatedAt = canonicalTimestamp(loop.updatedAt, 'loop.updatedAt');
      if (updatedAt < createdAt) throw validationFailure('loop.updatedAt', `>= ${createdAt}`, updatedAt);
      const confirmedAt = loop.confirmedAt === null ? null : canonicalTimestamp(loop.confirmedAt, 'loop.confirmedAt');
      if (confirmedAt !== null && (confirmedAt < createdAt || confirmedAt > updatedAt)) throw validationFailure('loop.confirmedAt', `${createdAt} <= confirmedAt <= ${updatedAt}`, confirmedAt);
      if ((loop.state === 'PENDING_CONFIRMATION' && confirmedAt !== null)
        || (['RUNNING', 'COMPLETED'].includes(loop.state) && confirmedAt === null)) throw validationFailure('loop.confirmedAt', `与 ${loop.state} 一致的授权时间`, String(confirmedAt));
      const issue = loop.issue === null ? null : validatedErrorDetail(loop.issue, 'loop.issue');
      if ((loop.state === 'STOPPED' && issue === null)
        || (['PENDING_CONFIRMATION', 'COMPLETED'].includes(loop.state) && issue !== null)) throw validationFailure('loop.issue', loop.state === 'STOPPED' ? '停止原因证据' : 'null', String(loop.issue));
      const progress = validateProgress(raw.progress, loopInput);
      const latest = exactObject(raw.latestBatch, ['batchNumber', 'strategy', 'preflight', 'orders', 'actualFills'], [], 'latestBatch');
      if (!Number.isSafeInteger(latest.batchNumber) || latest.batchNumber < 1) throw validationFailure('latestBatch.batchNumber', '正安全整数', String(latest.batchNumber));
      const loaded = await validatedLoadedStatusResponse({ strategy: latest.strategy, preflight: latest.preflight, orders: latest.orders, actualFills: latest.actualFills }, validatedLoopId(latest.strategy?.id, 'latestBatch.strategy.id'));
      for (const field of ['spotExchangeId', 'contractExchangeId', 'symbol', 'mode']) matchingString(loaded.submittedInput[field], loopInput[field], 256, `latestBatch.${field}`);
      if (compareDecimals(loaded.submittedInput.requestedBaseQuantity, loopInput.batchBaseQuantity) > 0
        || compareDecimals(loaded.submittedInput.requestedBaseQuantity, loopInput.totalBaseQuantity) > 0) throw validationFailure('latestBatch.requestedBaseQuantity', '<= 每轮上限且 <= 总量', loaded.submittedInput.requestedBaseQuantity);
      const completedLatest = loaded.status.strategy.state === 'HEDGED';
      if (progress.completedBatches !== latest.batchNumber - (completedLatest ? 0 : 1)) throw validationFailure('progress.completedBatches', `与第 ${latest.batchNumber} 轮 ${loaded.status.strategy.state} 一致`, String(progress.completedBatches));
      if (loop.state === 'STOPPED' && !['HEDGED', 'FAILED', 'HEDGE_INCOMPLETE', 'PREFLIGHT_INVALIDATED'].includes(loaded.status.strategy.state)) throw validationFailure('latestBatch.strategy.state', 'STOPPED 必须最新子任务已可靠终结', loaded.status.strategy.state);
      if (loop.state === 'COMPLETED' && (compareDecimals(progress.remainingBaseQuantity, '0') !== 0 || !completedLatest)) throw validationFailure('loop.state', 'COMPLETED 必须剩余为零且最新轮可靠 HEDGED', `remaining=${progress.remainingBaseQuantity}, child=${loaded.status.strategy.state}`);
      if (loop.state === 'PENDING_CONFIRMATION' && (latest.batchNumber !== 1 || loaded.status.strategy.state !== 'PENDING_CONFIRMATION')) throw validationFailure('latestBatch', '待确认循环的第一轮待确认子任务', `${latest.batchNumber} / ${loaded.status.strategy.state}`);
      return { loop: { ...loop, input: loopInput, issue }, progress, latestBatch: { batchNumber: latest.batchNumber, ...loaded.status } };
    }

    function renderSnapshot(snapshot) {
      const { loop, progress, latestBatch } = snapshot;
      state = loop.state;
      latestChildId = latestBatch.strategy.id;
      element('loop-monitor-child').disabled = false;
      stale = false;
      renderStatus(latestBatch);
      setText('strategy-loop', loop.id);
      setText('loop-id', loop.id);
      setText('loop-state', loop.state);
      setText('loop-completed', `${progress.completedBaseQuantity} / ${loop.input.totalBaseQuantity}`);
      setText('loop-remaining', progress.remainingBaseQuantity);
      setText('loop-excess', progress.excessBaseQuantity);
      setText('loop-completed-batches', progress.completedBatches);
      setText('loop-batch', `第 ${latestBatch.batchNumber} 轮`);
      setText('loop-issue', loop.issue === null ? '' : detailLines(loop.issue).join('\n'));
      element('loop-progress').hidden = false;
      element('loop-progress').dataset.stale = 'false';
      setText('loop-snapshot-age', `本地快照时间：${loop.updatedAt}`);
      if (state !== 'PENDING_CONFIRMATION') riskAck.checked = false;
    }

    function schedule() {
      clearTimer();
      if (id !== null && !leftPage && !pending) timer = setTimeout(() => { timer = null; return refresh(); }, 5000);
    }

    async function refresh(note) {
      if (id === null || input === null || pending || leftPage) return;
      clearTimer();
      const token = revision;
      const expectedId = id;
      const expectedInput = input;
      const controller = new AbortController();
      readController = controller;
      setPending(true);
      try {
        const body = await requestJson('循环状态刷新', `/api/hedge-loops/${encodeURIComponent(expectedId)}`, { headers: { accept: 'application/json' }, signal: controller.signal }, 200);
        const snapshot = await validateSnapshot(body, expectedId, expectedInput);
        if (!current(token, expectedId)) return;
        if ((['COMPLETED', 'STOPPED'].includes(state) && snapshot.loop.state !== state)
          || (state === 'RUNNING' && snapshot.loop.state === 'PENDING_CONFIRMATION')) {
          throw validationFailure('loop.state', `${state} 的授权与终态不可逆`, snapshot.loop.state);
        }
        renderSnapshot(snapshot);
        setMessage(note ?? (snapshot.loop.issue === null ? '循环状态已刷新。' : '循环存在阻塞，请查看完整证据。'), note === undefined ? (snapshot.loop.issue === null ? 'success' : 'error') : 'error');
      } catch (error) {
        if (current(token, expectedId)) {
          stale = true;
          riskAck.checked = false;
          element('loop-progress').dataset.stale = 'true';
          setText('loop-snapshot-age', '上次成功快照已过期，当前状态待核实。');
          setMessage([note, operatorFailureMessage('循环状态刷新', error)].filter(Boolean).join('\n'), 'error');
        }
      } finally {
        if (current(token, expectedId)) {
          readController = null;
          setPending(false);
          schedule();
        }
      }
    }

    async function preflight() {
      invalidate();
      if (!formValid()) { setMessage('请完整填写合法的循环参数。', 'error'); return; }
      let submitted;
      try { submitted = validateInput(readInput()); }
      catch (error) { setMessage(operatorFailureMessage('循环预检', error), 'error'); return; }
      const token = revision;
      setPending(true);
      setMessage('正在预检循环首轮，请稍候。');
      try {
        const body = await requestJson('循环预检', '/api/hedge-loops/preflight', { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(submitted) }, 201);
        const preview = validatePreflight(body, submitted);
        if (token !== revision || leftPage) return;
        id = preview.id;
        input = preview.input;
        state = preview.state;
        renderPreflight({ id: '—', state: preview.state, preflight: preview.preflight });
        setText('loop-id', id);
        setText('loop-state', state);
        setText('loop-completed', `0 / ${input.totalBaseQuantity}`);
        setText('loop-remaining', input.totalBaseQuantity);
        setText('loop-excess', '0');
        setText('loop-completed-batches', 0);
        setText('loop-batch', '第 1 轮');
        setText('loop-snapshot-age', `首轮预检时间：${preview.preflight.createdAt}`);
        element('loop-progress').hidden = false;
        setMessage('循环首轮预检完成。请核对总量、每轮上限与快照，并确认持续授权风险。', 'success');
      } catch (error) {
        if (token === revision && !leftPage) setMessage(operatorFailureMessage('循环预检', error), 'error');
      } finally {
        if (token === revision && !leftPage) { setPending(false); schedule(); }
      }
    }

    async function load() {
      invalidate();
      const token = revision;
      let requestedId;
      try { requestedId = validatedLoopId(element('resume-strategy-id').value, '循环 ID'); }
      catch (error) { setMessage(operatorFailureMessage('循环加载', error), 'error'); return; }
      const controller = new AbortController();
      readController = controller;
      setPending(true);
      setMessage('正在加载已有循环。');
      try {
        const body = await requestJson('循环加载', `/api/hedge-loops/${encodeURIComponent(requestedId)}`, { headers: { accept: 'application/json' }, signal: controller.signal }, 200);
        const snapshot = await validateSnapshot(body, requestedId);
        if (token !== revision || requestedId !== element('resume-strategy-id').value || leftPage) return;
        taskType.value = 'LOOP';
        configureFields();
        id = requestedId;
        input = snapshot.loop.input;
        callbacks.restoreInput(input);
        riskAck.checked = false;
        renderSnapshot(snapshot);
        setMessage('循环已加载。加载仅恢复查看；待确认循环须重新勾选风险并明确确认。', 'success');
      } catch (error) {
        if (token === revision && !leftPage) setMessage(operatorFailureMessage('循环加载', error), 'error');
      } finally {
        if (token === revision && !leftPage) { readController = null; setPending(false); schedule(); }
      }
    }

    async function confirm() {
      if (pending || leftPage || stale || id === null || state !== 'PENDING_CONFIRMATION' || confirmationAttempted || !riskAck.checked) return;
      clearTimer();
      const token = revision;
      const confirmedId = id;
      confirmationAttempted = true;
      riskAck.checked = false;
      setPending(true);
      setMessage('正在提交循环授权。关闭页面不会撤销后台授权。');
      let note;
      try {
        const body = await requestJson('循环确认', `/api/hedge-loops/${encodeURIComponent(confirmedId)}/confirm`, { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify({ riskAcknowledged: true }) }, 202);
        exactObject(body, ['accepted'], [], 'loop confirmation');
        if (body.accepted !== true) throw validationFailure('loop confirmation.accepted', 'true', String(body.accepted));
        if (!current(token, confirmedId)) return;
        setMessage('循环授权已受理，后台将逐轮执行。关闭页面不会撤销授权。', 'success');
      } catch (error) {
        note = `${operatorFailureMessage('循环确认', error)}\n确认结果待核实，仅查询原循环 ID ${confirmedId}；不要新建替代循环。`;
        if (current(token, confirmedId)) setMessage(note, 'error');
      } finally {
        if (current(token, confirmedId)) {
          setPending(false);
          await refresh(note);
          if (current(token, confirmedId) && latestChildId !== null) {
            void window.tradeOpsMonitoring?.select(latestChildId);
          }
        }
      }
    }

    element('loop-monitor-child').addEventListener('click', () => {
      if (latestChildId !== null) void window.tradeOpsMonitoring?.select(latestChildId);
    });
    window.addEventListener('pagehide', () => {
      revision += 1;
      leftPage = true;
      clearTimer();
      readController?.abort();
      updateConfirmButton();
    });
    window.addEventListener('pageshow', () => {
      if (!leftPage) return;
      leftPage = false;
      if (id !== null || pending) setPending(false);
      if (id !== null) void refresh();
    });
    configureFields();
    return { isLoop, isLoadingLoop, reset, configureFields, updateConfirmButton, preflight, load, confirm, refresh };
  };
})();
