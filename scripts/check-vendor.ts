/**
 * 雙層 vendored 檢查：
 *  1. 本地完整性 —— 檔案 sha256 須與 MANIFEST 相符（擋手改 vendored 檔），且 MANIFEST 的
 *     upstreamCommit 是 40 字元小寫十六進位提交雜湊，永遠執行。
 *  2. 上游漂移 —— 抓 upstreamCommit 提交的上游原檔比對；本機取不到時警告跳過，CI 環境則失敗。
 * 本檢查只讀不寫；MANIFEST 由 pnpm vendor:sync 產生。
 */
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchVendorText, formatRemoteFailures, type RemoteFailure } from './vendor-remote';
import { sha256, type VendorManifest as Manifest } from './vendor-manifest';
import { UPSTREAM_COMMIT_PATTERN } from './vendor-upstream-revision';

const here = dirname(fileURLToPath(import.meta.url));
const defaultVendorDir = join(here, '..', 'core', 'protocol', 'vendor');

export interface VendorOptions {
  readonly localOnly: boolean;
}

export function parseVendorOptions(argv: readonly string[]): VendorOptions {
  return {
    localOnly: argv.includes('--local-only'),
  };
}

export function shouldCheckUpstream(options: VendorOptions): boolean {
  return !options.localOnly;
}

export async function runVendorCheck(
  argv: readonly string[],
  fetchFn: typeof fetch = fetch,
  vendorDir: string = defaultVendorDir,
): Promise<number> {
  const options = parseVendorOptions(argv);
  const manifestPath = join(vendorDir, 'MANIFEST.json');
  const manifest: Manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const isCi = process.env['CI'] === 'true';
  const failures: string[] = [];
  const remoteFailures: RemoteFailure[] = [];
  const upstreamCommit =
    typeof manifest.upstreamCommit === 'string' &&
    UPSTREAM_COMMIT_PATTERN.test(manifest.upstreamCommit)
      ? manifest.upstreamCommit
      : undefined;
  if (upstreamCommit === undefined) {
    failures.push(
      'vendored MANIFEST 的 upstreamCommit 必須是 40 字元小寫十六進位提交雜湊（由 pnpm vendor:sync 寫入）',
    );
  }

  for (const entry of manifest.files) {
    if (entry.kind === 'shim') continue;
    const local = await readFile(join(vendorDir, entry.local), 'utf8');
    const localHash = sha256(local);

    if (entry.sha256 !== localHash) {
      failures.push(`本地完整性失敗：${entry.local}（vendored 檔不得手改）`);
      continue;
    }

    if (!shouldCheckUpstream(options) || upstreamCommit === undefined) continue;
    const rawUrl = `https://raw.githubusercontent.com/${manifest.upstreamRepo.replace('https://github.com/', '')}/${upstreamCommit}/${entry.upstream}`;
    const remote = await fetchVendorText(fetchFn, rawUrl);
    if (!remote.ok) {
      remoteFailures.push(remote.failure);
      continue;
    }
    if (sha256(remote.text) !== localHash)
      failures.push(`上游漂移：${entry.local} 與 ${entry.upstream} 不一致`);
  }

  if (remoteFailures.length > 0) {
    const message = `${remoteFailures.length} 個檔案無法取得上游原檔\n${formatRemoteFailures(remoteFailures)}`;
    if (isCi) failures.push(`${message}\n（CI 環境視為失敗）`);
    else console.warn(`警告：${message}\n已跳過上游比對`);
  }

  if (failures.length > 0) {
    for (const line of failures) console.error(line);
    return 1;
  }
  console.log('vendored 檢查通過');
  return 0;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exitCode = await runVendorCheck(process.argv.slice(2));
}
