import { createHash } from 'node:crypto';

export interface VendorEntry {
  kind: 'vendored' | 'shim';
  local: string;
  upstream: string | null;
  sha256: string | null;
}

export interface VendorManifest {
  upstreamRepo: string;
  /** 同步來源的主 repo 提交雜湊；同步寫入的 vendored 檔取自該提交內同路徑的 blob。 */
  upstreamCommit: string;
  upstreamSrcRoot: string;
  files: VendorEntry[];
}

export function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}
