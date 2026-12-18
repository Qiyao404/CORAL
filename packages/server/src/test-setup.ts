import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setAddressResolver, type AddressResolver } from './security/address-resolver.js';

/**
 * 服务端单测的统一前置（vitest setupFiles）。做两件事，都是为了"测试不碰真实数据、不碰真实网络"。
 *
 * 一、域名解析换成桩。出站目的地检查会对主机名做一次解析（看解析结果是不是本机 / 内网地址）；
 *     单测不碰真实 DNS——离线、慢、结果因机器而异。统一换成"都解析到公网地址"的桩；
 *     要验证"域名解析到本机也被拒"的测试自己传解析器，测完恢复成这个桩。
 *     （93.184.216.34 只是 example.com 曾用过的公网地址，取它没有别的意思）
 *
 * 二、数据目录兜底。没自己设 DATABASE_PATH / MEMORY_DIR 的测试，落到一次性临时目录，
 *     而不是真实数据目录（平台默认是 <仓库根>/data/）。自己设了的测试不受影响——
 *     它们在文件开头设置环境变量，会覆盖这里的默认值。
 *
 * 注意：这个文件只能 import 不依赖平台配置的模块（address-resolver.ts 就是为此单独拆出来的）。
 * config 在 import 时读环境变量，而测试都是"先设环境变量、再动态 import 业务模块"；前置文件
 * 必须在那之前把默认值准备好，且不能自己把 config 加载了。
 */

const PERMISSIVE_ADDRESS = '93.184.216.34';
export const PERMISSIVE_RESOLVER: AddressResolver = async () => [{ address: PERMISSIVE_ADDRESS, family: 4 }];
setAddressResolver(PERMISSIVE_RESOLVER);

// 目录名带上本进程的进程号：统一收尾（test-teardown.ts）据此判断"建它的进程还在不在"，不在了就删。
// （2026-12-17：第一版只建不删，每个测试文件留一个目录，一个上午就攒了一千多个；
//   工作进程是被运行器直接结束的，进程内的退出钩子不会执行——实测过）
const scratch = mkdtempSync(join(tmpdir(), `coral-test-scratch-${process.pid}-`));
process.env.DATABASE_PATH = process.env.DATABASE_PATH || join(scratch, 'coral.db');
process.env.MEMORY_DIR = process.env.MEMORY_DIR || join(scratch, 'memory');
