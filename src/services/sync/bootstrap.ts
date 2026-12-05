import { setBackend } from '../storage/backend.js'
import { idbStorage } from '../storage/idb.js'
import * as idb from '../chat/db.js'
import {
  MESSAGE_BUCKET_COUNT,
  SESSIONS,
  assembleSession,
  messageBucket,
  messageCollection,
  messageFromDoc,
  messageToData,
  sessionToData,
  type MessageDocData,
  type SessionDocData,
} from './codec.js'
import { SyncEngine, type LocalDB } from './engine.js'
import { setSyncStatus, useSyncConfig } from './settings.js'

let started = false
let engine: SyncEngine | null = null
let reconciling = false
let timer: ReturnType<typeof setInterval> | null = null

/**
 * 本地 idb 始终是读写唯一来源；同步只做后台双向 reconcile（远端→本地、本地→远端）。
 * 同步失败/超限只影响远端镜像，绝不阻塞或清空本地内容加载。
 */
export const initStorage = async (): Promise<void> => {
  if (started) {
    return
  }
  started = true
  // 读取永远走本地 idb，同步开启与否都不影响加载。
  setBackend(idbStorage)

  const config = useSyncConfig.getState()
  if (!config.enabled || !config.token || !config.owner || !config.repo) {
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
    void reconcile()
    timer = setInterval(() => void reconcile(), 30_000)
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        void reconcile()
      }
    })
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('[sync] init failed, local-only mode', error)
    engine = null
    setSyncStatus(null)
  }
}

const upsert = async <T>(db: LocalDB, collection: string, id: string, data: T): Promise<void> => {
  const updated = await db.updateFields<T>(collection, id, data)
  if (!updated) {
    await db.create<T>(collection, id, data)
  }
}

/**
 * 把待推送队列裁剪到单文件预算内（gittersync 一次 push 打包全部 pending，超 1MiB 必败）。
 * 被裁掉的条目下一轮 reconcile 会因远端落后而重新镜像入队，逐步排空。
 */
const trimQueue = async (db: LocalDB, budget = 500_000): Promise<void> => {
  const pending = await db.getPendingChangelogEntries()
  let total = 0
  const drop: number[] = []
  for (const entry of pending) {
    const size = JSON.stringify(entry).length
    if (total + size > budget) {
      drop.push(entry.localId as number)
    } else {
      total += size
    }
  }
  if (drop.length) {
    await db.clearChangelogEntries(drop)
  }
}

/** 单条消息序列化超过 ~900KB 时跳过远端镜像（GitHub 单文件 1MiB 限），仅留本地。 */
const OVERSIZE = 900_000

const reconcile = async (): Promise<void> => {
  if (!engine || reconciling) {
    return
  }
  reconciling = true
  try {
    const db = engine.localDb
    // 先 pull，再双向合并；不做"远端有本地没有就删"的批量删除（多设备下会误删他端新会话）。
    await engine.pull().catch(() => {})
    const remoteSessions = await db.getAllDocuments<SessionDocData>(SESSIONS)
    for (const doc of remoteSessions) {
      if (doc.deleted_at) {
        continue
      }
      const local = await idb.loadSession(doc.id)
      if (local && local.updatedAt >= doc.data.updatedAt) {
        continue
      }
      const msgs = await db.queryDocuments<MessageDocData>(
        messageCollection(doc.id),
        (data) => data.sessionId === doc.id
      )
      await idb.saveSession(assembleSession(doc, msgs.map(messageFromDoc)))
    }

    // 本地 → 远端：仅镜像本地更新/新增的会话。
    const summaries = await idb.loadSessionSummaries()
    let changed = 0
    for (const summary of summaries) {
      const remote = await db.getDocument<SessionDocData>(SESSIONS, summary.id)
      if (remote && !remote.deleted_at && remote.data.updatedAt >= summary.updatedAt) {
        continue
      }
      const session = await idb.loadSession(summary.id)
      if (!session) {
        continue
      }
      // 超大会话整体仅留本地，避免单 changelog/集合文件超 GitHub 1MiB 限。
      const size = JSON.stringify(session).length
      if (size > OVERSIZE) {
        continue
      }
      await upsert(db, SESSIONS, session.id, sessionToData(session))
      for (const message of session.messages) {
        await upsert(db, messageCollection(session.id), message.id, messageToData(session.id, message))
      }
      changed++
    }
    if (changed > 0) {
      await trimQueue(db)
      await engine.push().catch(() => {})
    }
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('[sync] reconcile failed (local unaffected)', error)
  } finally {
    reconciling = false
  }
}

/** 手动触发一次同步（供设置界面「立即同步」按钮）。 */
export const syncNow = (): Promise<void> => reconcile()

/** 单会话删除的显式同步（写操作时调用，避免 reconcile 批量误删）。 */
export const syncDeleteSession = async (id: string): Promise<void> => {
  if (!engine) {
    return
  }
  const db = engine.localDb
  await db.deleteDocument(SESSIONS, id)
  const msgs = await db.queryDocuments<MessageDocData>(
    messageCollection(id),
    (data) => data.sessionId === id
  )
  for (const msg of msgs) {
    await db.deleteDocument(messageCollection(id), msg.id)
  }
  await trimQueue(db)
  await engine.push().catch(() => {})
}

/** 导入替换后的显式同步：先删远端多余会话并 push，再后台镜像本地全量。 */
export const syncReplaceSessions = async (keepIds: Set<string>): Promise<void> => {
  if (!engine) {
    return
  }
  const db = engine.localDb
  const remote = await db.getAllDocuments<SessionDocData>(SESSIONS)
  for (const doc of remote) {
    if (keepIds.has(doc.id)) {
      continue
    }
    await db.deleteDocument(SESSIONS, doc.id)
    const msgs = await db.queryDocuments<MessageDocData>(
      messageCollection(doc.id),
      (data) => data.sessionId === doc.id
    )
    for (const msg of msgs) {
      await db.deleteDocument(messageCollection(doc.id), msg.id)
    }
  }
  await trimQueue(db)
  await engine.push().catch(() => {})
  void rebuildSyncFromLocal()
}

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
  const summaries = await idb.loadSessionSummaries()
  let mirrored = 0
  for (const summary of summaries) {
    const session = await idb.loadSession(summary.id)
    if (!session) {
      continue
    }
    const size = JSON.stringify(session).length
    if (size > OVERSIZE) {
      continue
    }
    await upsert(db, SESSIONS, session.id, sessionToData(session))
    for (const message of session.messages) {
      await upsert(db, messageCollection(session.id), message.id, messageToData(session.id, message))
    }
    mirrored++
  }
  if (mirrored > 0) {
    await trimQueue(db)
    await engine.push().catch(() => {})
  }
  return mirrored
}

/** 停止后台 reconcile（ teardown 用）。 */
export const stopSync = (): void => {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}
