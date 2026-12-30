import "server-only";
import type { CapturedDocument, Database, Inquiry, InquiryIntake } from "@/lib/db/types";
import { addAudit, getDb, mutate, newId, nextNumber, nowIso } from "@/lib/db/store";
import { CHANNEL_LABEL } from "@/lib/constants";
import { isDateKey } from "@/lib/calendar";
import { nameOrUnknown } from "@/lib/customer-basics";
import { toDateKey } from "@/lib/format";
import { mapMediaText, readMediaRules } from "@/lib/media";
import { placeTextOrEmpty } from "@/lib/maps/address";
import { areaStoreOf } from "@/lib/store-area";
import { isInquiryRequest } from "@/lib/inquiry-flow";
import { RECEPTION_SOURCE_LABEL, categoryKey, isPendingReception, receptionFieldsOf, receptionMetaOf, type ReceptionFields, type ReceptionMeta } from "@/lib/reception";

/**
 * 受け付けた内容は、その場で問い合わせ一覧に入れる (お客様のご要望 2026-12-30:
 * 「確認が必要な受付」の区分をやめ、メール・LINE を含むどの経路の問い合わせも、すべて問い合わせ一覧に登録する)
 * ------------------------------------------------------------
 * - 写真・話して入力・文章・通話の録音・電話のシステム・メール・LINE のどれも、読み取った時点で問い合わせ (状態 = 新規 = 未対応) を作る。
 *   お客様・媒体がまだ決まっていなくても、番号の付いた問い合わせとして一覧・件数・ベルに出る (読み取っただけで埋もれる受付を作らない)
 * - 読み取った内容 (受付 = documents の kind reception) は問い合わせにつなぐ (linkedType = inquiry・linkedId)。
 *   登録の画面 (/inquiries/reception/<受付>) で「登録する」を押すと、同じ問い合わせ (番号もそのまま) にお客様・媒体・担当店舗などが入る
 * - 登録の途中の問い合わせを開くと、登録の画面が続きから開く (unfinishedReception)。ほかの画面で対応を進めた問い合わせ
 *   (お客様の紐付け・依頼・日程・見積・対応済み・削除) は、登録の画面に戻さず、ふつうの問い合わせとして扱う
 */

const SYSTEM_USER = "system";

/** 受付につながる問い合わせ */
export function inquiryOfReception(db: Pick<Database, "inquiries">, doc: Pick<CapturedDocument, "linkedType" | "linkedId">): Inquiry | undefined {
  return doc.linkedType === "inquiry" && doc.linkedId ? db.inquiries.find((i) => i.id === doc.linkedId) : undefined;
}

/** 登録の途中の問い合わせ (読み取った内容のまま、お客様・媒体などがまだ入っていない) の受付。登録が済んだ・対応が進んだ問い合わせは undefined */
export function unfinishedReception(db: Pick<Database, "documents" | "quotes" | "schedule" | "threads">, inq: Inquiry): CapturedDocument | undefined {
  if (inq.deleted || inq.status !== "new" || inq.quoteId || inq.inquiryOnly || inq.scheduleHold) return undefined;
  const doc = db.documents.find((d) => d.linkedId === inq.id && d.linkedType === "inquiry" && isPendingReception(d));
  if (!doc) return undefined;
  // ほかの画面でお客様を紐付けた
  if (inq.customerId && inq.customerId !== receptionMetaOf(doc).customerId) return undefined;
  if (db.quotes.some((q) => q.inquiryId === inq.id) || db.schedule.some((e) => e.inquiryId === inq.id)) return undefined;
  if (db.threads.some((t) => t.relatedId === inq.id && isInquiryRequest(t))) return undefined;
  return doc;
}

/** この問い合わせを除いたデータ (登録の途中の問い合わせを、お客様の案件の候補・同じ件の注意に数えない) */
export function withoutInquiry(db: Database, inquiryId: string | undefined): Database {
  return inquiryId ? { ...db, inquiries: db.inquiries.filter((i) => i.id !== inquiryId) } : db;
}

