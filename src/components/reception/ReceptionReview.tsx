"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { Channel, MediaKey, StoreId } from "@/lib/db/types";
import { CATEGORY_LABEL, CHANNEL_LABEL } from "@/lib/constants";
import { MEDIA, MEDIA_KEYS } from "@/lib/media";
import type { AreaStore } from "@/lib/store-area";
import type { ReceptionCandidate, ReceptionLookup, ReceptionPicked } from "@/lib/reception-lookup";
import { ReceptionCustomerSearch } from "@/components/features/LinkSearch";
import { AutoStoreSelect } from "@/components/features/AutoStoreSelect";
import { CaseChoice } from "@/components/inquiries/CaseChoice";
import { CheckDialog, focusCheckField, type CheckItem } from "@/components/ui/CheckDialog";
import { PendingButton } from "@/components/ui/PendingButton";
import { PersonSelect } from "@/components/features/PersonPicker";
import { TimeSelect } from "@/components/ui/TimeSelect";
import { MemoPhoto } from "./MemoPhoto";
import {
  APPOINTMENT_KINDS,
  type ReceptionAppointment,
  RECEPTION_CHANNELS,
  RECEPTION_FIELD_LABEL,
  RECEPTION_TYPE_LABEL,
  RECEPTION_TYPES,
  type ReceptionFields,
} from "@/lib/reception";

/**
 * 問合せ登録の画面 (お客様のご要望 2026-12-30「できるだけシンプルで、誰でも迷わず問い合わせ登録ができる仕組みに」)
 * ------------------------------------------------------------
 * 読み取った内容はもう問い合わせ一覧に入っている (未対応)。この画面では上から ① お客様 → (② 案件) → ご用件 を確かめて「登録する」を 1 回押すだけ。
 * - お客様は選ぶだけ (住所・電話番号が 1 人だけに一致すれば初めから選んである)。紐付け・新規の登録は「登録する」でまとめて行う (送る値 pick = 顧客の ID / new)
 * - お名前・電話番号・住所を直すと、候補と案件を探し直す (actions/reception.ts の lookupReception)
 * - 足りない項目・読み取りに自信がない項目・同じお客様らしい登録は、押したその場で全部まとめて知らせる (CheckDialog)。サーバーでも同じ決まりで確かめる
 * - ふだん使わない項目は「くわしい項目」にたたむ。問い合わせではないもの (営業・間違い電話・仕入先) はいちばん下
 */

/** 担当店舗の欄の初期値 (src/components/features/AutoStoreSelect.tsx) */
export interface ReviewStore {
  /** 住所で決まらないときの店舗 (お客様の店舗・受付の店舗) */
  fallbackStoreId: StoreId;
  /** 全店舗から選べない人が選べる店舗 */
  choices: StoreId[];
  /** 開いたときの住所 (施工現場 → 住所) と、その担当エリア */
  initialAddress: string;
  initialArea: AreaStore | null;
  /** 前に手で選んだ店舗 */
  pickedStoreId?: StoreId;
}

const URGENCY: Record<string, string> = { "": "-", high: "高 (至急)", normal: "普通", low: "低" };
/** 直したらお客様の候補を探し直す欄 */
const WATCH = new Set(["customerName", "companyName", "kana", "phone", "otherPhone", "email", "postalCode", "address", "siteAddress"]);

const LEVEL: Record<ReceptionCandidate["level"], { label: string; cls: string }> = {
  picked: { label: "選んだお客様", cls: "bg-accent text-white" },
  address: { label: "住所が一致", cls: "bg-good-soft text-good-ink" },
  phone: { label: "電話番号が一致", cls: "bg-info-soft text-info-ink" },
  name: { label: "会社名が一致", cls: "bg-subtle text-ink-2" },
  check: { label: "同じお客様の可能性", cls: "bg-warn-soft text-warn-ink" },
};

type Dialog = { kind: "issues"; items: CheckItem[]; uncertain: string[] } | { kind: "confirm"; uncertain: string[]; dup: boolean; submitter: HTMLElement | null };

