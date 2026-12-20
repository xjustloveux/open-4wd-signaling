import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { syncVendor } from './vendor-sync';
import type { GitRunner } from './vendor-upstream-revision';

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
const UPSTREAM_COMMIT = '0123456789abcdef0123456789abcdef01234567';

interface GitCall {
  readonly args: readonly string[];
  readonly cwd: string;
}

interface FakeGitOptions {
  readonly status?: string;
  readonly head?: string;
  /** 提交內的 blob；未列出的路徑取呼叫當下的工作區檔。鍵是 `cat-file` 收到的路徑（含 `./`）。 */
  readonly blobs?: Readonly<Record<string, string>>;
  /** 每次 `cat-file` 之前執行。 */
  readonly beforeCatFile?: () => Promise<void>;
  /** 收到這個子命令時拋錯。 */
  readonly failOn?: string;
}

function fakeGit(options: FakeGitOptions = {}) {
  const calls: GitCall[] = [];
  const git: GitRunner = async (args, cwd) => {
    calls.push({ args, cwd });
    if (args[0] === options.failOn) throw new Error(`git ${args[0]} failed`);
    if (args[0] === 'status') return Buffer.from(options.status ?? '');
    if (args[0] === 'rev-parse') return Buffer.from(options.head ?? `${UPSTREAM_COMMIT}\n`);
    await options.beforeCatFile?.();
    const path = args[2]!.slice(args[2]!.indexOf(':') + 1);
    const blob = options.blobs?.[path];
    return blob === undefined ? readFile(join(cwd, path)) : Buffer.from(blob);
  };
  return { git, calls };
}

async function vendorSnapshot(vendorRoot: string) {
  return Promise.all(
    ['MANIFEST.json', 'signaling-service/first.ts', 'signaling-service/second.ts'].map((path) =>
      readFile(join(vendorRoot, path)),
    ),
  );
}

async function fixture() {
  const root = join(tmpdir(), `open4wd-signaling-vendor-${randomUUID()}`);
  const repoRoot = join(root, 'signaling');
  const upstreamRoot = join(root, 'main-src');
  const vendorRoot = join(repoRoot, 'core', 'protocol', 'vendor');
  const manifestPath = join(vendorRoot, 'MANIFEST.json');
  await mkdir(join(vendorRoot, 'signaling-service'), { recursive: true });
  await mkdir(join(upstreamRoot, 'signaling-service'), { recursive: true });
  const manifest = {
    upstreamRepo: 'https://github.com/xjustloveux/open-4wd',
    upstreamBranch: 'master',
    upstreamSrcRoot: 'src/',
    files: [
      {
        kind: 'vendored',
        local: 'signaling-service/first.ts',
        upstream: 'src/signaling-service/first.ts',
        sha256: sha256('old first'),
      },
      {
        kind: 'vendored',
        local: 'signaling-service/second.ts',
        upstream: 'src/signaling-service/second.ts',
        sha256: sha256('old second'),
      },
      {
        kind: 'shim',
        local: 'signaling-service/local-shim.ts',
        upstream: null,
        sha256: null,
      },
    ],
  } as const;
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(join(vendorRoot, 'signaling-service', 'first.ts'), 'old first');
  await writeFile(join(vendorRoot, 'signaling-service', 'second.ts'), 'old second');
  await writeFile(join(vendorRoot, 'signaling-service', 'local-shim.ts'), 'local shim');
  return { repoRoot, upstreamRoot, vendorRoot, manifestPath, git: fakeGit().git };
}

async function writeCleanUpstream(upstreamRoot: string) {
  await writeFile(join(upstreamRoot, 'signaling-service', 'first.ts'), 'new first\n');
  await writeFile(join(upstreamRoot, 'signaling-service', 'second.ts'), 'new second\n');
}

