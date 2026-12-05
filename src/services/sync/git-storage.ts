import type { ChatStorage, StoredFile } from '../storage/port.js'
import * as idb from '../chat/db.js'
import { MAX_CONTENT_API_BYTES } from './engine.js'
import type { SyncEngine } from './engine.js'
import {
  SESSIONS,
  assembleSession,
  messageCollection,
  messageFromDoc,
  messageToData,
  sessionToData,
  summaryFromDoc,
  type MessageDocData,
  type SessionDocData,
} from './codec.js'

const filePath = (id: string) => `files/${id}`

/**
 * GitHub 同步后端：实现 ChatStorage 端口，内部只用 engine + codec。
 * 本地读写走 gittersync 的离线优先 LocalDB，写入后 debounce 推送 GitHub。
 */
export const createGitStorage = (engine: SyncEngine): ChatStorage => {
  const db = engine.localDb

  const upsert = async <T>(collection: string, id: string, data: T): Promise<void> => {
    const updated = await db.updateFields<T>(collection, id, data)
    if (!updated) {
      await db.create<T>(collection, id, data)
    }
  }

  const uploadFiles = async (files: StoredFile[]): Promise<void> => {
    for (const file of files) {
      if (file.blob.size > MAX_CONTENT_API_BYTES) {
        // GitHub Contents API 单文件上限 1 MiB；超限原件暂不同步，仅留本地引用。
        // eslint-disable-next-line no-console
        console.warn(`[sync] file ${file.id} exceeds 1 MiB, skipped remote upload`)
        continue
      }
      try {
        await engine.uploadFile(filePath(file.id), file.blob, file.blob.type || undefined)
      } catch (error) {
        // eslint-disable-next-line no-console
        console.error(`[sync] upload file ${file.id} failed`, error)
      }
    }
  }

  return {
    async loadSessionSummaries() {
      const docs = await db.getAllDocuments<SessionDocData>(SESSIONS)
      return docs.map(summaryFromDoc).sort((a, b) => b.updatedAt - a.updatedAt)
    },

    async loadSession(id) {
      const meta = await db.getDocument<SessionDocData>(SESSIONS, id)
      if (!meta || meta.deleted_at) {
        return undefined
      }
      const docs = await db.queryDocuments<MessageDocData>(messageCollection(id), (data) => data.sessionId === id)
      return assembleSession(meta, docs.map(messageFromDoc))
    },

    async saveSession(session, files) {
      await upsert(SESSIONS, session.id, sessionToData(session))
      for (const message of session.messages) {
        await upsert(messageCollection(session.id), message.id, messageToData(session.id, message))
      }
      if (files?.length) {
        await uploadFiles(files)
      }
      engine.schedulePush()
    },

    async renameSession(id, title) {
      await db.updateFields<SessionDocData>(SESSIONS, id, { title, updatedAt: Date.now() })
      engine.schedulePush()
    },

    async deleteSession(id) {
      await db.deleteDocument(SESSIONS, id)
      const docs = await db.queryDocuments<MessageDocData>(messageCollection(id), (data) => data.sessionId === id)
      for (const doc of docs) {
        await db.deleteDocument(messageCollection(id), doc.id)
      }
      engine.schedulePush()
    },

    saveFiles: uploadFiles,

    async loadFile(id) {
      try {
        return await engine.downloadFile(filePath(id))
      } catch {
        return undefined
      }
    },

    // 历史导入：暂存仍走本地 idb（importArchive 直接写本地），提交时先落本地再镜像到同步仓库。
    clearStaging: idb.clearStaging,
    addStagingSessions: idb.addStagingSessions,
    saveStagingFiles: idb.saveStagingFiles,
    updateStagingFileTypes: idb.updateStagingFileTypes,
    async commitStaging() {
      const summaries = await idb.commitStaging()
      const localIds = new Set(summaries.map((summary) => summary.id))
      // 覆盖语义：同步仓库中不在本次导入内的会话软删除。
      const existing = await db.getAllDocuments<SessionDocData>(SESSIONS)
      for (const doc of existing) {
        if (localIds.has(doc.id)) {
          continue
        }
        await db.deleteDocument(SESSIONS, doc.id)
        const msgs = await db.queryDocuments<MessageDocData>(messageCollection(doc.id), (data) => data.sessionId === doc.id)
        for (const msg of msgs) {
          await db.deleteDocument(messageCollection(doc.id), msg.id)
        }
      }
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
        // 分批 push，避免单次 changelog 超过 GitHub 单文件 1MiB 限制。
        if (++mirrored % 20 === 0) {
          await engine.push()
        }
      }
      // 图片上传与收尾 push 转后台，避免阻塞导入 UI（56MB 级附件逐张上传很慢）。
      const pendingFiles: StoredFile[] = []
      for (const summary of summaries) {
        const session = await idb.loadSession(summary.id)
        if (!session) {
          continue
        }
        for (const message of session.messages) {
          if (message.role !== 'user') {
            continue
          }
          for (const file of message.files) {
            const blob = await idb.loadFile(file.id)
            if (blob) {
              pendingFiles.push({ id: file.id, blob })
            }
          }
        }
      }
      void (async () => {
        await uploadFiles(pendingFiles)
        engine.schedulePush()
      })()
      return summaries
    },

    reportStorageError(action) {
      return (error: unknown) => {
        // eslint-disable-next-line no-console
        console.error(`[storage] ${action} failed`, error)
      }
    },
  }
}
