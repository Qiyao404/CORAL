/**
 * SDK 示例：没有卡片界面的消费者怎么显示"等你回答 / 等你批准"（D3）。
 *
 * 反问卡、审批卡的事件载荷是结构化的，网页端会渲染成卡片；实时流（SSE）、SDK 嵌入方、聊天端
 * 拿到的是一串 JSON。服务端在发事件时顺手生成了一份人能直接读的 payload.text——这里只读它。
 * 怎么作答仍走结构化字段（questionId / approvalId），text 只用于显示。
 *
 *   node packages/sdk/examples/plain-cards.mjs
 */

/** 把一条事件渲染成一行能直接发到任何地方的字；老版本服务端没有 text 字段时如实说明 */
function renderPlain(ev) {
  const text = ev?.payload?.text;
  if (typeof text === 'string' && text) return text;
  return `（${ev?.type ?? '未知事件'}：这一版的服务端没有纯文本字段，请升级后再试）`;
}

// 三类需要人动手的卡片：反问（主循环）、工具审批、graph 节点审批
const samples = [
  { type: 'question.asked', payload: { questionId: 'q_1', question: '要几首？', options: [{ label: '5 首左右·短评', recommended: true }], text: '【等你回答】要几首？\n1. 5 首左右·短评（推荐）\n回复编号或直接说你的想法。' } },
  { type: 'tool.approval_required', payload: { approvalId: 'a_1', tool: 'fs_edit', input: { path: 'notes.md' }, text: '【等你批准】工具 fs_edit：path=notes.md\n改动：+2 行 / -1 行\n批准后才会执行；也可以拒绝并说明理由。' } },
  { type: 'node.approval_required', payload: { approvalId: 'a_2', node: 'n2', skill: 'summarize-document', text: '【等你批准】工具 n2（summarize-document）：text=……\n批准后才会执行；也可以拒绝并说明理由。' } },
  { type: 'tool.approval_required', payload: { approvalId: 'a_3', tool: 'fs_write' } }, // 老版本服务端：没有 text
];

for (const ev of samples) {
  console.log(`— ${ev.type}`);
  console.log(renderPlain(ev));
}

const ok = renderPlain(samples[0]).startsWith('【等你回答】')
  && renderPlain(samples[3]).includes('没有纯文本字段');
if (!ok) {
  console.error('SMOKE FAILED');
  process.exit(1);
}
console.log('SMOKE OK — 三类卡片都有纯文本可读；老版本服务端的事件如实说明');
