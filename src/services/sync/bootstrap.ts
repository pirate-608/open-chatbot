import { setBackend } from '../storage/backend.js'
import { idbStorage } from '../storage/idb.js'
import * as idb from '../chat/db.js'
import {
  MESSAGE_BUCKET_COUNT,
  SESSIONS,
  messageBucket,
  messageCollection,
  messageToData,
  sessionToData,
} from './codec.js'
import { SyncEngine } from './engine.js'
import { createGitStorage } from './git-storage.js'
import { setSyncStatus, useSyncConfig } from './settings.js'

let started = false
let engine: SyncEngine | null = null

/**
 * 启动时选择存储后端：配置了 GitHub 且令牌可用 → 同步后端；否则本地 IndexedDB。
 * 同步初始化失败时静默回退本地，保证 chatbot 始终可用。幂等。
 */
export const initStorage = async (): Promise<void> => {
  if (started) {
    return
  }
  started = true

  const config = useSyncConfig.getState()
  if (!config.enabled || !config.token || !config.owner || !config.repo) {
    setBackend(idbStorage)
    return
  }

  try {
    engine = new SyncEngine({
      owner: config.owner,
      repo: config.repo,
      branch: config.branch,
      onStatus: setSyncStatus,
    })
    await engine.init(config.token, [
      SESSIONS,
      ...Array.from({ length: MESSAGE_BUCKET_COUNT }, (_, index) => messageBucket(index)),
    ])
    await engine.pull()
    engine.startAutoSync(60_000)
    setBackend(createGitStorage(engine))
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        engine?.sync().catch((error: unknown) => {
          // eslint-disable-next-line no-console
          console.error('[sync] foreground sync failed', error)
        })
      }
    })
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('[sync] init failed, falling back to local storage', error)
    engine = null
    setSyncStatus(null)
    setBackend(idbStorage)
  }
}

/** 手动触发一次同步（供设置界面「立即同步」按钮）。 */
export const syncNow = () => engine?.sync()

/** 清空本地同步缓存并重载：重载后全量重拉远端，用于修复本地缓存损坏/乱码。 */
export const resetSync = async (): Promise<void> => {
  if (!engine) {
    return
  }
  await engine.reset()
  location.reload()
}

/** 从本地 idb 正式数据重建同步库（分桶镜像+分批 push），修复同步库残缺/旧单集合残留。 */
export const rebuildSyncFromLocal = async (): Promise<number> => {
  if (!engine) {
    return 0
  }
  const db = engine.localDb
  const upsert = async <T>(collection: string, id: string, data: T): Promise<void> => {
    const updated = await db.updateFields<T>(collection, id, data)
    if (!updated) {
      await db.create<T>(collection, id, data)
    }
  }
  const summaries = await idb.loadSessionSummaries()
  let mirrored = 0
  for (const summary of summaries) {
    const session = await idb.loadSession(summary.id)
    if (!session) {
      continue
    }
    await upsert(SESSIONS, session.id, sessionToData(session))
    for (const message of session.messages) {
      await upsert(messageCollection(session.id), message.id, messageToData(session.id, message))
    }
    if (++mirrored % 20 === 0) {
      await engine.push()
    }
  }
  await engine.push()
  return mirrored
}