/** 問い合わせの詳細 (内容 + 希望の日時・まだ予定にしていない日程・現場・聞いたことなど + 受付の入り方) */
export function receptionDetail(f: ReceptionFields, meta: Pick<ReceptionMeta, "source">, siteAddress?: string): string {
  return [
    f.detail,
    f.desiredDate ? `希望の日時: ${f.desiredDate}` : "",
    ...f.appointments.filter((a) => !a.register || !isDateKey(a.date)).map((a) => `メモの日程 (予定は未登録): ${a.text || `${a.date} ${a.time || (a.slot === "am" ? "午前" : a.slot === "pm" ? "午後" : "")}`.trim()}`),
    siteAddress ? `施工現場: ${siteAddress}` : "",
    f.otherPhone ? `ほかの電話番号: ${f.otherPhone}` : "",
    f.mediaText ? `当社を知ったきっかけ (聞いた言葉): ${f.mediaText}` : "",
    f.staffName ? `受けた人: ${f.staffName}` : "",
    `[受付 (${RECEPTION_SOURCE_LABEL[meta.source]}) から登録]`,
  ]
    .filter(Boolean)
    .join("\n");
}

/** 受け取った項目 (顧客の登録・重複の確認に使う。空の項目は入れない) */
export function receptionIntake(f: ReceptionFields, meta: Pick<ReceptionMeta, "call">): InquiryIntake | undefined {
  const intake: InquiryIntake = { name: f.customerName || undefined, kana: f.kana || undefined, phone: f.phone || undefined, callbackPhone: f.otherPhone || undefined, email: f.email || undefined, postalCode: f.postalCode || undefined, address: f.address || undefined, desiredDate: f.desiredDate || undefined, urgency: f.urgency || undefined, mediaText: f.mediaText || undefined, recordingUrl: meta.call?.recordingUrl, externalId: meta.call?.id };
  const clean = Object.fromEntries(Object.entries(intake).filter(([, v]) => v !== undefined && v !== "")) as InquiryIntake;
  return Object.keys(clean).length ? clean : undefined;
}

/** 問い合わせの取込元 (LINE は同じお客様の続きのメッセージをまとめる印) */
export function receptionSourceRef(doc: Pick<CapturedDocument, "id" | "extracted">): string {
  const line = (doc.extracted as Record<string, unknown> | undefined)?._lineUserId;
  return typeof line === "string" && line ? `line:${line}` : `reception:${doc.id}`;
}

/** 受付の日時 (メモの日時 → 通話の開始 → 取り込んだ日時)。読めない・未来の日時は取り込んだ日時 */
function receivedAt(f: ReceptionFields, doc: Pick<CapturedDocument, "uploadedAt">, meta: ReceptionMeta): string {
  for (const v of [f.receivedAt ? `${f.receivedAt}:00+09:00` : "", meta.call?.startedAt ?? ""]) {
    const t = v ? Date.parse(v) : NaN;
    if (!Number.isNaN(t) && t <= Date.now() + 5 * 60 * 1000) return new Date(t).toISOString();
  }
  return doc.uploadedAt;
}

/** 読み取った内容から決まる、登録の途中の問い合わせの項目 (お名前・電話・用件・内容・種別・媒体・現場) */
function contentOf(db: Database, doc: CapturedDocument) {
  const f = receptionFieldsOf(doc);
  const meta = receptionMetaOf(doc);
  const customer = meta.customerId ? db.customers.find((c) => c.id === meta.customerId) : undefined;
  const site = placeTextOrEmpty(f.siteAddress);
  const siteAddress = site && site !== (customer?.address || f.address) ? site : undefined;
  const firstLine = (meta.text ?? f.memoText).split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
  return {
    f,
    meta,
    customer,
    values: {
      customerId: customer?.id,
      contactName: customer?.name ?? (meta.source === "line" ? "LINE のお客様 (未登録)" : nameOrUnknown(f.customerName || f.companyName)),
      contactPhone: f.phone || customer?.phone || undefined,
      channel: meta.channel,
      category: categoryKey(f.category),
      summary: f.summary || firstLine.slice(0, 60) || (meta.source === "photo" ? "手書きのメモ (写真を見て内容を入力してください)" : `${RECEPTION_SOURCE_LABEL[meta.source]}の内容`),
      detail: receptionDetail(f, meta, siteAddress),
      intake: receptionIntake(f, meta),
      siteAddress,
      media: meta.reg.media ?? mapMediaText(readMediaRules(db).rules, f.mediaText) ?? undefined,
    } satisfies Partial<Inquiry>,
  };
}

