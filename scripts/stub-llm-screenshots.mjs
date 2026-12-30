// 第三批截图用的回环桩模型：OpenAI 兼容的 chat/completions。按请求分三种反应——
//   · 主循环第一次问（历史里还没有工具结果、且请求里带着 agent_spawn 这个工具）→ 发一个 agent_spawn 调用（让界面上有一张"执行中"的工具卡）；
//   · 主循环的请求里没有 agent_spawn（快速模式的任务）→ 简短地直接回答；
//   · 子代理 → 慢慢流 CHILD_MS 毫秒再收尾（让主循环的这一步停在那张卡上）；
//   · 主循环之后的问题（有工具结果 / 有用户补充）→ 慢慢流一段长回答（让任务处于"执行中"，好截图）。
// 不碰任何真实模型与密钥。   node stub-llm-b3.mjs <端口> <子代理流式毫秒>
import http from 'node:http';

const [port, childMs] = process.argv.slice(2).map(Number);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let calls = 0;
const answerOf = (n) => {
  const out = [];
  let len = 0;
  for (let k = 1; len < n; k++) {
    const para = `## 第 ${k} 节\n\n这一节把回答撑到真实长度：每个要点都带解释和例子，读的时候能看出文字是一段一段长出来的。\n\n- 要点一：先说结论，再给例子。\n- 要点二：例子之后留一道自测题。\n\n`;
    out.push(para); len += para.length;
  }
  return out.join('').slice(0, n);
};
const LONG = answerOf(2600);
const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (req.url === '/v1/models') return json(res, 200, { object: 'list', data: [{ id: 'stub-model', object: 'model' }] });
  if (!req.url.endsWith('/chat/completions')) return json(res, 404, { error: { message: 'not found' } });
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return json(res, 400, { error: { message: 'bad json' } }); }
  calls++;
  const messages = body.messages ?? [];
  const system = [body.system, ...messages.filter(m => m.role === 'system').map(m => m.content)].filter(Boolean).join('\n');
  const isSub = system.includes('You are a SUB-AGENT');
  const hasToolResult = messages.some(m => m.role === 'tool');
  // 快速模式的任务不带 agent_spawn（运行时不给派工类工具）→ 直接给一段简短回答，不派工
  const hasSpawn = (body.tools ?? []).some(t => t?.function?.name === 'agent_spawn');
  const base = { id: `c${calls}`, object: 'chat.completion.chunk', created: 1, model: 'stub-model' };
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
  const finish = (text, reason) => send({ ...base, choices: [{ index: 0, delta: reason === 'tool_calls' ? {} : { role: 'assistant', content: text }, finish_reason: reason }] });
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  if (isSub) {
    // 子代理：慢慢流，让主循环停在这一步
    const until = Date.now() + childMs;
    let k = 0;
    while (Date.now() < until) { send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: `子任务进行中 ${k++}。` }, finish_reason: null }] }); await sleep(400); if (res.destroyed) return; }
    finish('子任务完成', 'stop');
  } else if (!hasToolResult && hasSpawn) {
    send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '', tool_calls: [{ index: 0, id: `call_${calls}`, type: 'function', function: { name: 'agent_spawn', arguments: JSON.stringify({ goal: '子任务：慢慢回答一个问题，不要调工具' }) } }] }, finish_reason: null }] });
    finish('', 'tool_calls');
  } else if (!hasSpawn) {
    // 快速模式：简短回答，很快结束
    const short = LONG.slice(0, 500);
    for (let i = 0; i < short.length; i += 40) {
      if (res.destroyed) return;
      send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: short.slice(i, i + 40) }, finish_reason: null }] });
      await sleep(60);
    }
    finish('', 'stop');
  } else {
    // 主循环：慢慢流一段长回答
    const piece = 24;
    for (let i = 0; i < LONG.length; i += piece) {
      if (res.destroyed) return;
      send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: LONG.slice(i, i + piece) }, finish_reason: null }] });
      await sleep(90);
    }
    finish('', 'stop');
  }
  send({ ...base, choices: [], usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } });
  res.write('data: [DONE]\n\n');
  res.end();
  console.log(`[桩] 第 ${calls} 次请求收尾（${isSub ? '子代理' : hasToolResult ? '主循环·回答' : '主循环·派工'}）`);
});
server.listen(port, '127.0.0.1', () => console.log(`[桩] http://127.0.0.1:${port}/v1`));
