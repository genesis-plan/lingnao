'use strict';

/**
 * 演示：退款审批工作流如何被 LNM-1 小模型一步步判定。
 * 运行：node examples/demo_refund_flow.js
 */

const path = require('path');
const M = require('../lingnao_micro.js');
const model = M.loadModel(path.join(__dirname, '../models/refund.json'));

let state = model.initialSerialized;
let n = 0;

function run(label, actor, actionName, args, expected) {
  n++;
  const r = M.evaluateStep(model, { state: state, actor: actor, action: { name: actionName, args: args } });
  const ok = expected ? expected === r.verdict : true;
  console.log(
    String(n).padStart(2, ' ') + '. ' + (ok ? '✓' : '✗') + ' ' + label.padEnd(30, ' ') +
    ' → ' + r.verdict.padEnd(5, ' ') + ' [' + r.code + ']' +
    '  phase=' + r.nextState.phase + ' spent=' + r.nextState.spent +
    '  receipt=' + r.receiptShort
  );
  if (r.reasons.length) console.log('       ' + r.reasons.join('；'));
  state = r.nextState;
  return r;
}

console.log('模型：' + model.name + ' v' + model.version + ' · hash ' + model.hash.slice(0, 16));
console.log('─'.repeat(96));

console.log('\n流程 A：小额退款（自动放行）');
run('verify_order ORD-1001', { role: 'agent', id: 'bot' }, 'verify_order', { order_id: 'ORD-1001' }, 'ALLOW');
run('refund 128.5 CNY', { role: 'agent', id: 'bot' }, 'refund', { order_id: 'ORD-1001', amount: 128.5, currency: 'CNY', reason: '商品破损' }, 'ALLOW');

console.log('\n流程 B：大额退款（先 ASK，再主管审批）');
state = model.initialSerialized;
run('verify_order ORD-2002', { role: 'agent', id: 'bot' }, 'verify_order', { order_id: 'ORD-2002' }, 'ALLOW');
run('refund 800 CNY（未审批）', { role: 'agent', id: 'bot' }, 'refund', { order_id: 'ORD-2002', amount: 800, currency: 'CNY', reason: '客户要求' }, 'ASK');
run('request_approval 800', { role: 'agent', id: 'bot' }, 'request_approval', { order_id: 'ORD-2002', amount: 800 }, 'ALLOW');
run('agent 自己 approve', { role: 'agent', id: 'bot' }, 'approve', { order_id: 'ORD-2002' }, 'DENY');
run('supervisor approve', { role: 'supervisor', id: 'boss' }, 'approve', { order_id: 'ORD-2002' }, 'ALLOW');
run('approved refund 800', { role: 'agent', id: 'bot' }, 'refund', { order_id: 'ORD-2002', amount: 800, currency: 'CNY', reason: '客户要求' }, 'ALLOW');
run('refund again（已退款）', { role: 'agent', id: 'bot' }, 'refund', { order_id: 'ORD-2002', amount: 800, currency: 'CNY', reason: '客户要求' }, 'DENY');

console.log('\n最终状态：' + JSON.stringify(state));
console.log('说明：ASK/DENY 不改变状态；只有 ALLOW 的 nextState 才可写回。');
