import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseVendorOptions, runVendorCheck, shouldCheckUpstream } from './check-vendor';

const UPSTREAM_COMMIT = '0123456789abcdef0123456789abcdef01234567';
const scratchDirs: string[] = [];

async function vendorFixture(upstreamCommit: string | null = UPSTREAM_COMMIT) {
  const vendorDir = join(tmpdir(), `open4wd-signaling-check-${randomUUID()}`);
  scratchDirs.push(vendorDir);
  await mkdir(join(vendorDir, 'signaling-service'), { recursive: true });
  const bytes = 'vendored bytes\n';
  await writeFile(join(vendorDir, 'signaling-service', 'wire.ts'), bytes);
  await writeFile(
    join(vendorDir, 'MANIFEST.json'),
    JSON.stringify({
      upstreamRepo: 'https://github.com/xjustloveux/open-4wd',
      ...(upstreamCommit === null ? {} : { upstreamCommit }),
      upstreamSrcRoot: 'src/',
      files: [
        {
          kind: 'vendored',
          local: 'signaling-service/wire.ts',
          upstream: 'src/signaling-service/wire.ts',
          sha256: createHash('sha256').update(bytes).digest('hex'),
        },
      ],
    }),
  );
  return vendorDir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(scratchDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('vendored checker mode', () => {
  it('local-only mode disables every upstream request', () => {
    const options = parseVendorOptions(['--local-only']);
    expect(options).toEqual({ localOnly: true });
    expect(shouldCheckUpstream(options)).toBe(false);
  });

  it('default CI mode continues checking upstream drift', () => {
    const options = parseVendorOptions([]);
    expect(options).toEqual({ localOnly: false });
    expect(shouldCheckUpstream(options)).toBe(true);
  });

  it('an extra --write argument still checks and leaves MANIFEST and vendored files unchanged', async () => {
    const vendorDir = await vendorFixture();
    await writeFile(join(vendorDir, 'signaling-service', 'wire.ts'), 'hand edited\n');
    const beforeManifest = await readFile(join(vendorDir, 'MANIFEST.json'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(
      runVendorCheck(['--write', '--local-only'], vi.fn() as typeof fetch, vendorDir),
    ).resolves.toBe(1);

    expect(error.mock.calls.flat().join('\n')).toContain('本地完整性失敗');
    expect(await readFile(join(vendorDir, 'MANIFEST.json'))).toEqual(beforeManifest);
    expect(await readFile(join(vendorDir, 'signaling-service', 'wire.ts'), 'utf8')).toBe(
      'hand edited\n',
    );
  });

  it('CI reports HTTP status and URL without reading or printing the response body', async () => {
    vi.stubEnv('CI', 'true');
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const text = vi.fn(async () => 'PRIVATE_RESPONSE_BODY');
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      return { ok: false, status: 404, statusText: 'Not Found', url, text } as unknown as Response;
    });

    await expect(runVendorCheck([], fetchFn as typeof fetch, await vendorFixture())).resolves.toBe(
      1,
    );

    const output = error.mock.calls.flat().join('\n');
    expect(output).toContain('HTTP 404');
    expect(output).toContain('raw.githubusercontent.com');
    expect(output).not.toContain('PRIVATE_RESPONSE_BODY');
    expect(text).not.toHaveBeenCalled();
  });

  it('non-CI reports safe network code and skips remote failures without leaking messages', async () => {
    vi.stubEnv('CI', 'false');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fetchFn = vi.fn(async () => {
      throw Object.assign(new TypeError('dns SECRET_AUTHORIZATION'), { code: 'ENOTFOUND' });
    });

    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await expect(runVendorCheck([], fetchFn as typeof fetch, await vendorFixture())).resolves.toBe(
      0,
    );

    const output = warn.mock.calls.flat().join('\n');
    expect(output).toContain('ENOTFOUND');
    expect(output).not.toContain('SECRET_AUTHORIZATION');
  });

  it('local-only mode performs zero upstream requests', async () => {
    const fetchFn = vi.fn();

    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await expect(
      runVendorCheck(['--local-only'], fetchFn as typeof fetch, await vendorFixture()),
    ).resolves.toBe(0);

    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('vendored checker upstream commit', () => {
  it.each([
    ['missing', null],
    ['a branch name', 'master'],
    ['uppercase hex', UPSTREAM_COMMIT.toUpperCase()],
    ['39 characters', UPSTREAM_COMMIT.slice(0, 39)],
  ])('local-only fails when upstreamCommit is %s', async (_label, upstreamCommit) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(
      runVendorCheck(
        ['--local-only'],
        vi.fn() as typeof fetch,
        await vendorFixture(upstreamCommit),
      ),
    ).resolves.toBe(1);
    expect(error.mock.calls.flat().join('\n')).toContain('upstreamCommit');
  });

  it('remote mode fetches every vendored file at the recorded upstream commit', async () => {
    vi.stubEnv('CI', 'true');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const fetchFn = vi.fn<typeof fetch>(
      async () => new Response('vendored bytes\n', { status: 200 }),
    );

    await expect(runVendorCheck([], fetchFn as typeof fetch, await vendorFixture())).resolves.toBe(
      0,
    );

    expect(fetchFn.mock.calls.map(([url]) => String(url))).toEqual([
      `https://raw.githubusercontent.com/xjustloveux/open-4wd/${UPSTREAM_COMMIT}/src/signaling-service/wire.ts`,
    ]);
  });

  it('remote mode makes zero upstream requests when upstreamCommit is invalid', async () => {
    vi.stubEnv('CI', 'true');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fetchFn = vi.fn();

    await expect(
      runVendorCheck([], fetchFn as typeof fetch, await vendorFixture('master')),
    ).resolves.toBe(1);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
