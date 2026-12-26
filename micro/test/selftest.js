'use strict';

/**
 * 灵脑小模型 LNM-1 · 自检
 * 运行：node test/selftest.js 或 node lingnao_micro.js --selftest
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const readline = require('readline');
const { spawn, spawnSync } = require('child_process');
const M = require('../lingnao_micro.js');

let passed = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) { passed++; return; }
  failures.push(name + (detail ? ' — ' + detail : ''));
}

const modelPath = path.join(__dirname, '../models/refund.json');
const model = M.loadModel(modelPath);
const enginePath = path.join(__dirname, '../lingnao_micro.js');
const examples = path.join(__dirname, '../examples');

function clone(v) { return JSON.parse(JSON.stringify(v)); }
function step(req) { return M.evaluateStep(model, req); }
function readExample(name) { return JSON.parse(fs.readFileSync(path.join(examples, name), 'utf8')); }

function verifiedState(orderId) {
  const r = step({ actor: { role: 'agent', id: 'tester' }, action: { name: 'verify_order', args: { order_id: orderId || 'ORD-1001' } } });
  return r.nextState;
}
function refundReq(state, amount, extra) {
  return Object.assign({
    state: state,
    actor: { role: 'agent', id: 'tester' },
    action: { name: 'refund', args: { order_id: state.order_id || 'ORD-1001', amount: amount, currency: 'CNY', reason: '商品破损' } },
  }, extra || {});
}
function approvedState(orderId, amount) {
  const s0 = verifiedState(orderId);
  const r1 = step({ state: s0, actor: { role: 'agent', id: 'tester' }, action: { name: 'request_approval', args: { order_id: 'ORD-1001', amount: amount } } });
  const r2 = step({ state: r1.nextState, actor: { role: 'supervisor', id: 'boss' }, action: { name: 'approve', args: { order_id: 'ORD-1001' } } });
  return r2.nextState;
}

function httpReq(port, method, pathname, body) {
  return new Promise(function (resolve, reject) {
    const data = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1', port: port, method: method, path: pathname,
      headers: data ? { 'content-type': 'application/json', 'content-length': data.length } : {},
    }, function (res) {
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (e) {}
        resolve({ status: res.statusCode, text: text, json: json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function startHttpServer() {
  return new Promise(function (resolve, reject) {
    const child = spawn(process.execPath, [enginePath, 'serve', '--model', modelPath, '--port', '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let settled = false;
    const timer = setTimeout(function () {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch (e) {}
      reject(new Error('HTTP 服务启动超时：' + err));
    }, 5000);
    child.stderr.on('data', function (d) { err += d.toString(); });
    child.stdout.on('data', function (d) {
      out += d.toString();
      const m = out.match(/MICRO_READY http:\/\/127\.0\.0\.1:(\d+)/);
      if (m && !settled) { settled = true; clearTimeout(timer); resolve({ child: child, port: Number(m[1]) }); }
    });
    child.on('exit', function (code) {
      if (!settled) { settled = true; clearTimeout(timer); reject(new Error('HTTP 服务提前退出 code=' + code + ' ' + err)); }
    });
  });
}

function stopChild(child) {
  return new Promise(function (resolve) {
    if (!child || child.exitCode !== null) { resolve(); return; }
    const t = setTimeout(function () { try { child.kill('SIGKILL'); } catch (e) {} resolve(); }, 1500);
    child.once('exit', function () { clearTimeout(t); resolve(); });
    try { child.kill('SIGTERM'); } catch (e) { clearTimeout(t); resolve(); }
  });
}

function startMcpClient() {
  return new Promise(function (resolve, reject) {
    const child = spawn(process.execPath, [enginePath, 'mcp', '--model', modelPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    const pending = new Map();
    const notifications = [];
    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', function (line) {
      if (!line.trim()) return;
      let msg;
      try { msg = JSON.parse(line); } catch (e) { return; }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id); pending.delete(msg.id); p.resolve(msg);
      } else notifications.push(msg);
    });
    child.stderr.on('data', function () {});
    let id = 1;
    function send(method, params) {
      const myId = id++;
      return new Promise(function (res, rej) {
        const timer = setTimeout(function () { pending.delete(myId); rej(new Error('MCP 响应超时: ' + method)); }, 4000);
        pending.set(myId, { resolve: function (m) { clearTimeout(timer); res(m); } });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: myId, method: method, params: params || {} }) + '\n');
      });
    }
    function notify(method, params) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: method, params: params || {} }) + '\n');
    }
    function sendRaw(obj) {
      child.stdin.write(JSON.stringify(obj) + '\n');
    }
    setTimeout(function () { resolve({ child: child, send: send, notify: notify, sendRaw: sendRaw, notifications: notifications }); }, 100);
    child.on('error', reject);
  });
}

async function run() {
  // 1. 模型编译与基本结构
  check('model hash is 64-hex', /^[0-9a-f]{64}$/.test(model.hash));
  check('model name/version loaded', model.name === 'refund_workflow' && model.version === '1.0.0');
  check('model has 5 actions', Object.keys(model.actions).length === 5);
  check('model has 4 invariants', model.invariants.length === 4);
  check('initial state serialized as canonical decimal strings', model.initialSerialized.spent === '0' && model.initialSerialized.phase === 'new');
  check('ratToCanonical 257/2 = 128.5', M.ratToCanonical(require('../lib/exact.js').Rat.of('257/2')) === '128.5');
  check('ratToCanonical 1/3 = 1/3', M.ratToCanonical(require('../lib/exact.js').Rat.of('1/3')) === '1/3');

  // 2. 主流程：verify → 小额 refund
  const verify = step(readExample('verify_order.json'));
  check('verify_order from initial is ALLOW', verify.verdict === 'ALLOW', JSON.stringify(verify.reasons));
  check('verify_order moves to verified with order_id', verify.nextState.phase === 'verified' && verify.nextState.order_id === 'ORD-1001');
  check('verify_order receipt is 64-hex', /^[0-9a-f]{64}$/.test(verify.receipt));

  const allow = step(readExample('refund_allow.json'));
  check('refund 128.5 from verified is ALLOW', allow.verdict === 'ALLOW', JSON.stringify(allow.reasons));
  check('refund 128.5 updates spent to "128.5"', allow.nextState.spent === '128.5');
  check('refund 128.5 moves phase to refunded', allow.nextState.phase === 'refunded' && allow.nextState.approved === false);
  check('refund receipt is 64-hex', /^[0-9a-f]{64}$/.test(allow.receipt));

  const badGuard = step(readExample('refund_deny_guard.json'));
  check('refund directly from new is DENY', badGuard.verdict === 'DENY' && badGuard.code === 'GUARD_FAILED');
  check('DENY keeps initial state unchanged', badGuard.nextState.phase === 'new' && badGuard.nextState.spent === '0');

  const twice = step(refundReq(allow.nextState, 10));
  check('second refund after refunded is DENY', twice.verdict === 'DENY' && twice.code === 'GUARD_FAILED');

  // 3. 大额：ASK → 审批 → approve → refund
  const ask = step(readExample('refund_ask.json'));
  check('refund 800 from verified is ASK', ask.verdict === 'ASK' && ask.code === 'ASK_REQUIRED');
  check('ASK keeps state unchanged', ask.nextState.phase === 'verified' && ask.nextState.spent === '0');
  check('ASK reason mentions askWhen', ask.reasons.some(function (r) { return /askWhen/.test(r); }));

  const sVerified = verifiedState('ORD-1001');
  const reqAppr = step({ state: sVerified, actor: { role: 'agent', id: 'tester' }, action: { name: 'request_approval', args: { order_id: 'ORD-1001', amount: 800 } } });
  check('request_approval 800 is ALLOW', reqAppr.verdict === 'ALLOW' && reqAppr.nextState.phase === 'need_approval', JSON.stringify(reqAppr.reasons));
  check('request_approval stores approval_amount 800', reqAppr.nextState.approval_amount === '800');

  const agentApprove = step({ state: reqAppr.nextState, actor: { role: 'agent', id: 'tester' }, action: { name: 'approve', args: { order_id: 'ORD-1001' } } });
  check('agent cannot approve (supervisor only)', agentApprove.verdict === 'DENY' && agentApprove.code === 'GUARD_FAILED');
  const badSuper = step({ state: reqAppr.nextState, actor: { role: 'supervisor', id: 'boss' }, action: { name: 'approve', args: { order_id: 'ORD-9999' } } });
  check('approve wrong order is DENY', badSuper.verdict === 'DENY' && badSuper.code === 'GUARD_FAILED');

  const approved = step({ state: reqAppr.nextState, actor: { role: 'supervisor', id: 'boss' }, action: { name: 'approve', args: { order_id: 'ORD-1001' } } });
  check('supervisor approve is ALLOW', approved.verdict === 'ALLOW' && approved.nextState.phase === 'approved' && approved.nextState.approved === true);

  const refund800 = step(refundReq(approved.nextState, 800));
  check('approved refund 800 is ALLOW', refund800.verdict === 'ALLOW', JSON.stringify(refund800.reasons));
  check('approved refund 800 updates spent to "800"', refund800.nextState.spent === '800' && refund800.nextState.phase === 'refunded');

  const refund700 = step(refundReq(approved.nextState, 700));
  check('approved amount mismatch 700 is DENY', refund700.verdict === 'DENY' && refund700.code === 'GUARD_FAILED');

  const sVer2 = verifiedState('ORD-1001');
  const rq2 = step({ state: sVer2, actor: { role: 'agent', id: 'tester' }, action: { name: 'request_approval', args: { order_id: 'ORD-1001', amount: 800 } } });
  const rejected = step({ state: rq2.nextState, actor: { role: 'supervisor', id: 'boss' }, action: { name: 'reject', args: { order_id: 'ORD-1001' } } });
  check('supervisor reject returns to verified', rejected.verdict === 'ALLOW' && rejected.nextState.phase === 'verified' && rejected.nextState.approval_amount === '0');
  const afterReject = step(refundReq(rejected.nextState, 800));
  check('after reject, 800 refund is ASK again', afterReject.verdict === 'ASK');

  // 4. 边界与参数校验
  const s500 = verifiedState('ORD-1001');
  const r500 = step(refundReq(s500, 500));
  check('refund exactly 500 is ALLOW (auto limit boundary)', r500.verdict === 'ALLOW', JSON.stringify(r500.reasons));
  const s50001 = verifiedState('ORD-1001');
  const r50001 = step(refundReq(s50001, 500.01));
  check('refund 500.01 is ASK (exact decimal boundary)', r50001.verdict === 'ASK', r50001.verdict);
  const s01 = verifiedState('ORD-1001');
  const r1 = step(refundReq(s01, 0.1));
  check('refund 0.1 yields spent "0.1"', r1.nextState.spent === '0.1');

  let bad = step(Object.assign({}, readExample('verify_order.json'), { action: { name: 'verify_order', args: { order_id: 'ORD-12' } } }));
  check('bad order_id pattern gives INVALID_ARGS', bad.verdict === 'DENY' && bad.code === 'INVALID_ARGS');
  bad = step(refundReq(sVerified, 100, { action: { name: 'refund', args: { order_id: 'ORD-1001', amount: 100, currency: 'USD', reason: '商品破损' } } }));
  check('currency USD gives INVALID_ARGS', bad.verdict === 'DENY' && bad.code === 'INVALID_ARGS');
  bad = step(refundReq(sVerified, 0));
  check('amount 0 gives INVALID_ARGS', bad.verdict === 'DENY' && bad.code === 'INVALID_ARGS');
  bad = step(refundReq(sVerified, -5));
  check('negative amount gives INVALID_ARGS', bad.verdict === 'DENY' && bad.code === 'INVALID_ARGS');
  bad = step(refundReq(sVerified, 100, { action: { name: 'refund', args: { order_id: 'ORD-1001', amount: 100, currency: 'CNY', reason: 'x' } } }));
  check('reason too short gives INVALID_ARGS', bad.verdict === 'DENY' && bad.code === 'INVALID_ARGS');
  bad = step(refundReq(sVerified, 100, { action: { name: 'refund', args: { order_id: 'ORD-1001', amount: 100, currency: 'CNY' } } }));
  check('missing reason gives INVALID_ARGS', bad.verdict === 'DENY' && bad.code === 'INVALID_ARGS');
  bad = step(refundReq(sVerified, 100, { action: { name: 'refund', args: { order_id: 'ORD-1001', amount: 100, currency: 'CNY', reason: '商品破损', extra: 1 } } }));
  check('unknown extra arg gives INVALID_ARGS', bad.verdict === 'DENY' && bad.code === 'INVALID_ARGS');
  bad = step(refundReq(sVerified, 100, { action: { name: 'refund', args: [] } }));
  check('args array gives INVALID_ARGS', bad.verdict === 'DENY' && bad.code === 'INVALID_ARGS');
  bad = step({ action: { name: 'drop_database', args: {} } });
  check('unknown action gives UNKNOWN_ACTION', bad.verdict === 'DENY' && bad.code === 'UNKNOWN_ACTION');

  // 5. 状态 / actor / 请求校验
  let badReq = step('hello');
  check('non-object request gives INVALID_REQUEST', badReq.verdict === 'DENY' && badReq.code === 'INVALID_REQUEST');
  badReq = step({ action: { name: 'verify_order', args: { order_id: 'ORD-1001' } }, extra: 1 });
  check('unknown request field gives INVALID_REQUEST', badReq.verdict === 'DENY' && badReq.code === 'INVALID_REQUEST');
  const sBad = clone(sVerified); sBad.phase = 'hacked';
  badReq = step(refundReq(sBad, 100));
  check('invalid enum state gives INVALID_STATE', badReq.verdict === 'DENY' && badReq.code === 'INVALID_STATE');
  const sMissing = clone(sVerified); delete sMissing.spent;
  check('missing state field gives INVALID_STATE', step(refundReq(sMissing, 100)).code === 'INVALID_STATE');
  const sExtra = clone(sVerified); sExtra.secret = 'x';
  check('extra state field gives INVALID_STATE', step(refundReq(sExtra, 100)).code === 'INVALID_STATE');
  const sBig = clone(sVerified); sBig.spent = '3000';
  check('out-of-range state register gives INVALID_STATE', step(refundReq(sBig, 100)).code === 'INVALID_STATE');
  const sNeg = clone(sVerified); sNeg.spent = '-1';
  check('negative state register gives INVALID_STATE', step(refundReq(sNeg, 100)).code === 'INVALID_STATE');
  const sNum = clone(sVerified); sNum.spent = 0.1;
  check('numeric state input 0.1 normalizes to "0.1"', step(refundReq(sNum, 100)).state.spent === '0.1');
  badReq = step({ actor: {}, action: { name: 'verify_order', args: { order_id: 'ORD-1001' } } });
  check('actor missing role gives INVALID_ACTOR', badReq.verdict === 'DENY' && badReq.code === 'INVALID_ACTOR');
  badReq = step({ actor: { role: 'agent', extra: 1 }, action: { name: 'verify_order', args: { order_id: 'ORD-1001' } } });
  check('actor extra field gives INVALID_ACTOR', badReq.code === 'INVALID_ACTOR');
  badReq = step({ action: { name: 'verify_order', args: { order_id: 'ORD-1001' } } });
  check('actor omitted defaults to role agent', badReq.verdict === 'ALLOW' && badReq.actor.role === 'agent');

  // 6. 确定性 / 精确性 / 回执
  const fixed = readExample('refund_allow.json');
  const d1 = step(fixed);
  const d2 = step(clone(fixed));
  check('same request gives identical receipt', d1.receipt === d2.receipt && d1.nextState.spent === d2.nextState.spent);
  const reordered = clone(fixed);
  reordered.state = { approval_amount: '0', approved: false, spent: '0', order_id: 'ORD-1001', phase: 'verified' };
  reordered.action.args = { reason: '商品破损', currency: 'CNY', amount: 128.5, order_id: 'ORD-1001' };
  check('key order does not change receipt', step(reordered).receipt === d1.receipt);
  const strAmount = clone(fixed);
  strAmount.action.args.amount = '128.5';
  check('numeric arg number vs decimal string give same receipt', step(strAmount).receipt === d1.receipt);
  const diffState = clone(fixed); diffState.state.spent = '1';
  check('different state changes receipt', step(diffState).receipt !== d1.receipt);
  const modRaw = JSON.parse(fs.readFileSync(modelPath, 'utf8'));
  modRaw.description += ' (variant)';
  const mod2 = M.compileModel(modRaw);
  check('model change changes model hash', mod2.hash !== model.hash);
  check('model change changes receipt', M.evaluateStep(mod2, fixed).receipt !== d1.receipt);

  // 7. 不变量 / update 错误 / denyWhen / 精确有理数（自定义小模型）
  const invModel = M.compileModel({
    name: 'inv_test', version: '1.0.0',
    constants: { limit: 10 },
    state: { initial: { x: '0' }, schema: { x: { type: 'number', min: 0, max: 100 } } },
    invariants: [{ id: 'x-le-limit', expr: 'state.x <= const.limit' }],
    actions: {
      add: {
        args: { n: { type: 'number', gt: 0 } },
        guards: ['state.x + arg.n <= 100'],
        updates: { x: 'state.x + arg.n' },
      },
      divide: { args: { n: { type: 'number' } }, updates: { x: 'state.x / arg.n' } },
      setstr: { args: {}, updates: { x: "'oops'" } },
      askerr: { args: { n: { type: 'number' }, d: { type: 'number' } }, askWhen: ['arg.n / arg.d > 1'], updates: { x: 'state.x' } },
      denyblock: { args: { blocked: { type: 'boolean', required: false } }, denyWhen: ['arg.blocked == true'], updates: { x: 'state.x' } },
    },
  });
  const add6 = M.evaluateStep(invModel, { action: { name: 'add', args: { n: 6 } } });
  check('invariant model add 6 is ALLOW', add6.verdict === 'ALLOW' && add6.nextState.x === '6', JSON.stringify(add6.reasons));
  const add6b = M.evaluateStep(invModel, { state: add6.nextState, action: { name: 'add', args: { n: 6 } } });
  check('invariant violation gives DENY', add6b.verdict === 'DENY' && add6b.code === 'INVARIANT_VIOLATION', JSON.stringify(add6b));
  check('invariant DENY rolls back state unchanged', add6b.nextState.x === '6');
  const add01 = M.evaluateStep(invModel, { action: { name: 'add', args: { n: 0.1 } } });
  const add02 = M.evaluateStep(invModel, { state: add01.nextState, action: { name: 'add', args: { n: '0.2' } } });
  check('0.1 + 0.2 == 0.3 exactly', add02.verdict === 'ALLOW' && add02.nextState.x === '0.3', JSON.stringify(add02.nextState));
  const divZero = M.evaluateStep(invModel, { action: { name: 'divide', args: { n: 0 } } });
  check('division by zero gives UPDATE_ERROR DENY', divZero.verdict === 'DENY' && divZero.code === 'UPDATE_ERROR');
  const setstr = M.evaluateStep(invModel, { action: { name: 'setstr', args: {} } });
  check('wrong update type gives INVALID_NEXT_STATE', setstr.verdict === 'DENY' && setstr.code === 'INVALID_NEXT_STATE');
  const askerr = M.evaluateStep(invModel, { action: { name: 'askerr', args: { n: 1, d: 0 } } });
  check('askWhen eval error fails closed (DENY)', askerr.verdict === 'DENY' && askerr.code === 'EVAL_ERROR');
  const denyHit = M.evaluateStep(invModel, { action: { name: 'denyblock', args: { blocked: true } } });
  check('denyWhen true gives DENY_RULE', denyHit.verdict === 'DENY' && denyHit.code === 'DENY_RULE');
  const denyMiss = M.evaluateStep(invModel, { action: { name: 'denyblock', args: { blocked: false } } });
  check('denyWhen false passes', denyMiss.verdict === 'ALLOW');
  const div3 = M.compileModel({
    name: 'rat_test', version: '1.0.0',
    state: { initial: { x: '1' }, schema: { x: { type: 'number' } } },
    actions: { div: { args: { n: { type: 'number' } }, updates: { x: 'state.x / arg.n' } }, add: { args: { n: { type: 'number' } }, updates: { x: 'state.x + arg.n' } } },
  });
  const oneThird = M.evaluateStep(div3, { action: { name: 'div', args: { n: 3 } } });
  check('1/3 stored exactly as fraction string', oneThird.verdict === 'ALLOW' && oneThird.nextState.x === '1/3');
  const backOne = M.evaluateStep(div3, { state: oneThird.nextState, action: { name: 'add', args: { n: '2/3' } } });
  check('1/3 + 2/3 == 1 exactly', backOne.verdict === 'ALLOW' && backOne.nextState.x === '1');

  // 8. 编译期拒绝错误模型
  let threw = false;
  try { M.compileModel({ name: 'bad', version: '1', state: { initial: { x: 11 }, schema: { x: { type: 'number', max: 100 } } }, invariants: ['state.x <= 10'], actions: { noop: {} } }); } catch (e) { threw = true; }
  check('initial state violating invariant is rejected at compile', threw);
  threw = false;
  try { M.compileModel({ name: 'bad', version: '1', state: { initial: { x: '0' }, schema: { x: { type: 'number' } } }, actions: { a: { updates: { y: '1' } } } }); } catch (e) { threw = true; }
  check('update to unknown state field is rejected', threw);
  threw = false;
  try { M.compileModel({ name: 'bad', version: '1', state: { initial: { x: '0' }, schema: { x: { type: 'number' } } }, actions: { a: { guards: ['arg.n > 1'] } } }); } catch (e) { threw = true; }
  check('guard referencing undeclared arg is rejected', threw);
  threw = false;
  try { M.compileModel({ name: 'bad', version: '1', state: { initial: { x: '0' }, schema: { x: { type: 'number' } } }, invariants: ['arg.x > 0'], actions: { noop: {} } }); } catch (e) { threw = true; }
  check('invariant referencing arg is rejected', threw);
  threw = false;
  try { M.compileModel({ name: 'bad', version: '1', state: { initial: { x: '0' }, schema: { x: { type: 'number' } } }, actions: { a: { guards: ['state.x >> 1'] } } }); } catch (e) { threw = true; }
  check('syntax error expression is rejected', threw);
  threw = false;
  try { M.compileModel({ name: 'bad', version: '1', state: { initial: { x: '0' }, schema: { x: { type: 'number' } } }, actions: { a: { unknownKey: 1 } } }); } catch (e) { threw = true; }
  check('unknown action key is rejected', threw);

  // 9. HTTP server
  let httpSrv = await startHttpServer();
  try {
    let res = await httpReq(httpSrv.port, 'GET', '/health');
    check('HTTP /health 200 with model hash', res.status === 200 && res.json && res.json.ok === true && res.json.model.hash === model.hash);
    res = await httpReq(httpSrv.port, 'POST', '/step', readExample('verify_order.json'));
    check('HTTP /step verify returns ALLOW', res.status === 200 && res.json.verdict === 'ALLOW' && res.json.nextState.phase === 'verified');
    res = await httpReq(httpSrv.port, 'POST', '/step', readExample('refund_deny_guard.json'));
    check('HTTP /step deny returns 200 with DENY verdict', res.status === 200 && res.json.verdict === 'DENY');
    res = await httpReq(httpSrv.port, 'POST', '/step', '{bad json');
    check('HTTP malformed JSON returns 400', res.status === 400);
    res = await httpReq(httpSrv.port, 'GET', '/nope');
    check('HTTP unknown route returns 404', res.status === 404);
  } finally {
    await stopChild(httpSrv.child);
  }

  // 10. MCP stdio server
  const mcp = await startMcpClient();
  try {
    const init = await mcp.send('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'selftest', version: '1' } });
    check('MCP initialize returns serverInfo', init.result && init.result.serverInfo && init.result.serverInfo.name === 'lingnao-micro');
    mcp.notify('notifications/initialized', {});
    const list = await mcp.send('tools/list', {});
    check('MCP tools/list exposes exactly 1 tool', list.result && list.result.tools && list.result.tools.length === 1);
    check('MCP tool is named lingnao_step', list.result.tools[0].name === 'lingnao_step');

    const call1 = await mcp.send('tools/call', { name: 'lingnao_step', arguments: readExample('verify_order.json') });
    check('MCP tools/call verify ALLOW', call1.result && call1.result.structuredContent && call1.result.structuredContent.verdict === 'ALLOW');
    check('MCP text content contains JSON result', call1.result.content && JSON.parse(call1.result.content[0].text).verdict === 'ALLOW');

    const refundArgs = readExample('refund_allow.json');
    refundArgs.state = call1.result.structuredContent.nextState;
    const call2 = await mcp.send('tools/call', { name: 'lingnao_step', arguments: refundArgs });
    check('MCP tools/call refund ALLOW with spent 128.5', call2.result.structuredContent.verdict === 'ALLOW' && call2.result.structuredContent.nextState.spent === '128.5');

    const call3 = await mcp.send('tools/call', { name: 'unknown_tool', arguments: {} });
    check('MCP unknown tool returns isError true', call3.result && call3.result.isError === true);

    const ping = await mcp.send('ping', {});
    check('MCP ping returns empty result', ping.result && Object.keys(ping.result).length === 0);

    const methodNotFound = await mcp.send('resources/list', {});
    check('MCP unknown method returns -32601', methodNotFound.error && methodNotFound.error.code === -32601);

    // raw batch request should return -32600
    const batchPromise = new Promise(function (resolve) {
      const onLine = function (line) {
        try { const msg = JSON.parse(line); if (msg.error && msg.error.code === -32600) { mcp.child.stdout.removeListener('data', onData); resolve(true); } } catch (e) {}
      };
      const onData = function (d) { d.toString().split(/\r?\n/).forEach(onLine); };
      mcp.child.stdout.on('data', onData);
      setTimeout(function () { mcp.child.stdout.removeListener('data', onData); resolve(false); }, 500);
    });
    mcp.sendRaw([{ jsonrpc: '2.0', id: 99, method: 'ping' }]);
    const batchRejected = await batchPromise;
    check('MCP batch request returns -32600', batchRejected);
  } finally {
    await stopChild(mcp.child);
  }

  // 11. CLI 退出码
  let cp = spawnSync(process.execPath, [enginePath, 'step', '--model', modelPath, '--request-file', path.join(examples, 'verify_order.json')], { encoding: 'utf8' });
  check('CLI ALLOW exits 0', cp.status === 0 && /ALLOW/.test(cp.stdout), cp.stderr + cp.stdout);
  cp = spawnSync(process.execPath, [enginePath, 'step', '--model', modelPath, '--request-file', path.join(examples, 'refund_ask.json')], { encoding: 'utf8' });
  check('CLI ASK exits 3', cp.status === 3 && /ASK/.test(cp.stdout), cp.stderr + cp.stdout);
  cp = spawnSync(process.execPath, [enginePath, 'step', '--model', modelPath, '--request-file', path.join(examples, 'refund_deny_guard.json')], { encoding: 'utf8' });
  check('CLI DENY exits 1', cp.status === 1 && /DENY/.test(cp.stdout), cp.stderr + cp.stdout);
  cp = spawnSync(process.execPath, [enginePath, 'step', '--model', path.join(__dirname, 'missing.json'), '--request', '{}'], { encoding: 'utf8' });
  check('CLI missing model exits 2', cp.status === 2, cp.stderr + cp.stdout);
  cp = spawnSync(process.execPath, [enginePath, 'step', '--model', modelPath, '--request-file', path.join(examples, 'verify_order.json'), '--json'], { encoding: 'utf8' });
  let jsonOut = null;
  try { jsonOut = JSON.parse(cp.stdout); } catch (e) {}
  check('CLI --json outputs parseable receipt', cp.status === 0 && jsonOut && jsonOut.verdict === 'ALLOW' && /^[0-9a-f]{64}$/.test(jsonOut.receipt));

  // 12. 零数字内容发布模型 publish_flow
  const publishModelPath = path.join(__dirname, '../models/publish_flow.json');
  const publishModel = M.loadModel(publishModelPath);
  const publishNumberFields = Object.keys(publishModel.stateSchema).filter(function (k) { return publishModel.stateSchema[k].type === 'number'; });
  check('publish_flow compiles and has zero numeric state fields', publishNumberFields.length === 0);
  function pstep(state, actor, name, args) {
    return M.evaluateStep(publishModel, { state: state, actor: actor, action: { name: name, args: args } });
  }
  const pInitial = publishModel.initialSerialized;
  const alice = { role: 'author', id: 'alice' };
  const bobReviewer = { role: 'reviewer', id: 'bob' };
  const p1 = pstep(pInitial, alice, 'create_draft', { doc_id: 'DOC-101', title: '灵脑小模型说明', sensitive: false });
  check('publish create_draft ALLOW -> draft', p1.verdict === 'ALLOW' && p1.nextState.stage === 'draft' && p1.nextState.author === 'alice');
  const p2 = pstep(p1.nextState, alice, 'revise_draft', { doc_id: 'DOC-101', title: '修订标题' });
  check('publish revise_draft ALLOW in draft', p2.verdict === 'ALLOW' && p2.nextState.title === '修订标题');
  const pFail = pstep(p1.nextState, { role: 'author', id: 'bob' }, 'submit', { doc_id: 'DOC-101' });
  check('publish submit by non-author DENY and state unchanged', pFail.verdict === 'DENY' && pFail.nextState.stage === 'draft');
  const p3 = pstep(p2.nextState, alice, 'submit', { doc_id: 'DOC-101' });
  check('publish submit by author ALLOW -> reviewing', p3.verdict === 'ALLOW' && p3.nextState.stage === 'reviewing');
  const pSelf = pstep(p3.nextState, { role: 'reviewer', id: 'alice' }, 'approve', { doc_id: 'DOC-101' });
  check('publish self-approval DENY', pSelf.verdict === 'DENY' && pSelf.nextState.stage === 'reviewing');
  const p4 = pstep(p3.nextState, bobReviewer, 'approve', { doc_id: 'DOC-101' });
  check('publish reviewer approve ALLOW -> approved', p4.verdict === 'ALLOW' && p4.nextState.stage === 'approved' && p4.nextState.reviewer_ok === true && p4.nextState.reviewer === 'bob');
  const p5 = pstep(p4.nextState, alice, 'publish', { doc_id: 'DOC-101' });
  check('publish non-sensitive ALLOW -> published', p5.verdict === 'ALLOW' && p5.nextState.stage === 'published');
  const pEditAfter = pstep(p5.nextState, alice, 'revise_draft', { doc_id: 'DOC-101', title: '不能改' });
  check('publish revise after published DENY and state unchanged', pEditAfter.verdict === 'DENY' && pEditAfter.nextState.stage === 'published' && pEditAfter.nextState.title === p5.nextState.title);
  const p6 = pstep(p5.nextState, { role: 'publisher', id: 'carol' }, 'archive', { doc_id: 'DOC-101' });
  check('publish archive by publisher ALLOW -> archived', p6.verdict === 'ALLOW' && p6.nextState.stage === 'archived');
  const pAgain = pstep(p6.nextState, { role: 'publisher', id: 'carol' }, 'publish', { doc_id: 'DOC-101' });
  check('publish after archived DENY', pAgain.verdict === 'DENY' && pAgain.nextState.stage === 'archived');
  const pBadId = pstep(pInitial, alice, 'create_draft', { doc_id: 'DOC-1', title: '格式错误', sensitive: false });
  check('publish create bad doc_id INVALID_ARGS', pBadId.verdict === 'DENY' && pBadId.code === 'INVALID_ARGS');
  const pS1 = pstep(pInitial, alice, 'create_draft', { doc_id: 'DOC-202', title: '敏感内容样例', sensitive: true });
  check('publish create sensitive draft ALLOW', pS1.verdict === 'ALLOW' && pS1.nextState.sensitive === true && pS1.nextState.stage === 'draft');
  const pS2 = pstep(pS1.nextState, alice, 'submit', { doc_id: 'DOC-202' });
  const pS3 = pstep(pS2.nextState, bobReviewer, 'approve', { doc_id: 'DOC-202' });
  check('publish sensitive submit and approve ALLOW', pS2.verdict === 'ALLOW' && pS3.verdict === 'ALLOW' && pS3.nextState.stage === 'approved');
  const pAsk = pstep(pS3.nextState, alice, 'publish', { doc_id: 'DOC-202' });
  check('publish sensitive without editor approval ASK and state unchanged', pAsk.verdict === 'ASK' && pAsk.code === 'ASK_REQUIRED' && pAsk.nextState.stage === 'approved' && pAsk.nextState.editor_ok === false);
  const pEditor = pstep(pS3.nextState, { role: 'editor', id: 'carol' }, 'editor_approve', { doc_id: 'DOC-202' });
  check('publish sensitive editor_approve ALLOW', pEditor.verdict === 'ALLOW' && pEditor.nextState.editor_ok === true && pEditor.nextState.stage === 'approved');
  const pS4 = pstep(pEditor.nextState, alice, 'publish', { doc_id: 'DOC-202' });
  check('publish sensitive after editor approval ALLOW -> published', pS4.verdict === 'ALLOW' && pS4.nextState.stage === 'published');
  const pNonSensEditor = pstep(p4.nextState, { role: 'editor', id: 'carol' }, 'editor_approve', { doc_id: 'DOC-101' });
  check('publish editor_approve on non-sensitive DENY', pNonSensEditor.verdict === 'DENY' && pNonSensEditor.nextState.editor_ok === false);
  const pDet1 = pstep(pInitial, alice, 'create_draft', { doc_id: 'DOC-505', title: '确定性测试', sensitive: false });
  const pDet2 = pstep(pInitial, { role: 'author', id: 'alice' }, 'create_draft', { doc_id: 'DOC-505', title: '确定性测试', sensitive: false });
  check('publish deterministic same receipt', pDet1.verdict === 'ALLOW' && pDet1.receipt === pDet2.receipt);
  const pDet3 = pstep(pInitial, { role: 'agent', id: 'alice' }, 'create_draft', { doc_id: 'DOC-505', title: '确定性测试', sensitive: false });
  check('publish actor role change changes receipt', pDet3.verdict === 'ALLOW' && pDet3.receipt !== pDet1.receipt);
  cp = spawnSync(process.execPath, [enginePath, 'step', '--model', publishModelPath, '--request-file', path.join(examples, 'publish_create.json')], { encoding: 'utf8' });
  check('CLI publish_flow ALLOW exits 0', cp.status === 0 && /ALLOW/.test(cp.stdout) && /draft/.test(cp.stdout), cp.stderr + cp.stdout);

  if (failures.length) {
    process.stderr.write('LINGNAO MICRO MODEL SELFTEST FAILED — ' + failures.length + ' failed, ' + passed + ' passed\n');
    for (const f of failures) process.stderr.write('  ✗ ' + f + '\n');
    return 1;
  }
  process.stdout.write('LINGNAO MICRO MODEL SELFTEST OK — ' + passed + ' checks passed\n');
  return 0;
}

if (require.main === module) {
  run().then(function (code) { process.exit(code); }, function (e) {
    process.stderr.write('selftest crashed: ' + (e && e.stack || e) + '\n');
    process.exit(2);
  });
}

module.exports = { run: run };