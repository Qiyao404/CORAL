import { inflateRawSync } from 'zlib';

/** 极简 zip 读取（只认本地文件头、无数据描述符）：用来拆开生成的 .docx / .xlsx 看部件，不引入依赖 */
export function readZipEntries(buf: Buffer): Record<string, Buffer> {
  const out: Record<string, Buffer> = {};
  let off = 0;
  while (off + 30 <= buf.length && buf.readUInt32LE(off) === 0x04034b50) {
    const method = buf.readUInt16LE(off + 8);
    const csize = buf.readUInt32LE(off + 18);
    const nlen = buf.readUInt16LE(off + 26);
    const elen = buf.readUInt16LE(off + 28);
    const name = buf.subarray(off + 30, off + 30 + nlen).toString('utf-8');
    const dataStart = off + 30 + nlen + elen;
    const data = buf.subarray(dataStart, dataStart + csize);
    out[name] = method === 0 ? data : inflateRawSync(data);
    off = dataStart + csize;
  }
  return out;
}
