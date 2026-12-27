import { DatabaseSync } from "node:sqlite"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync } from "node:fs"
import path from "node:path"
import type { Entry, Folder, Session, Workflow } from "../shared/model.ts"
import type { FailoverConfig, Provider, Subscription, WebAccount } from "../shared/cloud.ts"
import type { Job } from "./engine.ts"
import { check } from "../shared/safety.ts"

export interface CooldownRecord {
  id: string
  provider: Provider
  until: number
  reason: string
  identity?: string
  updatedAt: number
}
export interface QuotaRecord {
  id: string
  status: Subscription
  identity?: string
  updatedAt: number
}
import type {
  CheckpointRecord,
  HookConfig,
  MemoryItem,
  ScheduleTask,
} from "../shared/features.ts"
import type {
  AssistantConfig,
  CalendarEvent,
  DelegationItem,
  PersonalFact,
} from "../shared/assistant.ts"
type Records = {
  accounts: WebAccount
  approvals: { id: string; identity: string }
  failover: { id: "default" } & FailoverConfig
  cooldowns: CooldownRecord
  quotas: QuotaRecord
  checkpoints: CheckpointRecord
  hooks: HookConfig
  memories: MemoryItem
  schedules: ScheduleTask
  delegations: DelegationItem
  calendar: CalendarEvent
  vault: PersonalFact
  assistant_config: { id: "default" } & AssistantConfig
  sessions: Session
  resources: Folder
  workflows: Workflow
  settings: { id: string; session: string }
  runs: Job
}
export const uid = () => randomUUID().replaceAll("-", "")

export class Store {
  private db: DatabaseSync
  private lease: DatabaseSync

