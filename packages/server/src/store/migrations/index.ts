import type { Migration } from '../migrate.js';
import m001 from './001-init.js';
import m002 from './002-run-session.js';
import m003 from './003-run-workspace.js';
import m004 from './004-triggers.js';
import m005 from './005-session-search.js';
import m006 from './006-checkpoint-dedup.js';
import m007 from './007-llm-profile-extra.js';
import m008 from './008-trigger-guards.js';
import m009 from './009-llm-pricing.js';
import m010 from './010-event-seq-unique.js';
import m011 from './011-webhook-guards.js';
import m012 from './012-run-requests.js';

/** 全部迁移 — 按版本号升序由 migrate() 应用；新迁移只允许追加，禁止修改已发布版本 */
export const MIGRATIONS: Migration[] = [m001, m002, m003, m004, m005, m006, m007, m008, m009, m010, m011, m012];
