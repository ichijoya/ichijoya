import type { CapturedDocument, Customer, Database, StoreId, User } from "@/lib/db/types";
import { canEditCaseStore } from "@/lib/auth/permissions";
import { addressRefine } from "@/lib/address-refine";
import { buildCaseMap } from "@/lib/case-group";
import { caseOptionsForCustomer, initialCaseChoice, type CaseOption } from "@/lib/case-choice";
import { companyHit } from "@/lib/company-name";
import { activePersons, personOfPhone, personOption, phoneDigits } from "@/lib/customer-contacts";
import { canLinkToCustomer } from "@/lib/customer-link";
import { toDateKey } from "@/lib/format";
import { isPlaceholderCustomer } from "@/lib/placeholder-match";
import { matchReception, receptionMetaOf, type ReceptionFields } from "@/lib/reception";
import { basicsDiffRows, type BasicsDiffRow } from "@/lib/reception-customer-sync";
import { receptionNewCustomerChecks } from "@/lib/reception-dup";
import { withoutInquiry } from "@/lib/reception-inquiry";

/**
 * 問合せ登録の画面の「お客様」の候補と、選んだお客様の案件 (お客様のご要望 2026-12-30: 選んで「登録する」を 1 回押すだけ)。
 * 画面を開いたとき (/inquiries/reception/[id]) と、お名前・電話番号・住所を直したとき (actions/reception.ts の lookupReception) が同じこの関数を使う。
 * 登録の途中の問い合わせ (この受付の問い合わせ) は、案件の候補・同じ件の注意に数えない。戻り値は JSON にできる値だけ
 */

export interface ReceptionCandidate {
  id: string;
  /** address = 番地まで同じ住所 / phone = 電話番号 / name = 会社名 / check = 確認が必要 (メールアドレスなど) / picked = 検索して選んだ・顧客の画面から */
  level: "address" | "phone" | "name" | "check" | "picked";
  reason: string;
  name: string;
  address: string;
  phone: string;
  code: string;
  storeName: string;
  /** 予定表 (スプレッドシート) から移行した予定の仮のお客様 (名字と地区だけの登録) */
  placeholder?: boolean;
}

/** 選んだお客様の案件・登録の内容との違い・先方の担当者 */
export interface ReceptionPicked {
  customer: ReceptionCandidate & { storeId: StoreId; rawAddress: string };
  cases: { open: CaseOption[]; past: CaseOption[]; pastTotal: number };
  /** 初めに選んでおく案件 ("new" = 新規案件) */
  choice: string;
  suggestedId: string;
  /** 登録の住所とメモの住所: fill = 登録のときに番地まで補う / differs = 違う (チェックしたときだけ直す) */
  address?: { kind: "fill" | "differs"; memo: string };
  /** 登録と違うお名前・フリガナ (チェックした項目だけ直す) */
  basics: BasicsDiffRow[];
  persons?: { choices: { id: string; label: string }[]; defaultId: string; newDefaults: { name: string; phone: string; email: string } };
  /** 完了した工事がある (二重に登録しないように知らせる) */
  hasDone: boolean;
}

export interface ReceptionLookup {
  customers: ReceptionCandidate[];
  /** 初めから選んでおくお客様 (1 人だけに一致) */
  sureId?: string;
  /** 新しいお客様として登録するとき、同じお客様かどうかの確認が要る (サーバーの確かめと同じ。src/lib/reception-dup.ts) */
  confirmRequired: boolean;
  warnings: string[];
  /** 仕入先・協力業者の候補 (問い合わせではないとき) */
  supplierIds: string[];
  picked?: ReceptionPicked;
}

export interface ReceptionLookupOpts {
  /** 選んだお客様 ("new"・空 = 選んでいない・新しいお客様) */
  pickedId?: string;
  /** 案件の画面から開いたときの案件 */
  caseId?: string;
}