/** 受付を問い合わせ一覧に入れる (mutate の中で呼ぶ。もう入っていればその問い合わせ)。写真は問い合わせの資料・写真にする */
export function createReceptionInquiry(db: Database, doc: CapturedDocument, userId: string): Inquiry {
  const linked = inquiryOfReception(db, doc);
  if (linked) return linked;
  const { f, meta, customer, values } = contentOf(db, doc);
  // 担当店舗: LINE は登録の画面で選ぶ (それまで本部)。ほかは住所の担当エリア → お客様の店舗 → 受け付けた店舗
  const storeId = meta.source === "line" ? doc.storeId : (areaStoreOf(db, values.siteAddress || f.address || customer?.address)?.storeId ?? customer?.storeId ?? doc.storeId);
  const at = receivedAt(f, doc, meta);
  const by = db.users.find((u) => u.id === doc.uploadedBy && u.active);
  const inq: Inquiry = {
    id: newId("inq"),
    number: nextNumber(db, "INQ", db.inquiries, toDateKey(new Date(at))),
    ...values,
    storeId,
    status: "new",
    assignedUserId: by?.id,
    receivedAt: at,
    createdBy: doc.uploadedBy,
    updatedAt: nowIso(),
    source: "app",
    sourceRef: receptionSourceRef(doc),
  };
  db.inquiries.push(inq);
  doc.linkedType = "inquiry";
  doc.linkedId = inq.id;
  for (const a of db.attachments) {
    if (a.parentType !== "document" || a.parentId !== doc.id) continue;
    a.parentType = "inquiry";
    a.parentId = inq.id;
    a.customerId = customer?.id ?? a.customerId;
    a.storeId = storeId;
  }
  addAudit(db, { userId, action: "create", entity: "inquiry", entityId: inq.id, entityLabel: inq.number, summary: `問い合わせを受け付け (${RECEPTION_SOURCE_LABEL[meta.source]} / ${CHANNEL_LABEL[inq.channel] ?? inq.channel} / ${inq.contactName} / ${inq.summary})`, storeId });
  return inq;
}

/** 登録の途中の問い合わせを、読み取り・修正した内容にそろえる (mutate の中で呼ぶ。担当店舗・担当者・状態は変えない) */
export function refreshReceptionInquiry(db: Database, doc: CapturedDocument) {
  const inq = inquiryOfReception(db, doc);
  if (!inq || unfinishedReception(db, inq)?.id !== doc.id) return;
  Object.assign(inq, contentOf(db, doc).values, { updatedAt: nowIso() });
}

/** まだ問い合わせ一覧に入っていない受付 (以前の「確認待ち」のまま残っている受付) */
export const receptionsWithoutInquiry = (db: Pick<Database, "documents">): CapturedDocument[] => db.documents.filter((d) => isPendingReception(d) && !d.linkedId);

let checkedAt = 0;
/** 以前の「確認待ち」のまま残っている受付を問い合わせ一覧に入れる (1 分に 1 回まで。なければ何もしない) */
export function triggerReceptionInquiries(): void {
  if (Date.now() - checkedAt < 60_000) return;
  checkedAt = Date.now();
  if (!receptionsWithoutInquiry(getDb()).length) return;
  void mutate((d) => {
    for (const doc of receptionsWithoutInquiry(d)) createReceptionInquiry(d, doc, SYSTEM_USER);
  }).catch((err) => console.warn("[reception] could not add to the inquiry list:", (err as Error).message));
}