describe('signaling vendor sync', () => {
  it('rejects an undeclared relative import before mutating targets or MANIFEST', async () => {
    const paths = await fixture();
    await writeFile(
      join(paths.upstreamRoot, 'signaling-service', 'first.ts'),
      "import './undeclared';\nexport const first = true;\n",
    );
    await writeFile(join(paths.upstreamRoot, 'signaling-service', 'second.ts'), 'new second\n');
    const beforeManifest = await readFile(paths.manifestPath);
    const beforeFirst = await readFile(join(paths.vendorRoot, 'signaling-service', 'first.ts'));

    let cause: unknown;
    try {
      await syncVendor(paths);
    } catch (error) {
      cause = error;
    }

    expect(await readFile(paths.manifestPath)).toEqual(beforeManifest);
    expect(await readFile(join(paths.vendorRoot, 'signaling-service', 'first.ts'))).toEqual(
      beforeFirst,
    );
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error).message).toMatch(
      /匯入閉包缺檔.*signaling-service[/\\]first\.ts.*\.\/undeclared/,
    );
  });

  it('preflights every vendored source before mutating targets or MANIFEST', async () => {
    const paths = await fixture();
    await writeFile(join(paths.upstreamRoot, 'signaling-service', 'first.ts'), 'new first');
    const beforeManifest = await readFile(paths.manifestPath);
    const beforeFirst = await readFile(join(paths.vendorRoot, 'signaling-service', 'first.ts'));

    await expect(syncVendor(paths)).rejects.toThrow(/閉包缺檔.*second\.ts/);

    expect(await readFile(paths.manifestPath)).toEqual(beforeManifest);
    expect(await readFile(join(paths.vendorRoot, 'signaling-service', 'first.ts'))).toEqual(
      beforeFirst,
    );
  });

  it('copies exact vendored bytes, updates their hashes, and leaves shims untouched', async () => {
    const paths = await fixture();
    await writeFile(
      join(paths.upstreamRoot, 'signaling-service', 'first.ts'),
      "import './second';\r\nnew first\r\n",
    );
    await writeFile(join(paths.upstreamRoot, 'signaling-service', 'second.ts'), 'new second\n');
    const beforeShim = await readFile(join(paths.vendorRoot, 'signaling-service', 'local-shim.ts'));

    await expect(syncVendor(paths)).resolves.toMatchObject({ copied: 2 });

    const first = await readFile(join(paths.vendorRoot, 'signaling-service', 'first.ts'));
    const second = await readFile(join(paths.vendorRoot, 'signaling-service', 'second.ts'));
    const manifest = JSON.parse(await readFile(paths.manifestPath, 'utf8'));
    expect(first).toEqual(Buffer.from("import './second';\r\nnew first\r\n"));
    expect(second).toEqual(Buffer.from('new second\n'));
    expect(manifest.files[0].sha256).toBe(sha256(first));
    expect(manifest.files[1].sha256).toBe(sha256(second));
    expect(manifest.files[2]).toEqual({
      kind: 'shim',
      local: 'signaling-service/local-shim.ts',
      upstream: null,
      sha256: null,
    });
    expect(await readFile(join(paths.vendorRoot, 'signaling-service', 'local-shim.ts'))).toEqual(
      beforeShim,
    );
  });
});

describe('signaling vendor sync upstream commit', () => {
  it('records the upstream HEAD commit in MANIFEST and drops the upstreamBranch field', async () => {
    const paths = await fixture();
    await writeCleanUpstream(paths.upstreamRoot);
    expect(JSON.parse(await readFile(paths.manifestPath, 'utf8'))).toHaveProperty('upstreamBranch');

    await syncVendor(paths);

    const manifest = JSON.parse(await readFile(paths.manifestPath, 'utf8'));
    expect(manifest).not.toHaveProperty('upstreamBranch');
    expect(Object.keys(manifest)).toEqual([
      'upstreamRepo',
      'upstreamCommit',
      'upstreamSrcRoot',
      'files',
    ]);
    expect(manifest.upstreamCommit).toBe(UPSTREAM_COMMIT);
  });

  it('asks git for the status of every vendored upstream file, excluding shims', async () => {
    const paths = await fixture();
    await writeCleanUpstream(paths.upstreamRoot);
    const { git, calls } = fakeGit();

    await syncVendor({ ...paths, git });

    const status = calls.find((call) => call.args[0] === 'status');
    expect(status?.cwd).toBe(paths.upstreamRoot);
    expect(status?.args.slice(status.args.indexOf('--') + 1)).toEqual([
      'signaling-service/first.ts',
      'signaling-service/second.ts',
    ]);
  });

  it('rejects uncommitted upstream content before mutating targets or MANIFEST', async () => {
    const paths = await fixture();
    await writeCleanUpstream(paths.upstreamRoot);
    const before = await vendorSnapshot(paths.vendorRoot);

    await expect(
      syncVendor({
        ...paths,
        git: fakeGit({ status: '?? src/signaling-service/second.ts\n' }).git,
      }),
    ).rejects.toThrow('src/signaling-service/second.ts');

    expect(await vendorSnapshot(paths.vendorRoot)).toEqual(before);
  });

  it('copies blobs of the recorded commit even when the working tree changes during the read', async () => {
    const paths = await fixture();
    await writeCleanUpstream(paths.upstreamRoot);
    const { git } = fakeGit({
      blobs: {
        './signaling-service/first.ts': 'committed first\n',
        './signaling-service/second.ts': 'committed second\n',
      },
      beforeCatFile: async () => {
        for (const name of ['first.ts', 'second.ts'])
          await writeFile(join(paths.upstreamRoot, 'signaling-service', name), 'working edit\n');
      },
    });

    await syncVendor({ ...paths, git });

    const first = await readFile(join(paths.vendorRoot, 'signaling-service', 'first.ts'), 'utf8');
    const second = await readFile(join(paths.vendorRoot, 'signaling-service', 'second.ts'), 'utf8');
    expect([first, second]).toEqual(['committed first\n', 'committed second\n']);
    const manifest = JSON.parse(await readFile(paths.manifestPath, 'utf8'));
    expect(manifest.files[0].sha256).toBe(sha256('committed first\n'));
    expect(manifest.files[1].sha256).toBe(sha256('committed second\n'));
  });

  it.each([['status'], ['rev-parse'], ['cat-file']])(
    'stops without writing any file when git %s fails',
    async (failOn) => {
      const paths = await fixture();
      await writeCleanUpstream(paths.upstreamRoot);
      const before = await vendorSnapshot(paths.vendorRoot);

      await expect(syncVendor({ ...paths, git: fakeGit({ failOn }).git })).rejects.toThrow();
      expect(await vendorSnapshot(paths.vendorRoot)).toEqual(before);
    },
  );
});
