import type { FastifyInstance } from 'fastify';
import type { FilesystemSkillRegistry } from '../skill-runtime/filesystem-registry.js';
import type { SkillExecutor } from '../skill-runtime/skill-executor.js';
import type { PlanningEngine } from '../planning/planning-engine.js';
import type { DAGScheduler } from '../scheduler/dag-scheduler.js';
import type { SkillBuilderService } from '../services/skill-builder-service.js';
import type { RunEngine } from '../kernel/run-engine.js';
import type { GraphRunService } from '../services/graph-run-service.js';
import type { McpClientService } from '../services/mcp-client-service.js';
import type { TriggerService } from '../services/trigger-service.js';
import type { LLMClient } from '../services/llm-client.js';
import { registerTaskRoutes } from './task.routes.js';
import { registerSkillRoutes } from './skill.routes.js';
import { registerEventRoutes } from './event.routes.js';
import { registerSystemRoutes } from './system.routes.js';
import { registerSkillBuilderRoutes } from './skill-builder.routes.js';
import { registerSkillImportRoutes } from './skill-import.routes.js';
import { registerCompanyProfileRoutes } from './company-profile.routes.js';
import { registerUserProfileRoutes } from './company-profile.routes.js';
import { registerRunRoutes } from './run.routes.js';
import { registerRetiredRoutes, assertRetiredRoutesConsistent } from './route-registry.js';
import { registerOpsRoutes } from './ops.routes.js';
import { registerHooksRoutes } from './hooks.routes.js';
import { registerEvolutionRoutes } from './evolution.routes.js';
import { registerMcpRoutes } from './mcp.routes.js';
import { registerTriggerRoutes } from './trigger.routes.js';
import { registerWorkspaceRoutes } from './workspace.routes.js';
import { registerWorkspaceFileRoutes } from './workspace-file.routes.js';
import { registerMemoryRoutes } from './memory.routes.js';
import { registerRunExportRoutes } from './run-export.routes.js';

export interface ApiDeps {
  registry: FilesystemSkillRegistry;
  executor: SkillExecutor;
  planningEngine: PlanningEngine;
  dagScheduler: DAGScheduler;
  skillBuilderService: SkillBuilderService;
  runEngine: RunEngine;
  graphRunService: GraphRunService;
  mcpClient: McpClientService;
  llmClient: LLMClient;
  triggerService: TriggerService;
}

/**
 * 全部 API 路由的注册入口（只此一处）。
 * 服务启动（index.ts）和"路由清单与分级"测试（api/__tests__/route-registry.test.ts）都走这里——
 * 新加路由只要在这里注册，测试就能看到它，并要求在 route-registry.ts 里登记分级。
 * 注册顺序与逐个注册时保持一致（同前缀的路由按声明先后匹配）。
 */
export function registerApiRoutes(app: FastifyInstance, deps: ApiDeps): void {
  registerTaskRoutes(app, deps.planningEngine, deps.dagScheduler, deps.runEngine);
  // 技能的采纳记录存在进化服务那里；版本历史接口要一并返回（按请求时才去取）
  registerSkillRoutes(app, deps.registry, deps.executor, {
    listAdoptions: name => deps.runEngine.evolutionService.listAdoptions(name),
  });
  registerEventRoutes(app);
  registerSystemRoutes(app, deps.registry);
  registerSkillBuilderRoutes(app, deps.skillBuilderService);
  registerSkillImportRoutes(app, deps.registry);
  registerCompanyProfileRoutes(app);
  registerUserProfileRoutes(app);
  registerRunRoutes(app, deps.runEngine, deps.graphRunService);
  registerOpsRoutes(app, deps.runEngine, deps.llmClient);
  registerHooksRoutes(app, deps.runEngine.hooks);
  registerEvolutionRoutes(app, deps.runEngine.evolutionService);
  registerMcpRoutes(app, deps.mcpClient);
  registerTriggerRoutes(app, deps.triggerService);
  registerWorkspaceRoutes(app);
  registerWorkspaceFileRoutes(app);
  registerMemoryRoutes(app, {
    getSearch: () => deps.runEngine.searchStore,
    getEvolution: () => deps.runEngine.evolutionService,
  });
  registerRunExportRoutes(app, deps.runEngine);
  // 退役的接口（B10）：先核对清单与登记表一致（对不上就启动失败），再挂上去——最后挂，它们占着老路径
  assertRetiredRoutesConsistent();
  registerRetiredRoutes(app);
}