  constructor(folder: string) {
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    this.lease = new DatabaseSync(path.join(folder, ".agentrick-lock.sqlite3"))
    try {
      this.lease.exec("BEGIN EXCLUSIVE")
    } catch {
      this.lease.close()
      throw new Error("다른 Agentrick 프로세스에서 이 데이터 폴더를 사용 중입니다.")
    }
    const location = path.join(folder, "agentrick.sqlite3")
    const legacy = existsSync(location) && existsSync(path.join(folder, ".worker.lock"))
    this.db = new DatabaseSync(location)
    try {
      const backup = path.join(folder, "before-typescript.sqlite3")
      if (legacy && !existsSync(backup)) this.db.prepare("VACUUM INTO ?").run(backup)
      this.db.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS records (
          kind TEXT, id TEXT, body TEXT, updated REAL, PRIMARY KEY(kind, id)
        );
        CREATE TABLE IF NOT EXISTS events (
          seq INTEGER PRIMARY KEY, session TEXT, run TEXT, kind TEXT, body TEXT, stamp REAL
        );
        CREATE INDEX IF NOT EXISTS events_session ON events(session,seq);
        CREATE INDEX IF NOT EXISTS runs_session ON records(kind,json_extract(body,'$.session'),updated);
      `)
    } catch (err) {
      this.close()
      throw err
    }
  }

  transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const value = work()
      this.db.exec("COMMIT")
      return value
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
  }

  put<K extends keyof Records>(kind: K, value: Records[K]) {
    this.db
      .prepare(
        `INSERT INTO records VALUES (?,?,?,?)
      ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body,updated=excluded.updated`,
      )
      .run(kind, value.id, JSON.stringify(value), Date.now() / 1000)
  }
  get<K extends keyof Records>(kind: K, id: string): Records[K] {
    const row = this.db.prepare("SELECT body FROM records WHERE kind=? AND id=?").get(kind, id)
    check(row, `${kind} 항목을 찾을 수 없습니다.`)
    return JSON.parse(String(row.body))
  }
  find<K extends keyof Records>(kind: K, id: string): Records[K] | undefined {
    const row = this.db.prepare("SELECT body FROM records WHERE kind=? AND id=?").get(kind, id)
    return row ? (JSON.parse(String(row.body)) as Records[K]) : undefined
  }
  remove<K extends keyof Records>(kind: K, id: string) {
    this.db.prepare("DELETE FROM records WHERE kind=? AND id=?").run(kind, id)
  }
  list<K extends keyof Records>(kind: K): Records[K][] {
    return this.db
      .prepare("SELECT body FROM records WHERE kind=? ORDER BY updated DESC,rowid DESC")
      .all(kind)
      .map((row) => JSON.parse(String(row.body)))
  }
  listSessions(): Session[] {
    return this.db
      .prepare("SELECT body, updated FROM records WHERE kind='sessions' ORDER BY updated DESC,rowid DESC")
      .all()
      .map((row) => {
        const parsed = JSON.parse(String(row.body)) as Session
        const updated = typeof row.updated === "number" ? Math.floor(row.updated) : parsed.updatedAt
        return updated ? { ...parsed, updatedAt: updated } : parsed
      })
  }
  runs(session: string): Job[] {
    return this.db
      .prepare(
        `SELECT body FROM records WHERE kind='runs' AND json_extract(body,'$.session')=?
      ORDER BY updated DESC,rowid DESC`,
      )
      .all(session)
      .map((row) => JSON.parse(String(row.body)))
  }
  lastChat(session: string): Job | undefined {
    const row = this.db
      .prepare(
        `SELECT body FROM records
      WHERE kind='runs' AND json_extract(body,'$.session')=? AND json_extract(body,'$.type')='chat'
      ORDER BY updated DESC,rowid DESC LIMIT 1`,
      )
      .get(session)
    return row ? JSON.parse(String(row.body)) : undefined
  }
  interrupted(): Job[] {
    return this.db
      .prepare(
        `SELECT body FROM records WHERE kind='runs' AND
      json_extract(body,'$.state') IN ('queued','running','pausing','cancelling')`,
      )
      .all()
      .map((row) => JSON.parse(String(row.body)))
  }
  waitingAutoResume(): Job[] {
    return this.db
      .prepare(
        `SELECT body FROM records WHERE kind='runs' AND
      json_extract(body,'$.state')='waiting' AND json_extract(body,'$.resumeAt') IS NOT NULL`,
      )
      .all()
      .map((row) => JSON.parse(String(row.body)))
  }
  deleteAccount(id: string) {
    this.db.prepare("DELETE FROM records WHERE kind='approvals' AND id=?").run(id)
    this.db.prepare("DELETE FROM records WHERE kind='cooldowns' AND id=?").run(id)
    this.db.prepare("DELETE FROM records WHERE kind='quotas' AND id=?").run(id)
    this.db.prepare("DELETE FROM records WHERE kind='accounts' AND id=?").run(id)
    const config = this.find("failover", "default")
    if (config && config.order.includes(id)) {
      this.put("failover", { ...config, order: config.order.filter((item) => item !== id) })
    }
  }
  deleteSession(id: string) {
    this.db.prepare("DELETE FROM events WHERE session=?").run(id)
    this.db.prepare("DELETE FROM records WHERE kind='runs' AND json_extract(body,'$.session')=?").run(id)
    this.db.prepare("DELETE FROM records WHERE kind='checkpoints' AND json_extract(body,'$.sessionId')=?").run(id)
    this.db.prepare("DELETE FROM records WHERE kind='sessions' AND id=?").run(id)
  }
  cloneEvents(fromSession: string, toSession: string) {
    const rows = this.db
      .prepare("SELECT run, kind, body, stamp FROM events WHERE session=? ORDER BY seq")
      .all(fromSession) as { run: string; kind: string; body: string; stamp: number }[]
    const insert = this.db.prepare("INSERT INTO events(session,run,kind,body,stamp) VALUES (?,?,?,?,?)")
    for (const row of rows) {
      insert.run(toSession, row.run, row.kind, row.body, row.stamp)
    }
  }
  append(job: Pick<Job, "id" | "session">, kind: string, body: Entry["body"]) {
    this.db
      .prepare("INSERT INTO events(session,run,kind,body,stamp) VALUES (?,?,?,?,?)")
      .run(job.session, job.id, kind, JSON.stringify(body), Date.now() / 1000)
  }
  events(session: string, after = 0): Entry[] {
    const rows = this.db
      .prepare(
        `SELECT seq,run,kind,body,stamp FROM events
      WHERE session=? AND seq>? ORDER BY seq LIMIT 500`,
      )
      .all(session, after)
    return rows.map((row) => ({ ...row, body: JSON.parse(String(row.body)) }) as Entry)
  }
  latestSeq(session: string): number {
    const row = this.db.prepare("SELECT MAX(seq) AS seq FROM events WHERE session=?").get(session) as
      | { seq: number | null }
      | undefined
    return row?.seq ?? 0
  }
  transcript(session: string, afterSeq = 0, limit = 80): Entry[] {
    const rows = this.db
      .prepare(
        `SELECT seq,run,kind,body,stamp FROM events
      WHERE session=? AND seq>? AND kind IN ('user','result')
      ORDER BY seq DESC LIMIT ?`,
      )
      .all(session, afterSeq, limit)
    return rows
      .reverse()
      .map((row) => ({ ...row, body: JSON.parse(String(row.body)) }) as Entry)
      .filter((entry) => entry.kind === "user" || entry.body.node === "message")
  }
  history(session: string, kind: string): Entry["body"][] {
    return this.db
      .prepare(`SELECT body FROM events WHERE session=? AND kind=? ORDER BY seq DESC LIMIT 12`)
      .all(session, kind)
      .reverse()
      .map((row) => JSON.parse(String(row.body)))
  }
  close() {
    this.db.close()
    this.lease.close()
  }
}
