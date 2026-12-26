import Fastify from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import { resolve } from 'path';
import { existsSync, mkdirSync } from 'fs';

import { platformConfig, PROJECT_ROOT, DATA_DIR, assertDataDirIsIntended, dataDirSummary } from './services/config.js';
import { eventBus, wsMessage } from './event/event-bus.js';
import { FilesystemSkillRegistry } from './skill-runtime/filesystem-registry.js';
import { SkillWatcher } from './skill-runtime/skill-watcher.js';
import { SkillExecutor } from './skill-runtime/skill-executor.js';
import { PlanningEngine } from './planning/planning-engine.js';
import { DAGScheduler } from './scheduler/dag-scheduler.js';
import { SkillBuilderService } from './services/skill-builder-service.js';
import { RunEngine } from './kernel/run-engine.js';
import { GraphRunService } from './services/graph-run-service.js';
import { McpClientService } from './services/mcp-client-service.js';
import { TriggerService } from './services/trigger-service.js';
import { RunStore } from './store/run-store.js';
import { RunEventStore } from './store/run-event-store.js';
import { CheckpointStore } from './store/checkpoint-store.js';
import { makeWsOriginGuard } from './api/ws-origin.js';
import { installSelfRequestGuard } from './security/self-stamp.js';
import { registerApiRoutes } from './api/index.js';
import { ensureLlmConfigsInitialized } from './services/llm-config-service.js';
import { getCompanyProfile } from './services/company-profile-service.js';
import { seedAgentPresets } from './services/agent-presets.js';
import { seedSlashCommands } from './services/slash-commands.js';
import { closeDb } from './store/db.js';
import { abortAll } from './services/task-abort-registry.js';
import { llmClient } from './services/llm-client.js';
import { describeBuild, getBuildInfo } from './services/build-info.js';