export function receptionLookup(db0: Database, user: User, doc: CapturedDocument, f: ReceptionFields, opts: ReceptionLookupOpts = {}): ReceptionLookup {
  const db = withoutInquiry(db0, doc.linkedType === "inquiry" ? doc.linkedId : undefined);
  const meta = receptionMetaOf(doc);
  const storeName = (sid: string) => db.stores.find((s) => s.id === sid)?.shortName ?? db.stores.find((s) => s.id === sid)?.name ?? sid;
  const view = (c: Customer, level: ReceptionCandidate["level"], reason: string, placeholder = isPlaceholderCustomer(c)): ReceptionCandidate => ({
    id: c.id,
    level,
    reason,
    name: c.name,
    address: c.address || (c.area ? `地区 ${c.area}` : ""),
    phone: [c.phone, ...(c.contacts ?? []).map((x) => x.phone)].filter(Boolean).slice(0, 2).join(" / "),
    code: c.code,
    storeName: storeName(c.storeId),
    ...(placeholder ? { placeholder: true } : {}),
  });
  const m = matchReception(db, user, f);
  const customers = m.customers.map((c) => view(c.customer, c.level, c.reason, Boolean(c.placeholder)));
  // 新しいお客様として登録するときに確かめるお客様 (上の候補にないものも出す。お客様のご連絡 2026-11-30「■1」)
  const checks = receptionNewCustomerChecks(db, user, f);
  for (const x of checks.matches) {
    const c = db.customers.find((y) => y.id === x.id);
    if (c && !customers.some((y) => y.id === c.id)) customers.push(view(c, "check", x.reasons.join("・")));
  }
  for (const x of checks.sheet) if (!customers.some((y) => y.id === x.customer.id)) customers.push(view(x.customer, "name", x.reason, true));

  const chosen = opts.pickedId && opts.pickedId !== "new" ? db.customers.find((c) => c.id === opts.pickedId) : undefined;
  return {
    customers,
    ...(m.sureCustomerId ? { sureId: m.sureCustomerId } : {}),
    confirmRequired: checks.matches.length > 0 || checks.sheet.length > 0,
    warnings: m.warnings,
    supplierIds: m.suppliers.map((s) => s.id),
    ...(chosen && canLinkToCustomer(db, user, chosen) ? { picked: pickedOf(chosen) } : {}),
  };

  function pickedOf(c: Customer): ReceptionPicked {
    const ex = (doc.extracted ?? {}) as Record<string, unknown>;
    const today = toDateKey(new Date());
    const map = buildCaseMap(db);
    const cases = caseOptionsForCustomer(db, user, c.id, today, { map, placeholders: true });
    // 初めに選んでおく案件: 前に選んだ案件 → 案件の画面から → 番号・内容で見つかった案件 → 進行中が 1 件だけならその案件 → 新規案件
    const key = m.suggestion.action === "case" ? m.suggestion.caseKey : undefined;
    const hinted = key ? map.caseOf(key.split(":")[1]) : undefined;
    const samePick = (meta.reg.pick ?? meta.customerId) === c.id;
    const prev = samePick ? meta.reg.caseId : undefined;
    const fromUrl = opts.caseId ? map.caseOf(opts.caseId) : undefined;
    const created = ex._customerCreated === c.id;
    const editable = canEditCaseStore(user, c.storeId) && !created && !isPlaceholderCustomer(c);
    const refine = editable ? addressRefine(c.address, f.address) : undefined;
    const aiRead = ex._ai && typeof ex._ai === "object" ? (ex._ai as Partial<Pick<ReceptionFields, "customerName" | "companyName" | "kana">>) : undefined;
    // 先方の担当者 (法人・施設): 前に選んだ人 → メモの電話番号の人 → メモのお名前の人
    const norm = (t?: string) => (t ?? "").normalize("NFKC").replace(/[\s　]+|様$/g, "");
    const persons = activePersons(c);
    const byName = persons.filter((p) => norm(p.name) && norm(f.customerName) && norm(p.name).startsWith(norm(f.customerName)));
    const hit = persons.find((p) => p.id === meta.reg.personId) ?? personOfPhone(c, [f.phone, f.otherPhone]) ?? (byName.length === 1 ? byName[0] : undefined);
    return {
      customer: { ...(customers.find((x) => x.id === c.id) ?? view(c, "picked", "")), storeId: c.storeId, rawAddress: c.address ?? "" },
      cases,
      choice: initialCaseChoice(cases, prev ?? fromUrl ?? hinted),
      suggestedId: initialCaseChoice(cases, hinted),
      ...(refine ? { address: { kind: refine, memo: f.address } } : {}),
      basics: editable ? basicsDiffRows(c, f, aiRead) : [],
      ...(c.type === "corporate"
        ? {
            persons: {
              choices: persons.map((p) => ({ id: p.id, label: personOption(p) })),
              defaultId: hit?.id ?? "",
              newDefaults: { name: f.customerName && !companyHit(f.customerName, c) ? f.customerName : "", phone: [f.phone, f.otherPhone].find((p) => /^0[789]0/.test(phoneDigits(p))) ?? "", email: f.email ?? "" },
            },
          }
        : {}),
      hasDone: db.orders.some((o) => o.customerId === c.id && ["completed", "invoiced", "paid"].includes(o.status)),
    };
  }
}

