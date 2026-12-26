'use strict';

/**
 * 演示：零数字字段的内容发布审批模型（publish_flow）如何被 LNM-1 一步步判定。
 * 运行：node examples/publish_flow_demo.js
 */

const path = require('path');
const M = require('../lingnao_micro.js');
const model = M.loadModel(path.join(__dirname, '../models/publish_flow.json'));

let state = model.initialSerialized;
let n = 0;
let failed = 0;

function run(label, actor, actionName, args, expected) {
  n++;
  const r = M.evaluateStep(model, { state: state, actor: actor, action: { name: actionName, args: args } });
  const ok = expected ? expected === r.verdict : true;
  if (!ok) failed++;
  console.log(
    String(n).padStart(2, ' ') + '. ' + (ok ? '✓' : '✗') + ' ' + label.padEnd(34, ' ') +
    ' → ' + r.verdict.padEnd(5, ' ') + ' [' + r.code + ']' +
    '  stage=' + r.nextState.stage +
    ' reviewer_ok=' + r.nextState.reviewer_ok +
    ' editor_ok=' + r.nextState.editor_ok +
    '  receipt=' + r.receiptShort
  );
  if (r.reasons.length) console.log('       ' + r.reasons.join('；'));
  state = r.nextState;
  return r;
}

console.log('模型：' + model.name + ' v' + model.version + ' · hash ' + model.hash.slice(0, 16));
console.log('数字状态字段数：' + Object.keys(model.stateSchema).filter(function (k) { return model.stateSchema[k].type === 'number'; }).length);
console.log('─'.repeat(104));

console.log('\n流程 A：普通内容发布（草稿 → 审核 → 发布 → 归档）');
run('create_draft DOC-101（作者 alice）', { role: 'author', id: 'alice' }, 'create_draft', { doc_id: 'DOC-101', title: '灵脑小模型说明', sensitive: false }, 'ALLOW');
run('revise_draft 改标题', { role: 'author', id: 'alice' }, 'revise_draft', { doc_id: 'DOC-101', title: '灵脑小模型说明（修订）' }, 'ALLOW');
run('submit 提交审核', { role: 'author', id: 'alice' }, 'submit', { doc_id: 'DOC-101' }, 'ALLOW');
run('approve（reviewer bob）', { role: 'reviewer', id: 'bob' }, 'approve', { doc_id: 'DOC-101' }, 'ALLOW');
run('publish（作者 alice）', { role: 'author', id: 'alice' }, 'publish', { doc_id: 'DOC-101' }, 'ALLOW');
run('revise_draft（已发布后再改）', { role: 'author', id: 'alice' }, 'revise_draft', { doc_id: 'DOC-101', title: '试图偷改' }, 'DENY');
run('archive（publisher carol）', { role: 'publisher', id: 'carol' }, 'archive', { doc_id: 'DOC-101' }, 'ALLOW');
run('publish again（已归档）', { role: 'publisher', id: 'carol' }, 'publish', { doc_id: 'DOC-101' }, 'DENY');

console.log('\n流程 B：敏感内容（发布前触发 ASK → editor 复审 → 才能发布）');
state = model.initialSerialized;
run('create_draft DOC-202（sensitive=true）', { role: 'author', id: 'alice' }, 'create_draft', { doc_id: 'DOC-202', title: '敏感内容样例', sensitive: true }, 'ALLOW');
run('submit 提交审核', { role: 'author', id: 'alice' }, 'submit', { doc_id: 'DOC-202' }, 'ALLOW');
run('approve（reviewer bob）', { role: 'reviewer', id: 'bob' }, 'approve', { doc_id: 'DOC-202' }, 'ALLOW');
run('publish（尚未 editor 复审）', { role: 'author', id: 'alice' }, 'publish', { doc_id: 'DOC-202' }, 'ASK');
run('editor_approve（editor carol）', { role: 'editor', id: 'carol' }, 'editor_approve', { doc_id: 'DOC-202' }, 'ALLOW');
run('publish（复审通过后）', { role: 'author', id: 'alice' }, 'publish', { doc_id: 'DOC-202' }, 'ALLOW');

console.log('\n流程 C：角色、归属与自审限制');
state = model.initialSerialized;
run('create_draft DOC-303（作者 alice）', { role: 'author', id: 'alice' }, 'create_draft', { doc_id: 'DOC-303', title: '权限校验样例', sensitive: false }, 'ALLOW');
run('submit（非作者 bob）', { role: 'author', id: 'bob' }, 'submit', { doc_id: 'DOC-303' }, 'DENY');
run('submit（作者 alice）', { role: 'author', id: 'alice' }, 'submit', { doc_id: 'DOC-303' }, 'ALLOW');
run('approve（alice 自审）', { role: 'reviewer', id: 'alice' }, 'approve', { doc_id: 'DOC-303' }, 'DENY');
run('approve（reviewer bob）', { role: 'reviewer', id: 'bob' }, 'approve', { doc_id: 'DOC-303' }, 'ALLOW');
run('editor_approve（非敏感内容）', { role: 'editor', id: 'carol' }, 'editor_approve', { doc_id: 'DOC-303' }, 'DENY');

console.log('\n最终状态：' + JSON.stringify(state));
console.log('说明：ASK/DENY 不改变状态；只有 ALLOW 的 nextState 才可写回。');
if (failed) {
  console.error('演示中有 ' + failed + ' 个预期不符');
  process.exit(1);
}
