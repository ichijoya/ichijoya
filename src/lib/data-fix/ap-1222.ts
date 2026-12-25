import "server-only";
import { NextResponse } from "next/server";
import { addAudit, mutate, nowIso, syncDb } from "@/lib/db/store";
import type { Database } from "@/lib/db/types";
import { SYSTEM_USER } from "@/lib/notify/inbound";
import { PURCHASE_ACCOUNTS } from "@/lib/constants";
import { billMeta, billState, findNotice, isBillInboxDoc, rememberSender, setNoticeStatus } from "@/lib/bills/inbox";
import { billService } from "@/lib/bills/mail-kind";
import { allocationOfDoc } from "@/lib/bills/auto";
import { learnFromPurchase } from "@/lib/bills/learn-lines";
import { toDateKey } from "@/lib/format";
import { splitPurchase } from "@/lib/payables/ap-ops";
import { prepareMonthEnd } from "@/lib/payables/month-end-prepare";
import { payPurchase } from "@/lib/payables/pay";

type Op =
  | { op: "account"; purchase: string; account?: string; taxAmount?: number; reason: string }
  | { op: "supplier"; document: string; supplierId: string; reason: string }
  | { op: "discard"; document: string; reason: string }
  | { op: "skip-notice"; notice: string; reason: string }
  | { op: "prepare"; month: string; reason: string }
  | { op: "pay"; purchase: string; date: string; amount?: number; reason: string };

const FIXABLE = new Set(["received", "disputed", "submitted", "approved"]);

/**
 * 開発担当用の買掛の操作 (/api/cron/data-fix?task=ap-ops。お客様のご連絡 2026-12-22「12月末払いの確認・対応チェックリスト」の ■4・■8・■9 を、画面と同じ決まりで):
 * - account: 仕入請求書の勘定科目・消費税 (支払の金額は変えない。支払完了・却下は直さない。画面の「店舗と科目の内訳」と同じく科目を覚える)
 * - supplier: 受信箱の請求書の仕入先 (画面の「仕入先を選ぶ」と同じく差出人を覚える。自動登録はしない = 今月末の支払の「支払の準備」で登録)
 * - discard: 受信箱の請求書の破棄 (証憑は残す)
 * - skip-notice: Web の請求書のお知らせを「対応不要」に
 * - prepare: 今月末の支払の「支払の準備をする」(受信箱の請求書の登録・支払の承認。お客様が銀行で振り込んだあとの記録 2026-12-25)
 * - pay: 都度振込で払った仕入請求書を支払完了に。amount が請求額より少なければ一部支払 (残りは支払待ち)。purchase = ID・番号・「仕入先名@請求日」
 * 本文 (JSON) = { ops: Op[] }。どれも reason が必須。既定は確認だけ、apply=1 で書く。変更履歴の操作者はシステム。済んだ操作は飛ばす (何度送っても同じ)
 */
