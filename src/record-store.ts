import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { AGENT_ENTRY_TYPE } from "./constants.ts";
import { SessionStore } from "./session-store.ts";
import type { AgentRecord, ParentEntryData } from "./types.ts";

function isParentEntryData(value: unknown): value is ParentEntryData {
  if (typeof value !== "object" || value === null) return false;
  const data = value as Record<string, unknown>;
  return (
    typeof data.recordPath === "string" &&
    typeof data.agentId === "string" &&
    typeof data.ownerParentSessionId === "string"
  );
}

export class RecordStore {
  private readonly records = new Map<string, AgentRecord>();
  readonly diagnostics: string[] = [];

  constructor(readonly sessions: SessionStore) {}

  rebuild(ctx: ExtensionContext): void {
    this.records.clear();
    this.diagnostics.length = 0;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (
        entry.type !== "custom" ||
        entry.customType !== AGENT_ENTRY_TYPE ||
        !isParentEntryData(entry.data)
      )
        continue;
      try {
        const record = this.sessions.loadRecord(entry.data.recordPath);
        if (record.id !== entry.data.agentId)
          throw new Error("Agent ID does not match its parent index entry");
        if (record.ownerParentSessionId !== entry.data.ownerParentSessionId) {
          throw new Error("Parent owner does not match its index entry");
        }
        this.records.set(record.id, record);
      } catch (error) {
        this.diagnostics.push(
          `${entry.data.agentId}: ${error instanceof Error ? error.message : String(error)} (${entry.data.recordPath})`,
        );
      }
    }
  }

  get(agentId: string): AgentRecord | undefined {
    return this.records.get(agentId);
  }

  all(): AgentRecord[] {
    return [...this.records.values()];
  }

  register(record: AgentRecord, pi: ExtensionAPI): void {
    this.sessions.saveRecord(record);
    this.records.set(record.id, record);
    const data: ParentEntryData = {
      recordPath: record.recordPath,
      agentId: record.id,
      ownerParentSessionId: record.ownerParentSessionId,
    };
    pi.appendEntry(AGENT_ENTRY_TYPE, data);
  }

  save(record: AgentRecord): void {
    this.sessions.saveRecord(record);
    this.records.set(record.id, record);
  }

  cloneForParent(
    source: AgentRecord,
    ctx: ExtensionContext,
    pi: ExtensionAPI,
  ): AgentRecord {
    const clone = this.sessions.cloneForParent(
      source,
      ctx.sessionManager.getSessionId(),
      ctx.sessionManager.getSessionFile(),
    );
    this.register(clone, pi);
    return clone;
  }
}
