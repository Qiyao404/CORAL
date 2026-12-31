import type { Migration } from '../migrate.js';

// 只存请求摘要。编号随任务删除，旧任务和没有编号的请求不增加记录。
export default {
  version: 12,
  name: 'run-requests',
  statements: [
    `CREATE TABLE run_requests (
      request_key TEXT PRIMARY KEY NOT NULL,
      body_hash TEXT NOT NULL,
      run_id TEXT NOT NULL UNIQUE REFERENCES runs(id) ON DELETE CASCADE
    )`,
  ],
} satisfies Migration;