export async function apOpsFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { ops?: Op[] } | null;
  if (!Array.isArray(body?.ops) || !body.ops.length) return NextResponse.json({ error: "本文 (JSON) の ops を送ってください" }, { status: 400 });
  const ops = body.ops;

  const run = (db: Database, write: boolean) => {
    const now = nowIso();
    return ops.map((o) => {
      const reason = String(o.reason ?? "").trim().slice(0, 300);
      if (!reason) return { op: o.op, problem: "理由 (reason) を入れてください" };
      if (o.op === "account") {
        const p = db.purchases.find((x) => x.id === o.purchase || x.number === o.purchase);
        if (!p) return { op: o.op, target: o.purchase, problem: "仕入請求書が見つかりません" };
        if (!FIXABLE.has(p.status)) return { op: o.op, target: p.number, problem: `状態が「${p.status}」のため直せません` };
        if (o.account !== undefined && !(PURCHASE_ACCOUNTS as readonly string[]).includes(o.account)) return { op: o.op, target: p.number, problem: `勘定科目「${o.account}」がありません` };
        if (o.taxAmount !== undefined && (!Number.isInteger(o.taxAmount) || o.taxAmount < 0 || o.taxAmount > p.amount)) return { op: o.op, target: p.number, problem: "消費税は 0 以上・請求金額以下の整数" };
        if (p.splits && p.splits.length > 1 && o.account) return { op: o.op, target: p.number, problem: "店舗・科目の内訳があります。画面で内訳を直してください" };
        const changes = [];
        if (o.account && o.account !== p.account) changes.push({ field: "account", before: p.account ?? null, after: o.account });
        if (o.taxAmount !== undefined && o.taxAmount !== p.taxAmount) changes.push({ field: "taxAmount", before: p.taxAmount, after: o.taxAmount });
        if (!changes.length) return { op: o.op, target: p.number, done: true, changes };
        if (write) {
          if (o.account) {
            p.account = o.account;
            if (p.splits?.length === 1) p.splits = [{ ...p.splits[0], account: o.account }];
          }
          if (o.taxAmount !== undefined) p.taxAmount = o.taxAmount;
          p.updatedAt = now;
          if (o.account) {
            const doc = p.documentId ? db.documents.find((d) => d.id === p.documentId) : undefined;
            learnFromPurchase(db, doc && isBillInboxDoc(doc) ? allocationOfDoc(db, doc, p.supplierId) : undefined, p, SYSTEM_USER, now);
          }
          addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "purchase", entityId: p.id, entityLabel: p.number, summary: `勘定科目・消費税を訂正 (${reason})`.slice(0, 1000), storeId: p.storeId, changes });
        }
        return { op: o.op, target: p.number, changes };
      }
      if (o.op === "supplier" || o.op === "discard") {
        const d = db.documents.find((x) => x.id === o.document);
        const m = d ? billMeta(d) : undefined;
        if (!d || !m) return { op: o.op, target: o.document, problem: "受信箱の請求書が見つかりません" };
        if (billState(d) === "registered") return { op: o.op, target: d.fileName, problem: "仕入請求書に登録済みです" };
        if (o.op === "discard") {
          if (d.status === "discarded") return { op: o.op, target: d.fileName, done: true };
          if (write) {
            d.extracted = { ...(d.extracted ?? {}), _inbox: { ...m, discarded: { at: now, by: SYSTEM_USER, reason, prevStatus: d.status } } };
            const prev = d.status;
            d.status = "discarded";
            addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "document", entityId: d.id, entityLabel: d.fileName.slice(0, 80), summary: `請求書の受信箱の請求書を破棄 (理由: ${reason})。元のファイルは証憑として残しています`, storeId: d.storeId, changes: [{ field: "status", before: prev, after: "discarded" }] });
          }
          return { op: o.op, target: d.fileName };
        }
        const s = db.suppliers.find((x) => x.id === o.supplierId);
        if (!s) return { op: o.op, target: d.fileName, problem: `仕入先 ${o.supplierId} が見つかりません` };
        if (d.status === "discarded") return { op: o.op, target: d.fileName, problem: "破棄した請求書です" };
        if (m.supplierId === s.id && m.supplierBy === "manual") return { op: o.op, target: d.fileName, done: true, supplier: s.name };
        if (write) {
          const before = m.supplierId ? db.suppliers.find((x) => x.id === m.supplierId)?.name ?? m.supplierId : "(なし)";
          if (!billService({ fromAddress: m.fromAddress, fromName: m.from })) rememberSender(db, m.senderKey, s.id, SYSTEM_USER, now);
          d.extracted = { ...(d.extracted ?? {}), _inbox: { ...m, supplierId: s.id, supplierBy: "manual" as const } };
          addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "document", entityId: d.id, entityLabel: d.fileName.slice(0, 80), summary: `請求書の受信箱の請求書の仕入先を「${s.name}」にしました (${reason})`.slice(0, 1000), storeId: d.storeId, changes: [{ field: "supplierId", before, after: s.name }] });
        }
        return { op: o.op, target: d.fileName, supplier: s.name };
      }
      if (o.op === "skip-notice") {
        const n = findNotice(db, o.notice);
        if (!n) return { op: o.op, target: o.notice, problem: "お知らせが見つかりません" };
        if (n.status === "skipped") return { op: o.op, target: n.subject, done: true };
        if (n.status !== "open") return { op: o.op, target: n.subject, problem: `状態が「${n.status}」です` };
        if (write) {
          const err = setNoticeStatus(db, n.id, "skipped", SYSTEM_USER, now, { note: reason });
          if (err) throw new Error(err);
          addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "document", entityId: n.id, entityLabel: n.subject?.slice(0, 60) ?? "請求書の発行のお知らせ", summary: `Web の請求書のお知らせを対応不要にしました (${reason.slice(0, 100)})`, storeId: n.storeId, changes: [{ field: "status", before: "open", after: "skipped" }] });
        }
        return { op: o.op, target: n.subject };
      }
      // prepare・pay は前の操作の結果を使うので、確認のときも写しの上で実際に行う (確認の db は structuredClone)
      if (o.op === "prepare") {
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(o.month))) return { op: o.op, problem: "month (YYYY-MM) を入れてください" };
        const x = prepareMonthEnd(db, { id: SYSTEM_USER, role: "admin" }, o.month, toDateKey(new Date()), now);
        return { op: o.op, target: o.month, done: !(x.registered.length + x.carries.length + x.fixed.length + x.approved.length), registered: x.registered.map((v) => [v.number, v.amount, v.pending]), carries: x.carries, fixed: x.fixed, approved: x.approved.length, skipped: x.skipped, ...(x.skipped.length ? { problem: `登録できない請求書が ${x.skipped.length} 通あります` } : {}) };
      }
      if (o.op === "pay") {
        const [name, invoiceDate] = String(o.purchase).split("@");
        const hit = db.purchases.filter((p) => p.id === o.purchase || p.number === o.purchase || (invoiceDate && p.invoiceDate === invoiceDate && p.status !== "rejected" && db.suppliers.find((s) => s.id === p.supplierId)?.name === name));
        // 同じ振込をもう一度送ったとき (一部支払で分けたあとは 2 枚に当たる)
        const same = hit.find((p) => p.status === "paid" && p.paidAt === o.date && p.payMethod === "transfer" && p.amount === (o.amount ?? p.amount));
        if (same) return { op: o.op, target: same.number, done: true };
        if (hit.length !== 1) return { op: o.op, target: o.purchase, problem: hit.length ? "仕入請求書が 1 枚に決まりません" : "仕入請求書が見つかりません" };
        const p = hit[0];
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(o.date)) || o.date > toDateKey(new Date())) return { op: o.op, target: p.number, problem: "date は今日までの日付 (YYYY-MM-DD)" };
        const part = o.amount ?? p.amount;
        let rest: { number: string; amount: number } | undefined;
        if (part !== p.amount) {
          const sp = splitPurchase(db, SYSTEM_USER, p.id, part, { reason, source: "form" });
          if (sp.error) return { op: o.op, target: p.number, problem: sp.error };
          rest = { number: sp.remainder!.number, amount: sp.remainder!.amount };
        }
        const x = payPurchase(db, SYSTEM_USER, p.id, { paidAt: o.date, method: "transfer", reference: reason });
        if (x.error) return { op: o.op, target: p.number, problem: x.error };
        return { op: o.op, target: p.number, paid: part, date: o.date, ...(rest ? { rest } : {}) };
      }
      return { op: (o as { op: string }).op, problem: "op は account・supplier・discard・skip-notice・prepare・pay" };
    });
  };

  const preview = run(structuredClone(await syncDb()), false);
  const problems = preview.filter((r) => "problem" in r && r.problem);
  if (url.searchParams.get("apply") !== "1" || problems.length) return NextResponse.json({ ok: !problems.length, applied: false, preview, problems });
  const done = await mutate((db) => {
    const x = run(db, true);
    // 確認のあとに記録が変わって断られたら、何も書かない
    const ng = x.find((v) => "problem" in v && v.problem);
    if (ng) throw new Error(`${ng.op}: ${"problem" in ng ? ng.problem : ""}`);
    return x;
  });
  return NextResponse.json({ ok: true, applied: true, done, at: nowIso() });
}