export function ReceptionReview({
  action,
  lookupAction,
  id,
  fields,
  channel,
  initial,
  initialPick,
  caseId,
  suppliers,
  users,
  stores,
  canChooseStore,
  store,
  currentUserId,
  userStoreId,
  managers = {},
  defaultAssigneeId,
  assigneeChosen,
  mediaDefault,
  mediaChosen,
  photo,
  handoffDefault = true,
}: {
  action: (formData: FormData) => Promise<void>;
  lookupAction: (id: string, values: Record<string, string>, pickedId: string, caseId?: string) => Promise<ReceptionLookup | null>;
  id: string;
  fields: ReceptionFields;
  channel: Channel;
  /** お客様の候補・選んだお客様の案件 (画面を開いたとき) */
  initial: ReceptionLookup;
  /** 前に選んだお客様・顧客の画面から開いたお客様 (顧客の ID / new)。なければ候補から決める */
  initialPick?: string;
  /** 案件の画面から開いたときの案件 */
  caseId?: string;
  suppliers: { id: string; name: string }[];
  users: { id: string; label: string }[];
  stores: { id: StoreId; name: string }[];
  canChooseStore: boolean;
  store: ReviewStore;
  currentUserId: string;
  /** 登録する人の店舗と、店舗ごとの店長 (担当店舗をほかの店舗にしたときの担当者の初期値) */
  userStoreId?: StoreId;
  managers?: Partial<Record<string, string>>;
  defaultAssigneeId: string;
  assigneeChosen?: string;
  /** 媒体の初期値 (メモの言葉・入口から。案件に追加するときは案件の媒体が先) */
  mediaDefault?: MediaKey;
  mediaChosen?: MediaKey;
  /** 受付メモの写真 (狭い画面では欄の上に出し、見比べながら直す。お客様のご要望 2026-11-25「⑧」) */
  photo?: { src: string; fullSrc: string; attachment?: { id: string; rev: number; canRotate: boolean } };
  handoffDefault?: boolean;
}) {
  const formRef = useRef<HTMLFormElement>(null);
  const [data, setData] = useState(initial);
  const [searched, setSearched] = useState<ReceptionCandidate[]>([]);
  // 手で選んだお客様 (null = まだ選んでいない → 1 人だけに一致したお客様 / 候補がなければ新しいお客様)
  const [manual, setManual] = useState<string | null>(initialPick ?? null);
  const autoPick = (d: ReceptionLookup) => d.sureId ?? (d.customers.length === 0 && !d.confirmRequired ? "new" : "");
  const pick = manual ?? autoPick(data);
  const [infos, setInfos] = useState<Record<string, ReceptionPicked | null>>(initial.picked ? { [initial.picked.customer.id]: initial.picked } : initial.sureId ? { [initial.sureId]: null } : {});
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [failed, setFailed] = useState(false);
  const [assigneePicked, setAssigneePicked] = useState<string | null>(assigneeChosen ?? null);
  const [media, setMedia] = useState<string | null>(mediaChosen ?? null);
  // 引き継ぎの依頼先 (null = 自動: 担当者を手で選んでいなければ店舗。お客様のご要望 2026-12-09「②」)
  const [handoffTo, setHandoffTo] = useState<"store" | "person" | null>(null);
  const [storeValue, setStoreValue] = useState<StoreId | undefined>(undefined);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const uncertainRef = useRef<HTMLInputElement>(null);
  const dupRef = useRef<HTMLInputElement>(null);
  // 確かめてもらった印 (送るときに hidden の欄へ写す)
  const seen = useRef(false);
  const okUncertain = useRef(false);
  const okDup = useRef(false);
  const seq = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const isCustomer = Boolean(pick) && pick !== "new";
  const info = isCustomer ? infos[pick] : undefined;
  const loading = isCustomer && info === undefined;

  // お客様を選んだとき・お名前や電話番号や住所を直したときに、候補と案件を探し直す
  const refresh = useCallback(
    async (pickedId: string) => {
      const form = formRef.current;
      if (!form) return;
      const values: Record<string, string> = {};
      new FormData(form).forEach((v, k) => {
        if (WATCH.has(k) && typeof v === "string") values[k] = v;
      });
      const my = ++seq.current;
      try {
        let r = await lookupAction(id, values, pickedId, caseId);
        // 候補から自動で選ぶお客様が変わったとき: そのお客様の案件も読む
        if (r && !pickedId && r.sureId) r = (await lookupAction(id, values, r.sureId, caseId)) ?? r;
        if (my !== seq.current) return;
        if (!r) throw new Error("no reception");
        setFailed(false);
        setData(r);
        const got = r.picked;
        const target = pickedId || r.sureId;
        if (got) setInfos((m) => ({ ...m, [got.customer.id]: got }));
        else if (target && target !== "new") setInfos((m) => ({ ...m, [target]: null }));
      } catch {
        if (my !== seq.current) return;
        setFailed(true);
        if (pickedId && pickedId !== "new") setInfos((m) => (m[pickedId] === undefined ? { ...m, [pickedId]: null } : m));
      }
    },
    [caseId, id, lookupAction],
  );
  useEffect(() => () => clearTimeout(timer.current), []);
  const onInput = (e: FormEvent<HTMLFormElement>) => {
    const t = e.target as HTMLInputElement;
    if (!t.name || !WATCH.has(t.name)) return;
    okDup.current = false;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void refresh(manual ?? ""), 600);
  };
  const choose = (v: string) => {
    setManual(v);
    if (v && v !== "new" && infos[v] === undefined) void refresh(v);
  };

  const candidates = [...data.customers, ...searched.filter((s) => !data.customers.some((c) => c.id === s.id))];
  if (info && !candidates.some((c) => c.id === info.customer.id)) candidates.unshift(info.customer);

  // 選んだ案件 (お客様ごと)
  const caseChoice = info ? (choices[pick] ?? info.choice) : "new";
  const option = info && caseChoice !== "new" ? [...info.cases.open, ...info.cases.past].find((c) => c.id === caseChoice) : undefined;
  const hasCases = Boolean(info && (info.cases.open.length || info.cases.past.length));
  const caseStore = option ? { id: option.storeId, name: option.storeName, number: option.number } : undefined;
  const ownerOf = option?.ownerId;
  // 担当者の初期値: 案件の担当 → (担当店舗をほかの店舗にしたとき) その店舗の店長 → 既定 (自分・受付の店舗の店長)
  const storeManager = storeValue && userStoreId && storeValue !== userStoreId ? managers[storeValue] : undefined;
  const assignee = assigneePicked ?? (ownerOf && users.some((u) => u.id === ownerOf) ? ownerOf : storeManager && users.some((u) => u.id === storeManager) ? storeManager : defaultAssigneeId);
  const mediaValue = media ?? option?.media ?? mediaDefault ?? "";
  const handoffStoreId = caseStore?.id ?? storeValue ?? store.pickedStoreId;
  const handoffStore = stores.find((s) => s.id === handoffStoreId)?.name ?? "担当店舗";
  const assigneeName = users.find((u) => u.id === assignee)?.label.replace(/\s*[（(].*$/, "") ?? "担当者";
  const to = handoffTo ?? (assigneePicked !== null || (ownerOf && assignee === ownerOf) ? "person" : "store");

  const uncertain = new Set(fields.uncertainFields);
  /** 自信がない項目のうち、まだ直していないもの (表示の文) */
  const unchecked = (fd: FormData): string[] =>
    fields.uncertainFields.flatMap((k) => {
      const key = k as keyof ReceptionFields;
      const before = key === "appointments" ? JSON.stringify(withRegister(fields.appointments)) : String(fields[key] ?? "");
      const now = fd.has(key) ? String(fd.get(key) ?? "") : before;
      if (now.trim() !== before.trim()) return [];
      const shown = key === "appointments" ? fields.appointments.map((a) => a.text || a.date).join("、") : now.trim();
      return [`${RECEPTION_FIELD_LABEL[key] ?? k}: ${shown || "空欄"}`];
    });

  // 「登録する」を押したとき: 足りない項目を全部まとめて知らせる → 確かめる項目があれば確かめてもらう → 送る
  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    const submitter = (e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
    const intent = submitter?.name === "intent" ? submitter.value : "";
    if (intent !== "inquiry" && intent !== "record") return;
    const fd = new FormData(e.currentTarget);
    const has = (k: string) => String(fd.get(k) ?? "").trim() !== "";
    const items: CheckItem[] = [];
    if (intent === "inquiry") {
      if (!pick) items.push({ key: "pick", text: "お客様を選んでください" });
      else if (pick === "new" && !["customerName", "companyName", "phone", "otherPhone", "address", "siteAddress"].some(has)) items.push({ key: "customerName", text: "お名前・電話番号・住所のどれか 1 つを入力してください" });
      if (!has("summary")) items.push({ key: "summary", text: "ご用件を入力してください" });
      if (!has("media")) items.push({ key: "media", text: "媒体 (当社を知ったきっかけ) を選んでください" });
      if (!has("storeId")) items.push({ key: "storeId", text: "担当店舗を選んでください" });
      try {
        if ((JSON.parse(String(fd.get("appointments") ?? "[]")) as ReceptionAppointment[]).some((a) => a.register && !a.date)) items.push({ key: "appointments", text: "決まっている日程の日付を入れるか、「予定表に登録」のチェックを外してください" });
      } catch {
        /* 日程の欄がない */
      }
    } else if (!has("supplierId") && !has("recordCustomerId")) items.push({ key: "supplierId", text: "連絡の相手 (仕入先・協力業者かお客様) を選んでください" });
    const rest = okUncertain.current ? [] : unchecked(fd);
    if (items.length) {
      e.preventDefault();
      seen.current = true;
      setDialog({ kind: "issues", items, uncertain: rest });
      return;
    }
    // 足りない項目の知らせで一度見せた内容は、もう一度聞かない
    const ask = seen.current ? [] : rest;
    const dup = intent === "inquiry" && pick === "new" && data.confirmRequired && !okDup.current;
    if (ask.length || dup) {
      e.preventDefault();
      setDialog({ kind: "confirm", uncertain: ask, dup, submitter });
      return;
    }
    if (uncertainRef.current) uncertainRef.current.value = "on";
    if (dupRef.current) dupRef.current.value = okDup.current ? "on" : "";
  };
  const proceed = () => {
    const d = dialog;
    setDialog(null);
    if (d?.kind !== "confirm") return;
    okUncertain.current = true;
    if (d.dup) okDup.current = true;
    formRef.current?.requestSubmit(d.submitter ?? undefined);
  };
  const fix = (key?: string) => {
    setDialog(null);
    // 閉じてから移る (知らせの枠がなくなってから欄に合わせる)
    setTimeout(() => focusCheckField(formRef.current, key), 30);
  };

  const field = (k: keyof ReceptionFields, opts: { wide?: boolean; textarea?: boolean; placeholder?: string; type?: string; label?: string; required?: boolean; inputMode?: "tel" | "email" } = {}) => (
    <label className={`block ${opts.wide ? "@xl:col-span-2" : ""}`}>
      <span className="label">
        {opts.label ?? RECEPTION_FIELD_LABEL[k]}
        {opts.required && <span className="text-critical"> *</span>}
        {uncertain.has(k) && <span className="ml-1 rounded bg-warn-soft px-1 text-[10px] text-warn-ink">要確認</span>}
      </span>
      {opts.textarea ? (
        <textarea name={k} defaultValue={String(fields[k] ?? "")} rows={5} placeholder={opts.placeholder} className={`field ${uncertain.has(k) ? "border-warn bg-warn-soft/40" : ""}`} />
      ) : (
        <input name={k} type={opts.type ?? "text"} inputMode={opts.inputMode} defaultValue={String(fields[k] ?? "")} placeholder={opts.placeholder} className={`field ${uncertain.has(k) ? "border-warn bg-warn-soft/40" : ""}`} />
      )}
    </label>
  );

  const radio = (value: string, body: React.ReactNode, testId: string) => (
    <label className={`flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 text-sm ${pick === value ? "border-accent bg-accent-soft ring-1 ring-accent/30" : "border-line bg-panel hover:border-accent/40"}`} data-testid={testId}>
      <input type="radio" name="_pick" checked={pick === value} onChange={() => choose(value)} className="mt-1 h-4 w-4 shrink-0" />
      <span className="min-w-0 flex-1">{body}</span>
    </label>
  );
  const notInquiry = fields.callType === "supplier" || fields.callType === "sales" || fields.callType === "internal";
  const matched = data.customers.length > 0;

  return (
    <form ref={formRef} action={action} onSubmit={onSubmit} onInput={onInput} noValidate className="space-y-5" data-testid="reception-form">
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="pick" value={pick} />
      <input ref={uncertainRef} type="hidden" name="confirmedUncertain" defaultValue="" />
      <input ref={dupRef} type="hidden" name="confirmDuplicate" defaultValue="" />
      {photo && (
        <details open className="rounded-xl border border-line bg-panel p-2 @4xl:hidden" data-testid="reception-photo-inline">
          <summary className="cursor-pointer text-xs font-semibold text-ink">メモの写真を見ながら直す</summary>
          <div className="mt-2">
            <MemoPhoto src={photo.src} fullSrc={photo.fullSrc} attachment={photo.attachment} compact />
          </div>
        </details>
      )}

      {/* ① お客様 */}
      <section className="space-y-3 rounded-xl border-2 border-accent/40 bg-accent-soft/25 p-4" data-testid="reception-match">
        <h3 className="text-sm font-semibold text-ink">① お客様</h3>
        <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2">
          {field("customerName", { placeholder: "例: 山田 花子" })}
          {field("kana")}
          {field("phone", { placeholder: "090-0000-0000", inputMode: "tel" })}
          {field("address", { placeholder: "例: 合志市須屋 123-4" })}
        </div>
        {data.warnings.length > 0 && (
          <ul className="space-y-1 rounded-lg bg-warn-soft/60 px-3 py-2 text-xs leading-relaxed text-warn-ink" data-testid="reception-warnings">
            {data.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        )}
        <fieldset className="space-y-2" data-check="pick">
          <legend className="mb-1 text-sm font-medium text-ink">{matched ? "登録済みのお客様が見つかりました。同じお客様なら選んでください" : "登録済みのお客様に、電話番号・住所 (番地まで) が同じ方はいません"}</legend>
          {candidates.map((c) => (
            <div key={c.id}>
              {radio(
                c.id,
                <>
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className="text-base font-semibold text-ink">{c.name} 様</span>
                    <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${c.placeholder ? "bg-warn-soft text-warn-ink" : LEVEL[c.level].cls}`}>{c.placeholder ? "予定表から移行 (仮の登録)" : LEVEL[c.level].label}</span>
                    <span className="text-[11px] text-ink-3">{c.code} · {c.storeName}</span>
                  </span>
                  <span className="mt-0.5 block text-ink">{c.address || <span className="text-ink-3">住所未登録</span>}</span>
                  {c.phone && <span className="block text-xs text-ink-2 tnum">{c.phone}</span>}
                  {c.reason && <span className="block text-[11px] text-ink-3">{c.reason}</span>}
                </>,
                "reception-candidate",
              )}
            </div>
          ))}
          {radio(
            "new",
            <>
              <span className="font-semibold text-ink">新しいお客様として登録</span>
              <span className="block text-[11px] text-ink-3">上のお名前・電話番号・住所で顧客としても登録します</span>
            </>,
            "reception-new-customer",
          )}
        </fieldset>
        <details className="rounded-lg border border-line bg-panel/70 p-3">
          <summary className="cursor-pointer text-sm text-ink">以前のお客様を探す (お名前・住所・電話番号で検索)</summary>
          <div className="mt-2">
            <ReceptionCustomerSearch
              onPick={(c) => {
                setSearched((l) => [{ id: c.id, level: "picked", reason: "", name: c.name, address: c.address, phone: c.phone, code: c.code, storeName: c.storeName, ...(c.placeholder ? { placeholder: true } : {}) }, ...l.filter((x) => x.id !== c.id)]);
                choose(c.id);
              }}
              pickedId={pick}
            />
          </div>
        </details>
        {failed && <p className="text-xs text-warn-ink">お客様の候補を探し直せませんでした。電波の状態を確かめてください (このまま登録もできます)。</p>}
        {info?.address?.kind === "differs" && (
          <label className="flex items-start gap-2 rounded-lg border border-warn/50 bg-warn-soft/40 p-3 text-sm" data-testid="reception-address-update">
            <input type="checkbox" name="custAddr" className="mt-0.5 h-4 w-4" />
            <span>
              <span className="font-medium text-ink">登録の住所もこの住所に直す</span>
              <span className="block text-xs text-ink-2">登録: {info.customer.rawAddress || "空欄"} → {info.address.memo} (住所が変わったときだけチェックしてください。工事の場所が別なら「施工現場の住所」に入れます)</span>
            </span>
          </label>
        )}
        {info && info.basics.length > 0 && (
          <div className="space-y-1 rounded-lg border border-warn/50 bg-warn-soft/40 p-3 text-sm" data-testid="reception-basics-update">
            <p className="font-medium text-ink">登録と違うところがあります。直すときだけチェックしてください</p>
            {info.basics.map((r) => (
              <label key={`${pick}:${r.field}:${r.memo}`} className="flex items-start gap-2 text-xs">
                <input type="checkbox" name="custSync" value={r.field} defaultChecked={r.corrected} className="mt-0.5 h-4 w-4" />
                <span>
                  {r.label}: {r.registered || "空欄"} → <span className="font-medium text-ink">{r.memo}</span>
                </span>
              </label>
            ))}
          </div>
        )}
        {info?.hasDone && <p className="text-xs text-ink-2" data-testid="reception-has-done">このお客様には完了した工事があります。同じ件の連絡なら、下の「案件」でその案件を選んでください。</p>}
        {info?.persons && (
          <div data-testid="reception-person">
            <div className="label">先方の担当者 (法人・施設)</div>
            <PersonSelect key={pick} persons={info.persons.choices} defaultValue={info.persons.defaultId} newDefaults={info.persons.newDefaults} />
          </div>
        )}
      </section>

      {/* ② 案件 (登録済みのお客様に案件があるときだけ) */}
      {loading && <p className="text-xs text-ink-3" role="status">お客様の案件を確かめています…</p>}
      {info && hasCases ? (
        <CaseChoice value={caseChoice} onChange={(v) => setChoices((m) => ({ ...m, [pick]: v }))} open={info.cases.open} past={info.cases.past} pastTotal={info.cases.pastTotal} customerName={info.customer.name} suggestedId={info.suggestedId} step="②" kindText={`${fields.summary ?? ""}\n${fields.detail ?? ""}`} />
      ) : (
        <input type="hidden" name="caseId" value="new" />
      )}

      {/* ご用件・媒体・担当 */}
      <section className="space-y-3 rounded-xl border border-line bg-panel p-4" data-testid="reception-basics">
        <h3 className="text-sm font-semibold text-ink">{info && hasCases ? "③" : "②"} ご用件</h3>
        <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2">
          {field("summary", { wide: true, label: "ご用件", required: true, placeholder: "例: 和室6畳の表替えの見積依頼" })}
          {field("detail", { wide: true, textarea: true })}
          <label className="block">
            <span className="label">{RECEPTION_FIELD_LABEL.category}</span>
            <select name="category" defaultValue={fields.category} className="field">
              <option value="">(未選択)</option>
              {Object.values(CATEGORY_LABEL).map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
          <label className="block">
            <span className="label">媒体 (当社を知ったきっかけ) <span className="text-critical">*</span></span>
            {/* mediaPicked = 手で選んだ (画面を読み直しても選び直さない。選んでいなければ案件の媒体・メモの言葉から) */}
            <input type="hidden" name="mediaPicked" value={media !== null ? "1" : ""} />
            <select name="media" value={mediaValue} onChange={(e) => setMedia(e.target.value)} className="field" data-testid="reception-media">
              <option value="">選んでください</option>
              {MEDIA_KEYS.map((k) => (
                <option key={k} value={k} title={MEDIA[k].hint}>
                  {MEDIA[k].label}
                </option>
              ))}
            </select>
            <input type="hidden" name="mediaText" value={fields.mediaText} />
            <span className="mt-1 block text-[11px] text-ink-3">{fields.mediaText ? `メモ・会話の言葉: 「${fields.mediaText}」` : "聞けなかったときは「不明」を選びます"}</span>
          </label>
          {field("siteAddress", { wide: true, placeholder: "お客様の住所と違うときだけ (業者の現場・ご実家など)" })}
          <AppointmentsEditor initial={fields.appointments} users={users} uncertain={uncertain.has("appointments")} />
          <AutoStoreSelect
            key={isCustomer ? pick : "new"}
            stores={stores}
            canChooseAny={canChooseStore}
            fallbackStoreId={info?.customer.storeId && stores.some((s) => s.id === info.customer.storeId) ? info.customer.storeId : store.fallbackStoreId}
            choices={store.choices}
            watch={["siteAddress", "address"]}
            initialAddress={store.initialAddress}
            fallbackAddress={info?.customer.rawAddress ?? ""}
            initialArea={store.initialArea ?? undefined}
            caseStore={caseStore}
            initialStoreId={store.pickedStoreId}
            initialManual={Boolean(store.pickedStoreId)}
            testId="reception-store"
            onValue={setStoreValue}
          />
          <label className="block">
            <span className="label">担当者</span>
            <input type="hidden" name="assigneePicked" value={assigneePicked !== null ? "1" : ""} />
            <select name="assignedUserId" value={assignee} onChange={(e) => setAssigneePicked(e.target.value)} className="field" data-testid="reception-assignee">
              {users.map((u) => <option key={u.id} value={u.id}>{u.label}{u.id === ownerOf ? " (案件の担当)" : ""}</option>)}
            </select>
          </label>
        </div>
      </section>

      {/* ふだん使わない項目 */}
      <details className="rounded-xl border border-line bg-panel p-4" data-testid="reception-more">
        <summary className="cursor-pointer text-sm text-ink-2">くわしい項目 (入口・希望の日時・メール・引き継ぎ・問い合わせのみ など)</summary>
        <div className="mt-3 grid grid-cols-1 gap-3 @xl:grid-cols-2">
          <label className="block">
            <span className="label">入口 (どこで受けたか)</span>
            <select name="channel" defaultValue={channel} className="field" data-testid="reception-channel">
              {[...new Set([...RECEPTION_CHANNELS, channel])].map((c) => <option key={c} value={c}>{c === "phone" ? "電話 (会社・店舗の電話)" : c === "referral" ? "紹介 (現場・知人など)" : CHANNEL_LABEL[c]}</option>)}
            </select>
          </label>
          {field("receivedAt", { type: "datetime-local" })}
          {field("desiredDate", { placeholder: "例: 来週土曜の午前 (まだ決まっていない希望)" })}
          <label className="block">
            <span className="label">{RECEPTION_FIELD_LABEL.urgency}</span>
            <select name="urgency" defaultValue={fields.urgency} className="field">
              {Object.entries(URGENCY).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          <label className="block">
            <span className="label">{RECEPTION_FIELD_LABEL.callback}</span>
            <select name="callback" defaultValue={fields.callback} className="field">
              <option value="">-</option>
              <option value="要">要</option>
              <option value="不要">不要</option>
            </select>
          </label>
          {field("otherPhone", { inputMode: "tel" })}
          {field("email", { inputMode: "email" })}
          {field("postalCode")}
          {field("companyName")}
          {field("staffName")}
          {field("caseHint", { placeholder: "例: 来週の引取の件 / O-2026-0123" })}
          <label className="block">
            <span className="label">内容の種類 (AI の判定)</span>
            <select name="callType" defaultValue={fields.callType} className="field">
              <option value="">(未判定)</option>
              {RECEPTION_TYPES.map((t) => <option key={t} value={t}>{RECEPTION_TYPE_LABEL[t]}</option>)}
            </select>
          </label>
          {assignee !== currentUserId && (
            <fieldset className="space-y-1 rounded-lg border border-line px-3 py-2 text-sm @xl:col-span-2" data-testid="reception-handoff-to">
              <legend className="px-1 text-xs text-ink-2">引き継ぎ</legend>
              <label className="flex items-start gap-2">
                <input type="hidden" name="handoffSent" value="1" />
                <input type="checkbox" name="handoff" defaultChecked={handoffDefault} className="mt-1" />
                <span>登録したら知らせる (業務依頼。日程が決まっているときは知らせません)</span>
              </label>
              <label className="flex items-start gap-2 pl-6">
                <input type="radio" name="handoffTo" value="store" checked={to === "store"} onChange={() => setHandoffTo("store")} className="mt-1" />
                <span>{handoffStore} (店舗のみんな。だれか 1 人が「報告」すると全員の要対応から消えます)</span>
              </label>
              <label className="flex items-start gap-2 pl-6">
                <input type="radio" name="handoffTo" value="person" checked={to === "person"} onChange={() => setHandoffTo("person")} className="mt-1" />
                <span>{assigneeName} さんだけ</span>
              </label>
            </fieldset>
          )}
          <label className="flex items-start gap-2 rounded-lg border border-line bg-subtle px-3 py-2 text-sm @xl:col-span-2" data-testid="reception-no-action">
            <input type="checkbox" name="noAction" value="1" className="mt-1" />
            <span>
              <span className="font-medium text-ink">問い合わせのみ</span>
              <span className="block text-xs text-ink-2">見積・訪問などの対応がいらない問い合わせ。履歴として残し、未対応には含めません</span>
            </span>
          </label>
        </div>
      </details>

      <div className="space-y-2">
        <PendingButton type="submit" name="intent" value="inquiry" disabled={loading} className="flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-accent px-4 text-base font-semibold text-white hover:bg-accent-hover disabled:opacity-60 [&_svg]:h-5 [&_svg]:w-5" data-testid="reception-register">
          {option ? `案件 ${option.number} に追加して登録する` : "登録する"}
        </PendingButton>
        {assignee !== currentUserId && <p className="text-center text-[11px] text-ink-3">登録すると{to === "store" ? `${handoffStore}のみんな` : `${assigneeName} さん`}に知らせます</p>}
        <div className="text-center">
          <PendingButton type="submit" name="intent" value="save" className="text-xs text-ink-2 hover:underline disabled:opacity-60">
            途中で保存する (あとで続きから登録できます)
          </PendingButton>
        </div>
      </div>

      <details open={notInquiry} className="rounded-xl border border-line bg-subtle/60 p-4" data-testid="reception-not-inquiry">
        <summary className="cursor-pointer text-sm text-ink-2">問い合わせではないとき (営業・間違い電話・仕入先からの連絡)</summary>
        {notInquiry && <p className="mt-2 text-xs text-ink-2">「{RECEPTION_TYPE_LABEL[fields.callType as keyof typeof RECEPTION_TYPE_LABEL]}」のようです。問い合わせでなければ、ここから一覧から外せます。</p>}
        <div className="mt-3 flex flex-wrap items-end gap-2">
          <label className="block min-w-0 flex-1 basis-56">
            <span className="label">理由 (任意)</span>
            <input name="dismissNote" placeholder="例: 回線の営業電話 / 間違い電話" className="field" />
          </label>
          <PendingButton type="submit" name="intent" value="dismiss" className="inline-flex min-h-10 items-center gap-1 rounded-lg border border-line bg-panel px-4 text-sm text-ink hover:bg-subtle disabled:opacity-60" data-testid="reception-dismiss">
            一覧から外す
          </PendingButton>
        </div>
        <div className="mt-3 grid grid-cols-1 gap-2 border-t border-line pt-3 @xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] @xl:items-end">
          <label className="block">
            <span className="label">仕入先・協力業者からの連絡</span>
            <select name="supplierId" defaultValue={data.supplierIds[0] ?? ""} className="field">
              <option value="">(選ばない)</option>
              {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}{data.supplierIds.includes(s.id) ? " (電話番号・名前が一致)" : ""}</option>)}
            </select>
          </label>
          <label className="block">
            <span className="label">または、お客様からの連絡</span>
            <select name="recordCustomerId" defaultValue="" className="field">
              <option value="">(選ばない)</option>
              {candidates.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.code})</option>)}
            </select>
          </label>
          <PendingButton type="submit" name="intent" value="record" className="inline-flex min-h-10 items-center justify-center gap-1 rounded-lg border border-line bg-panel px-4 text-sm text-ink hover:bg-subtle disabled:opacity-60" data-testid="reception-record">
            やりとりだけ記録
          </PendingButton>
        </div>
      </details>

      {dialog?.kind === "issues" && (
        <CheckDialog title={dialog.items.length > 1 ? `あと ${dialog.items.length} つ入れると登録できます` : "あと 1 つ入れると登録できます"} items={dialog.items} fixLabel="入力する" onFix={fix}>
          {dialog.uncertain.length > 0 && <UncertainList rows={dialog.uncertain} />}
        </CheckDialog>
      )}
      {dialog?.kind === "confirm" && (
        <CheckDialog title={dialog.dup ? "同じお客様の登録があるかもしれません" : "読み取った内容は合っていますか？"} onFix={() => fix(dialog.dup ? "pick" : fields.uncertainFields[0])} fixLabel={dialog.dup ? "戻って選び直す" : "直す"} proceedLabel={dialog.dup ? "別のお客様として登録する" : "合っているので登録する"} onProceed={proceed}>
          {dialog.dup && (
            <ul className="space-y-1.5">
              {data.customers.slice(0, 4).map((c) => (
                <li key={c.id} className="rounded-lg bg-subtle px-3 py-2">
                  <span className="font-medium">{c.name} 様</span> <span className="text-xs text-ink-3">{c.code}</span>
                  <span className="block text-xs text-ink-2">{[c.address, c.phone].filter(Boolean).join(" · ")}</span>
                  {c.reason && <span className="block text-[11px] text-ink-3">{c.reason}</span>}
                </li>
              ))}
            </ul>
          )}
          {dialog.uncertain.length > 0 && <UncertainList rows={dialog.uncertain} />}
        </CheckDialog>
      )}
    </form>
  );
}

/** 読み取りに自信がない項目と読み取った値 (メモと見比べる) */
function UncertainList({ rows }: { rows: string[] }) {
  return (
    <div className="mt-2 rounded-lg bg-warn-soft/60 px-3 py-2 text-sm" data-testid="check-uncertain">
      <p className="text-xs font-semibold text-warn-ink">メモと見比べてください (読み取りに自信がないところ)</p>
      <ul className="mt-1 space-y-0.5">
        {rows.map((r) => (
          <li key={r}>{r}</li>
        ))}
      </ul>
    </div>
  );
}

/** 日程の初期値 (日付が読めた行は予定表に登録する) */
const withRegister = (list: ReceptionAppointment[]): ReceptionAppointment[] => list.map((a) => ({ ...a, register: a.register ?? Boolean(a.date) }));

const APPT_LABEL: Record<(typeof APPOINTMENT_KINDS)[number], string> = { survey: "見積り", site_survey: "現地調査 (現調)", onsite_quote: "現場見積 (現見)", measure: "採寸", pickup: "引取", delivery: "納品", install: "施工", reform: "リフォーム", visit: "訪問・打合せ" };

/**
 * メモ・会話で決まっている日程 (訪問・引取など) を、予定の登録の初期値として直す (お客様のご要望 2026-11-25「⑦」)。
 * 「予定表に登録」にチェックした行は、「登録する」で予定表にも登録する。登録したあとも予定表で変えられる。
 * 担当者の初期値は未定 (お客様のご要望 2026-12-17「■5」。選んだ行だけ担当者を入れる)
 */
function AppointmentsEditor({ initial, users, uncertain }: { initial: ReceptionAppointment[]; users: { id: string; label: string }[]; uncertain: boolean }) {
  const [rows, setRows] = useState<ReceptionAppointment[]>(() => withRegister(initial));
  const set = (k: number, patch: Partial<ReceptionAppointment>) => setRows((rs) => rs.map((r, i) => (i === k ? { ...r, ...patch } : r)));
  const mode = (r: ReceptionAppointment) => (r.time ? "time" : r.slot || "allday");
  return (
    <div className={`@xl:col-span-2 rounded-xl border p-3 ${uncertain ? "border-warn bg-warn-soft/30" : "border-line bg-subtle/40"}`} data-testid="reception-appointments" data-check="appointments">
      <input type="hidden" name="appointments" value={JSON.stringify(rows)} />
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold text-ink">決まっている日程 (予定表に登録)</span>
        {uncertain && <span className="rounded bg-warn-soft px-1 text-[10px] text-warn-ink">要確認</span>}
        <span className="text-[11px] text-ink-3">メモの日付を AI が読み取りました。違っていれば直してください。登録するときに予定表にも入ります (あとからでも変えられます)</span>
      </div>
      {rows.length === 0 && <p className="mt-1 text-xs text-ink-3">メモに決まった日程は見つかりませんでした。決まっていれば「日程を追加」で入れられます。</p>}
      <ul className="mt-2 space-y-2">
        {rows.map((r, k) => (
          <li key={k} className="rounded-lg border border-line bg-panel p-2">
            {r.text && <p className="mb-1 text-[11px] text-ink-3">メモの文字: 「{r.text}」</p>}
            <div className="grid grid-cols-1 gap-2 @xl:grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)]">
              <label className="flex items-center gap-1.5 text-xs font-medium text-ink">
                <input type="checkbox" checked={Boolean(r.register)} onChange={(e) => set(k, { register: e.target.checked })} className="h-4 w-4" />
                予定表に登録
              </label>
              <select value={r.kind} onChange={(e) => set(k, { kind: e.target.value as ReceptionAppointment["kind"] })} className="field" aria-label="予定の種類">
                {APPOINTMENT_KINDS.map((kk) => (
                  <option key={kk} value={kk}>
                    {APPT_LABEL[kk]}
                  </option>
                ))}
              </select>
              <input type="date" value={r.date} onChange={(e) => set(k, { date: e.target.value })} className="field" aria-label="日付" />
              <div className="flex gap-1">
                <select value={mode(r)} onChange={(e) => set(k, e.target.value === "time" ? { time: r.time || "10:00", slot: "" } : { time: "", slot: e.target.value === "allday" ? "" : (e.target.value as "am" | "pm") })} className="field" aria-label="時間">
                  <option value="allday">終日</option>
                  <option value="am">午前</option>
                  <option value="pm">午後</option>
                  <option value="time">時刻</option>
                </select>
                {r.time && <TimeSelect value={r.time} onChange={(x) => set(k, { time: x })} aria-label="時刻" />}
              </div>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              <select value={r.assigneeId ?? ""} onChange={(e) => set(k, { assigneeId: e.target.value || undefined })} className="field w-auto max-w-full" aria-label="予定の担当者">
                <option value="">担当: 未定</option>
                {users.map((u) => (
                  <option key={u.id} value={u.id}>
                    担当: {u.label}
                  </option>
                ))}
              </select>
              {r.register && !r.date && <span className="text-[11px] text-critical-ink">日付を入れてください </span>}
              <button type="button" onClick={() => setRows((rs) => rs.filter((_, i) => i !== k))} className="ml-auto text-[11px] text-ink-2 hover:underline">
                この日程を消す
              </button>
            </div>
          </li>
        ))}
      </ul>
      {rows.length < 6 && (
        <button type="button" onClick={() => setRows((rs) => [...rs, { kind: "survey", date: "", time: "", slot: "", text: "", register: true }])} className="mt-2 rounded-lg border border-line bg-panel px-3 py-1.5 text-xs text-ink-2 hover:border-accent/50">
          + 日程を追加
        </button>
      )}
    </div>
  );
}
