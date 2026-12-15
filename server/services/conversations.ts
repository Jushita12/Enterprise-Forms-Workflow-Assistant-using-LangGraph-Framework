import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { getDb, json } from "../db/database.js";
import { clock } from "../lib/clock.js";
import { notFound, permissionError } from "../lib/errors.js";
import { newId } from "../lib/ids.js";

export interface Conversation {
  id: string;
  employeeId: string;
  title: string;
  activeWorkflowId: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface ChatMessage {
  id: string;
  conversationId: string;
  role: "user" | "assistant" | "system" | "event";
  content: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

const mapConv = (r: any): Conversation => ({ id: r.id, employeeId: r.employee_id, title: r.title, activeWorkflowId: r.active_workflow_id, createdAt: r.created_at, updatedAt: r.updated_at });
const mapMsg = (r: any): ChatMessage => ({ id: r.id, conversationId: r.conversation_id, role: r.role, content: r.content, metadata: json.parse(r.metadata, {}), createdAt: r.created_at });

export const conversationService = {
  create(employeeId: string, title = "New conversation"): Conversation {
    const id = newId("conv");
    const now = clock.nowIso();
    getDb().prepare("INSERT INTO conversations (id,employee_id,title,created_at,updated_at) VALUES (?,?,?,?,?)").run(id, employeeId, title, now, now);
    return this.getRaw(id);
  },
  getRaw(id: string): Conversation {
    const r = getDb().prepare("SELECT * FROM conversations WHERE id=?").get(id);
    if (!r) throw notFound("Conversation not found");
    return mapConv(r);
  },
  /** Ownership-checked access. */
  get(employeeId: string, id: string): Conversation {
    const c = this.getRaw(id);
    if (c.employeeId !== employeeId) throw permissionError("This conversation belongs to another employee.");
    return c;
  },
  list(employeeId: string): Array<Conversation & { lastMessage: string | null }> {
    const rows = getDb()
      .prepare(`SELECT c.*, (SELECT content FROM messages m WHERE m.conversation_id=c.id AND m.role IN ('user','assistant') ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_message
        FROM conversations c WHERE employee_id=? AND archived=0 ORDER BY updated_at DESC`)
      .all(employeeId) as any[];
    return rows.map((r) => ({ ...mapConv(r), lastMessage: r.last_message }));
  },
  messages(id: string): ChatMessage[] {
    return getDb().prepare("SELECT * FROM messages WHERE conversation_id=? ORDER BY created_at, rowid").all(id).map(mapMsg);
  },
  findByClientId(conversationId: string, clientMessageId: string): ChatMessage | undefined {
    const r = getDb().prepare("SELECT * FROM messages WHERE conversation_id=? AND client_message_id=?").get(conversationId, clientMessageId);
    return r ? mapMsg(r) : undefined;
  },
  append(conversationId: string, role: ChatMessage["role"], content: string, metadata: Record<string, unknown> = {}, clientMessageId?: string): ChatMessage {
    const id = newId("msg");
    const now = clock.nowIso();
    const db = getDb();
    db.prepare("INSERT INTO messages (id,conversation_id,role,content,metadata,client_message_id,created_at) VALUES (?,?,?,?,?,?,?)").run(
      id, conversationId, role, content, JSON.stringify(metadata), clientMessageId ?? null, now,
    );
    db.prepare("UPDATE conversations SET updated_at=? WHERE id=?").run(now, conversationId);
    if (role === "user") {
      const c = this.getRaw(conversationId);
      if (c.title === "New conversation") db.prepare("UPDATE conversations SET title=? WHERE id=?").run(content.slice(0, 60), conversationId);
    }
    return mapMsg(db.prepare("SELECT * FROM messages WHERE id=?").get(id));
  },
  setActiveWorkflow(conversationId: string, workflowId: string | null) {
    getDb().prepare("UPDATE conversations SET active_workflow_id=?, updated_at=? WHERE id=?").run(workflowId, clock.nowIso(), conversationId);
  },
  getAgentMessages(conversationId: string): AgentMessage[] {
    const r = getDb().prepare("SELECT agent_messages FROM conversations WHERE id=?").get(conversationId) as any;
    return json.parse(r?.agent_messages, []);
  },
  saveAgentMessages(conversationId: string, messages: AgentMessage[]) {
    getDb().prepare("UPDATE conversations SET agent_messages=? WHERE id=?").run(JSON.stringify(messages), conversationId);
  },
  /** Clear the visible chat and the model transcript. Workflow state and drafts are kept. */
  clear(conversationId: string) {
    const db = getDb();
    db.prepare("DELETE FROM messages WHERE conversation_id=?").run(conversationId);
    db.prepare("UPDATE conversations SET agent_messages='[]', updated_at=? WHERE id=?").run(clock.nowIso(), conversationId);
  },
  archive(conversationId: string) {
    getDb().prepare("UPDATE conversations SET archived=1 WHERE id=?").run(conversationId);
  },
};
