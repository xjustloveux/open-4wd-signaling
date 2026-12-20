import type { DurableObjectStorage } from './env';

interface LatestExpiryRow extends Record<string, unknown> {
  latest: number | null;
}

/** 回傳指定資料表 expires_at 欄的最大值；所有資料表都沒有列時回傳空值。 */
export function latestExpiry(
  storage: DurableObjectStorage,
  tables: readonly string[],
): number | null {
  const union = tables.map((table) => `SELECT expires_at FROM ${table}`).join(' UNION ALL ');
  const row = storage.sql
    .exec<LatestExpiryRow>(`SELECT MAX(expires_at) AS latest FROM (${union})`)
    .toArray()[0];
  return row?.latest ?? null;
}

/**
 * 排程儲存收尾 alarm：指定資料表有列時排在最晚 expires_at 之後 1 毫秒與 now 兩者中較晚的一個，
 * 沒有列時排在 now。
 */
export function scheduleStorageCleanup(
  storage: DurableObjectStorage,
  tables: readonly string[],
  now: number,
): void {
  const latest = latestExpiry(storage, tables);
  void storage.setAlarm(latest === null ? now : Math.max(now, latest + 1));
}

/**
 * 儲存收尾 alarm 的處理：刪除 expires_at 早於 now 的列；還有列時重排收尾 alarm 並回傳 false，
 * 沒有列時在同一段同步程式內依序發出取消 alarm 與清空整個物件儲存，等兩者完成後回傳 true。
 */
export async function clearStorageWhenExpired(
  storage: DurableObjectStorage,
  tables: readonly string[],
  now: number,
): Promise<boolean> {
  storage.transactionSync(() => {
    for (const table of tables) storage.sql.exec(`DELETE FROM ${table} WHERE expires_at < ?`, now);
  });
  if (latestExpiry(storage, tables) !== null) {
    scheduleStorageCleanup(storage, tables, now);
    return false;
  }
  await Promise.all([storage.deleteAlarm(), storage.deleteAll()]);
  return true;
}