async function main() {
  console.log('╔═══════════════════════════════════════════╗');
  console.log('║        CORAL — 通用智能体运行时平台        ║');
  console.log('║        版本: 2.8.7                         ║');
  console.log('╚═══════════════════════════════════════════╝');
  // 进程身份（2026-12-25）：日志头一行就能对上"这个窗口里跑的是哪一版构建、是哪个进程"
  {
    const build = getBuildInfo();
    console.log(`[服务启动] 构建：${describeBuild(build)}${build.builtAt ? ` · ${build.builtAt}` : ''}；进程 ${process.pid}`);
  }

  // 数据目录启动校验（2026-12-25）：先说清"数据在哪、这个位置是怎么来的"，再决定要不要拒绝——
  // 拒绝的只有一种情况：当前目录不在任何项目里、没显式给 DATABASE_PATH、库文件还不存在（= 要悄悄新建一个空库）
  try {
    assertDataDirIsIntended();
  } catch (err) {
    console.error(`[启动失败] ${(err as Error).message}`);
    process.exit(1);
  }
  console.log(`[服务启动] ${dataDirSummary(DATA_DIR)}`);

  // 确保必要目录存在
  const skillsDir = platformConfig.skillsDir;
  const dataDir = resolve(PROJECT_ROOT, 'data');
  for (const dir of [skillsDir, dataDir]) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }

  // 启动迁移（v1.1.0：检测旧 SiliconFlow 配置 → 自动加入新 dashscope coding 并设为 active）
  ensureLlmConfigsInitialized();
  // 具名子代理预设：目录为空时播种 4 个预置专员（data/agents/）
  {
    const seeded = seedAgentPresets(dataDir);
    if (seeded > 0) console.log(`[服务启动] 已播种 ${seeded} 个具名子代理预设 → data/agents/`);
  }
  // 斜杠命令：目录为空时播种 4 条快捷指令（data/commands/）
  {
    const seeded = seedSlashCommands(dataDir);
    if (seeded > 0) console.log(`[服务启动] 已播种 ${seeded} 条斜杠命令 → data/commands/`);
  }
  // 初始化公司画像（不存在则写默认）
  getCompanyProfile();

  // 让 llm-client 拿到最新 active 配置
  const llmConfig = (await import('./services/llm-config-service.js')).getActiveLlmConfig();
  llmClient.reconfigureFromProfile(llmConfig);

  // 初始化 Skill 注册表
  const registry = new FilesystemSkillRegistry(skillsDir);
  await registry.reloadAll();

  // 启动文件监控
  const watcher = new SkillWatcher(registry, platformConfig.skillWatcherDebounceMs);
  watcher.start();

  // 初始化执行引擎
  const executor = new SkillExecutor(registry);
  const planningEngine = new PlanningEngine(registry);
  const dagScheduler = new DAGScheduler(executor, registry);
  const skillBuilderService = new SkillBuilderService(registry);

  // M1-5：Free 模式 run-engine（AgentLoop 接线到三表 + 事件总线）
  const runEngine = new RunEngine({
    mcpTools: () => mcpClient.listMcpTools(),
    llm: llmClient,
    skillRegistry: registry,
    skillExecutor: executor,
    runStore: new RunStore(),
    eventStore: new RunEventStore(),
    checkpointStore: new CheckpointStore(),
  });
  // 外部命令守卫（hooks）：配置存在则热监听变更
  runEngine.hooks.watchConfig();
  {
    const hookCfg = runEngine.hooks.listConfig();
    const entries = Object.entries(hookCfg) as Array<[string, unknown[]]>;
    if (entries.length > 0) {
      console.log(`[服务启动] 外部守卫已装载: ${entries.map(([k, v]) => `${k}×${v.length}`).join(', ')}`);
    }
  }
  // 启动收尸（REG-25）：执行管线只存在于进程内存 — 上次进程退出时还在途的 free run
  // 永远不会推进，而前端照旧把它们当"正在运行/等待中"。这里统一落为 failed/interrupted
  const interruptedFreeRuns = runEngine.reconcileInterruptedRuns();
  if (interruptedFreeRuns > 0) {
    console.log(`[服务启动] 检测到 ${interruptedFreeRuns} 个被上次退出中断的任务（已标记为中断；在原会话发送"继续"可接力）`);
  }

  // M2：Graph 模式（GraphEngine 接线：durable execution + HITL + resume）
  const graphRunService = new GraphRunService({
    skillExecutor: executor,
    skillRegistry: registry,
    runStore: new RunStore(),
    eventStore: new RunEventStore(),
    checkpointStore: new CheckpointStore(),
  });
  // M2-5：启动扫描 — 上次进程退出时仍在跑的 graph run 标记为可恢复
  const interrupted = graphRunService.markInterruptedGraphRuns();
  if (interrupted > 0) {
    console.log(`[Graph] 检测到 ${interrupted} 个中断的 graph run（可在 Workflow 页一键恢复）`);
  }

  // M3-2：MCP client — 启动即连全部 enabled 的外部 server（失败隔离：单个失败继续）
  const mcpClient = new McpClientService();
  const mcpConnected = await mcpClient.connectAll();
  if (mcpConnected > 0) {
    console.log(`[MCP] 已连接 ${mcpConnected} 个外部 server（工具已进入 agent 工具集）`);
  }

  // 创建 Fastify 应用
  // 终审 P1：forceCloseConnections — 裸 SSE 连接会让 app.close() 永久挂起
  const app = Fastify({ logger: false, bodyLimit: 8 * 1024 * 1024, forceCloseConnections: true });

  // 运行时自我标记的守卫（2026-12-17）：联网工具自己发出的写请求一律拒绝——
  // 本机管理接口没有鉴权，模型经 http_fetch 就能调到它们；守卫装在应用层，新加的写接口自动受保护
  installSelfRequestGuard(app);

  // 容忍空 JSON body（Fastify 默认对 Content-Type: application/json + 空 body 返回 415）
  // 影响所有"动作型 POST"如 commit/activate/cancel — 让它们在无 body 时也能正常通过
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body: any, done) => {
    if (body === '' || body == null) {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(body));
    } catch (err: any) {
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  // M0-6：CORS 白名单收敛（v1 为 origin: true 全放行）
  // 默认允许 Vite dev 源 + 服务自身源（同源部署/代理场景）；可用 CORS_ALLOWED_ORIGINS 追加
  const corsOrigins = [
    ...new Set([
      ...platformConfig.corsAllowedOrigins,
      `http://localhost:${platformConfig.port}`,
      `http://127.0.0.1:${platformConfig.port}`,
    ]),
  ];
  await app.register(cors, {
    origin: corsOrigins,
    credentials: true,
  });

  await app.register(websocket);

  // M4-3：web 构建产物静态托管（npx coral 单命令 — web 构建进 packages/server/public）
  const { existsSync: publicExists } = await import('fs');
  const { join: pathJoin } = await import('path');
  const publicDir = pathJoin(process.cwd(), 'public');
  if (publicExists(publicDir)) {
    const fastifyStatic = (await import('@fastify/static')).default;
    await app.register(fastifyStatic, {
      root: publicDir,
      prefix: '/',
      // REG-18 补充：index.html 禁缓存（hash 命名的 assets 可长缓存）—
      // 防浏览器拿旧 index.html 引旧 bundle，用户看到"改了没变"
      setHeaders: (res, path) => {
        if (path.endsWith('.html')) res.header('Cache-Control', 'no-cache, must-revalidate');
      },
    });
    // SPA 回退：非 /api、非 /ws 的未命中路径回 index.html（前端路由）
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api') || req.url.startsWith('/ws')) {
        reply.status(404).send({ error: 'Not Found' });
        return;
      }
      reply.sendFile('index.html');
    });
    console.log(`[静态] 已托管 Web 构建产物: ${publicDir}`);
  }

  // 全部 API 路由统一在这里注册（清单与分级由 api/__tests__/route-registry.test.ts 守着）
  // M3-5：触发器 — fire 即创建 run（free/graph 均可），60s 调度循环
  const triggerService = new TriggerService();
  triggerService.bind({
    startRun: async (action, _vars) => {
      if (action.mode === 'graph') {
        const { parseAndValidateGraphYaml } = await import('./kernel/graph/dsl.js');
        const parsed = parseAndValidateGraphYaml(action.graph ?? '');
        if (!parsed.ok) throw new Error(`graph 校验失败: ${parsed.issues.map(i => i.message).join('; ')}`);
        return graphRunService.startGraphRun({
          goal: action.goal,
          graph: parsed.graph!,
          workspaceId: action.workspaceId,
        });
      }
      // 持久 inbox 语义：触发器带 sessionId 时不开新对话，续写既有会话（checkpoint 续接）。
      // unattended：定时/触发任务现场没有人 — 不反问、不等人点审批（REG-26）
      return runEngine.startRun({
        goal: action.goal,
        workspaceId: action.workspaceId,
        unattended: true,
        ...(action.sessionId ? { sessionId: action.sessionId, continueSession: true } : {}),
      });
    },
    // 防重叠：上一轮的 run 还活着（含等审批、等回答）就跳过这一次
    isRunActive: runId => runEngine.isRunActive(runId) || graphRunService.isRunActive(runId),
    // 续写同一会话的触发器不并发：会话里已有任务在跑（别的触发器 / 用户发起的）就跳过这一次
    isSessionActive: sessionId => runEngine.hasActiveRunInSession(sessionId),
    // 单轮时限到期：按取消收尾，结束原因与取消事件里都标明是时限（图运行与普通运行各走各的取消入口）
    cancelRun: (runId, reason) => {
      const opts = { endReason: 'time_limit', eventReason: reason, note: '超过触发器设定的单轮时限' };
      return runEngine.store.get(runId)?.mode === 'graph'
        ? graphRunService.cancelGraphRun(runId, opts).cancelled
        : runEngine.cancelRun(runId, opts).cancelled;
    },
  });
  triggerService.startLoop();

  registerApiRoutes(app, {
    registry,
    executor,
    planningEngine,
    dagScheduler,
    skillBuilderService,
    runEngine,
    graphRunService,
    mcpClient,
    llmClient,
    triggerService,
  });

  // WebSocket 事件推送。
  // Origin 校验在握手之前（路由级 preValidation — REG-31）：CORS 白名单管不到 WebSocket，
  // 浏览器会替任意网页发起跨站连接；事件通道推送全部 run 事件，不校验 = 任何打开着的网页都能旁听。
  // 白名单与 HTTP 的 CORS 共用一份（页面自己的源已在其中）。
  const wsOriginGuard = makeWsOriginGuard(
    () => corsOrigins,
    reason => console.warn(`[WebSocket] 已拒绝连接: ${reason}`),
  );
  app.get('/ws/events', { websocket: true, preValidation: wsOriginGuard }, (socket, request) => {
    console.log('[WebSocket] 客户端已连接');

    const tasksOnly = (request.query as { scope?: string }).scope === 'tasks';
    const sender = (event: any) => {
      try {
        const message = wsMessage(event, tasksOnly);
        if (message) socket.send(message);
      } catch { /* 连接已关闭 */ }
    };

    eventBus.addWsClient(sender);

    socket.on('message', (msg: any) => {
      try {
        const data = JSON.parse(msg.toString());
        if (data.type === 'subscribe' && data.taskId) {
          console.log(`[WebSocket] 客户端订阅任务: ${data.taskId}`);
        }
      } catch { /* 忽略无效消息 */ }
    });

    socket.on('close', () => {
      eventBus.removeWsClient(sender);
      console.log('[WebSocket] 客户端已断开');
    });
  });

  try {
    const address = await app.listen({
      port: platformConfig.port,
      host: platformConfig.host,
    });
    console.log(`\n[服务启动] CORAL 后端服务已启动: ${address}`);
    console.log(`[服务启动] API 文档: http://localhost:${platformConfig.port}/api/health`);
    console.log(`[服务启动] Skill 目录: ${skillsDir}`);
    console.log(`[服务启动] 已注册 Skills: ${registry.listAll().length} 个`);
    console.log(`[服务启动] LLM 模型: ${llmClient.getCurrentConfig().model}`);
    console.log(`[服务启动] LLM Endpoint: ${llmClient.getCurrentConfig().baseUrl}`);
    if (platformConfig.demoMode) {
      console.warn('[演示模式] --demo 已启用：所有 LLM 调用返回模拟数据（结果带 mock: true 标记），不代表真实模型输出');
    }
  } catch (err) {
    console.error('[启动失败]', err);
    process.exit(1);
  }

  const shutdown = async () => {
    console.log('\n[关闭中] 正在保存数据...');
    // P1-2：先中止全部在跑任务 — 否则 Ctrl+C 会留下还在执行的脚本孤儿进程
    const aborted = abortAll();
    if (aborted > 0) {
      console.log(`[关闭中] 已中止 ${aborted} 个在跑任务（脚本子进程按进程树强杀）`);
      await new Promise(resolve => setTimeout(resolve, 200)); // 给强杀与事件落库留出时间
    }
    // 宽限后仍在途的 run（含还在等审批/反问的）直接落为中断（REG-25）— 不留给下次启动当僵尸
    const stranded = runEngine.reconcileInterruptedRuns();
    if (stranded > 0) console.log(`[关闭中] ${stranded} 个任务未及收尾，已标记为中断`);
    watcher.stop();
    await app.close();
    // SQLite WAL 下写即持久；close 放在 app.close 之后，避免关闭期间事件写入失败
    closeDb();
    console.log('[已关闭] CORAL 平台已停止');
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch(err => {
  console.error('[致命错误]', err);
  process.exit(1);
});
