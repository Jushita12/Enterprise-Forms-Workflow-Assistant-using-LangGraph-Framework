import fs from "node:fs";
import path from "node:path";
import { getDb } from "../db/database.js";
import { env } from "../config/env.js";
import { clock } from "../lib/clock.js";
import { notFound, permissionError, validationError } from "../lib/errors.js";
import { newId } from "../lib/ids.js";

export interface Attachment { id: string; employeeId: string; filename: string; mimeType: string; size: number; createdAt: string }

const MAX_BYTES = 5 * 1024 * 1024;
const ALLOWED = /^(application\/pdf|image\/(png|jpeg|gif|webp)|text\/plain|application\/vnd\.openxmlformats-officedocument\.[a-z.]+|application\/msword)$/;

function uploadDir() {
  const dir = env.databasePath === ":memory:" ? path.resolve("data/uploads-test") : path.join(path.dirname(path.resolve(env.databasePath)), "uploads");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export const attachmentService = {
  save(employeeId: string, filename: string, mimeType: string, base64: string): Attachment {
    if (!ALLOWED.test(mimeType)) throw validationError(`File type ${mimeType} is not allowed. Use PDF, image, text or Office documents.`);
    const buf = Buffer.from(base64, "base64");
    if (buf.length === 0) throw validationError("The file is empty.");
    if (buf.length > MAX_BYTES) throw validationError("Attachments are limited to 5 MB.");
    const id = newId("att");
    const safe = filename.replace(/[^\w.\- ]+/g, "_").slice(0, 120) || "file";
    const file = path.join(uploadDir(), `${id}-${safe}`);
    fs.writeFileSync(file, buf);
    const createdAt = clock.nowIso();
    getDb().prepare("INSERT INTO attachments (id,employee_id,filename,mime_type,size,path,created_at) VALUES (?,?,?,?,?,?,?)").run(id, employeeId, safe, mimeType, buf.length, file, createdAt);
    return { id, employeeId, filename: safe, mimeType, size: buf.length, createdAt };
  },
  get(id: string): Attachment & { path: string } {
    const r = getDb().prepare("SELECT * FROM attachments WHERE id=?").get(id) as any;
    if (!r) throw notFound("Attachment not found");
    return { id: r.id, employeeId: r.employee_id, filename: r.filename, mimeType: r.mime_type, size: r.size, createdAt: r.created_at, path: r.path };
  },
  assertOwned(employeeId: string, id: string): Attachment {
    const a = this.get(id);
    if (a.employeeId !== employeeId) throw permissionError("That attachment belongs to another employee.");
    return a;
  },
};
