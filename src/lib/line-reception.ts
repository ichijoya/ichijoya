import "server-only";
import type { AttachmentParent, Database, Inquiry, StoreId } from "@/lib/db/types";
import { addAudit, nowIso } from "@/lib/db/store";
import { isPendingReception, receptionFieldsOf, receptionMetaOf, ruleReception } from "@/lib/reception";
import { newReceptionDoc, pushReceptionDoc } from "@/lib/reception-docs";
import { createReceptionInquiry, inquiryOfReception, refreshReceptionInquiry } from "@/lib/reception-inquiry";

/**
 * 未登録のお客様からの LINE (お客様のご要望 2026-12-23「■4」「■5」・2026-12-30)
 * ------------------------------------------------------------
 * - 届いた時点で問い合わせ一覧に入れる (未対応。src/lib/reception-inquiry.ts)。担当店舗は登録の画面で選ぶ (それまで本部)
 * - 同じお客様の続きのメッセージは、同じ問い合わせにまとめる (登録の途中なら登録の画面の内容にも足す)
 * - 問い合わせが終わった (完了・対応済み・削除) あとのメッセージは、新しい問い合わせにする
 */

const SYSTEM_USER = "system";

export function lineUserKey(userId: string): string {
  return userId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
}

export function lineReceptionDocId(userId: string): string {
  return `doc_line_${lineUserKey(userId)}`;
}

export function lineConversationHref(userId: string): string {
  return `/notices/inbound/line/${encodeURIComponent(lineUserKey(userId))}`;
}

export function lineUserIdOfDoc(doc: { extracted?: Record<string, unknown> | null }): string | undefined {
  const v = doc.extracted?._lineUserId;
  return typeof v === "string" && v ? v : undefined;
}

export interface LineTalkRecord {
  from: string;
  ref: string;
  storeId: StoreId;
  mediaParentType: Extract<AttachmentParent, "inquiry">;
  mediaParentId: string;
}

const recordOf = (inq: Inquiry): LineTalkRecord => ({ from: "LINE のお客様 (未登録)", ref: `問い合わせ ${inq.number}`, storeId: inq.storeId, mediaParentType: "inquiry", mediaParentId: inq.id });

/** 未登録の LINE を問い合わせ一覧に入れる・続きを追記する (mutate の中で呼ぶ) */
export function recordUnregisteredLine(db: Database, p: { userId: string; msgId: string; at: string; text: string; plain: string; fileName?: string }): LineTalkRecord {
  const stamp = p.at.slice(0, 16).replace("T", " ");
  const id = lineReceptionDocId(p.userId);
  const existing = db.documents.find((d) => d.id === id && d.kind === "reception");
  const linked = existing ? inquiryOfReception(db, existing) : undefined;
  // 登録の途中の問い合わせ (まだ一覧に入れていない以前の受付も) に続きを足す
  if (existing && isPendingReception(existing) && (!linked || (!linked.deleted && (linked.status === "new" || linked.status === "in_progress")))) {
    appendLineToReception(existing, stamp, p.text, p.plain);
    addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "document", entityId: existing.id, entityLabel: existing.fileName, summary: "LINE の続きのメッセージを受付に追記", storeId: existing.storeId });
    const inq = createReceptionInquiry(db, existing, SYSTEM_USER);
    refreshReceptionInquiry(db, existing);
    return recordOf(inq);
  }
  const body = `${p.text}\n\nLINE ユーザー ID: ${p.userId}`;
  const read = { fields: ruleReception(body), provider: "rules" as const, model: "", warnings: ["LINE から届いた内容です。お名前・担当店舗を確かめてから登録してください。"], confidence: 0.4, ms: 0 };
  if (existing) {
    // 前の問い合わせは終わっている (登録済み・対応済み・削除): 新しい問い合わせにする
    existing.status = "extracted";
    existing.uploadedAt = nowIso();
    existing.storeId = "hq";
    existing.fileName = `LINE の受付 ${stamp}`;
    existing.extracted = {
      ...read.fields,
      _source: "line",
      _channel: "line",
      _text: body.slice(0, 30_000),
      _lineUserId: p.userId,
      _provider: "rules",
      _warnings: read.warnings,
      _aiWarnings: read.warnings,
      _reg: { media: "sns" },
    };
    existing.linkedType = undefined;
    existing.linkedId = undefined;
    addAudit(db, { userId: SYSTEM_USER, action: "create", entity: "document", entityId: existing.id, entityLabel: existing.fileName, summary: "LINE から届いた内容を取り込みました", storeId: "hq" });
    return recordOf(createReceptionInquiry(db, existing, SYSTEM_USER));
  }
  const doc = newReceptionDoc({ id, uploadedBy: SYSTEM_USER, storeId: "hq", source: "line", channel: "line", fileName: `LINE の受付 ${stamp}`, text: body, read });
  doc.extracted = { ...(doc.extracted ?? {}), _lineUserId: p.userId, _reg: { media: "sns" } };
  return recordOf(pushReceptionDoc(db, doc, SYSTEM_USER));
}

/** 対応中の問い合わせに続きのメッセージを足したとき、登録の途中なら登録の画面の内容にも足す (mutate の中で呼ぶ) */
export function appendLineToOpenReception(db: Database, inquiryId: string, p: { at: string; text: string; plain: string }) {
  const doc = db.documents.find((d) => d.linkedId === inquiryId && d.linkedType === "inquiry" && isPendingReception(d));
  if (doc) appendLineToReception(doc, p.at.slice(0, 16).replace("T", " "), p.text, p.plain);
}

function appendLineToReception(doc: { extracted?: Record<string, unknown> | null }, stamp: string, text: string, plain: string) {
  const f = receptionFieldsOf(doc as never);
  const meta = receptionMetaOf(doc as never);
  const prev = meta.text || f.detail || "";
  const nextText = `${prev}\n\n[${stamp}] ${text}`.slice(0, 30_000);
  const detail = `${f.detail}\n\n[${stamp}] ${plain}`.slice(0, 4000);
  doc.extracted = {
    ...(doc.extracted ?? {}),
    ...f,
    detail,
    summary: f.summary || plain.split(/\r?\n/)[0]?.slice(0, 60) || "LINE のメッセージ",
    _text: nextText,
  };
}
