import type { ReactNode } from "react";
import Link from "@/components/ui/Link";
import { notFound, redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canAccessStore, canEditCaseStore, canSeeAllStores } from "@/lib/auth/permissions";
import { userName } from "@/lib/db/queries";
import { attachmentsOf, toView } from "@/lib/attachments";
import { lookupReception, registerReception, rereadReception } from "@/lib/actions/reception";
import { fmtDateTime } from "@/lib/format";
import { CHANNEL_LABEL } from "@/lib/constants";
import { isMediaKey, mapMediaText, readMediaRules } from "@/lib/media";
import type { MediaKey } from "@/lib/db/types";
import { RECEPTION_ACTION_LABEL, RECEPTION_SOURCE_LABEL, isPendingReception, receptionFieldsOf, receptionMetaOf, receptionTitle } from "@/lib/reception";
import { inquiryOfReception, unfinishedReception } from "@/lib/reception-inquiry";
import { receptionLookup } from "@/lib/reception-lookup";
import { providerLabel } from "@/lib/reception-docs";
import { seenKey } from "@/lib/notify-seen";
import { MarkSeen } from "@/components/layout/MarkSeen";
import { ReceptionReview } from "@/components/reception/ReceptionReview";
import { MemoPhoto } from "@/components/reception/MemoPhoto";
import { areaStoreOf } from "@/lib/store-area";
import { isCommonStaff } from "@/lib/staff-choices";
import { Card, CardHeader, Dl, Flash, Note, PageHeader } from "@/components/ui";

export const maxDuration = 60;

/**
 * 問合せ登録の画面 (読み取ったあと。お客様のご要望 2026-12-30): 読み取った内容はもう問い合わせ一覧に入っている (未対応)。
 * ここで確かめて「登録する」を押すと、同じ問い合わせにお客様・媒体・担当店舗などが入る。
 * ほかの画面で対応を進めた問い合わせは、ふつうの問い合わせの画面へ
 */
export default async function ReceptionDetailPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ msg?: string; err?: string; caseId?: string }> }) {
  const { id } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const doc = db.documents.find((d) => d.id === id && d.kind === "reception");
  if (!doc) notFound();
  const draft = inquiryOfReception(db, doc);
  // 問い合わせは全社員がすべての店舗で登録・対応できる (permissions.ts の canEditCaseStore)
  if (!canAccessStore(user, doc.storeId) && !canEditCaseStore(user, draft?.storeId ?? doc.storeId)) redirect("/inquiries?err=" + encodeURIComponent("この受付を閲覧する権限がありません。"));
  const pending = isPendingReception(doc);
  if (pending && draft && unfinishedReception(db, draft)?.id !== doc.id) {
    const q = new URLSearchParams(Object.entries({ msg: sp.msg, err: sp.err }).filter((x): x is [string, string] => Boolean(x[1]))).toString();
    redirect(`/inquiries/${draft.id}${q ? `?${q}` : ""}`);
  }
  const f = receptionFieldsOf(doc);
  const meta = receptionMetaOf(doc);
  const ex = (doc.extracted ?? {}) as Record<string, unknown>;
  // 元のメモの写真は、取り込んだときに問い合わせの資料・写真になる (取り込んだ写真を先に。LINE は届いた写真をすべて)
  const files = [...attachmentsOf(db, "document", doc.id), ...(pending && draft ? attachmentsOf(db, "inquiry", draft.id) : [])].sort((a, b) => Number(b.storageKey.startsWith("document/")) - Number(a.storageKey.startsWith("document/")) || a.uploadedAt.localeCompare(b.uploadedAt));
  const photo = files[0];
  const more = files.slice(1);
  const aiWarnings = Array.isArray(ex._warnings) ? (ex._warnings as string[]) : [];
  const allStores = canSeeAllStores(user);
  const storeName = (sid: string) => db.stores.find((s) => s.id === sid)?.shortName ?? db.stores.find((s) => s.id === sid)?.name ?? sid;
  const memoPhoto = photo?.kind === "photo" ? { src: `/api/attachments/${photo.id}`, fullSrc: `/api/attachments/${photo.id}`, attachment: { id: photo.id, rev: toView(db, user, photo).rev, canRotate: toView(db, user, photo).canRotate } } : undefined;

  let review: ReactNode = null;
  if (pending) {
    // お客様: 前に選んだお客様 → 顧客・案件の画面から開いたお客様 → 1 人だけに一致したお客様 (画面でも同じ決め方)
    const before = meta.reg.pick ?? meta.customerId;
    const preset = before === "new" || db.customers.some((c) => c.id === before) ? before : undefined;
    let initial = receptionLookup(db, user, doc, f, { pickedId: preset, caseId: sp.caseId });
    if (!preset && initial.sureId) initial = receptionLookup(db, user, doc, f, { pickedId: initial.sureId, caseId: sp.caseId });
    const picked = initial.picked;
    const initialPick = preset === "new" || (preset && picked) ? preset : undefined;
    // 担当店舗: 前に手で選んだ店舗 > 案件の店舗 (案件に追加するとき) > 住所 (施工現場 → 読み取った住所 → お客様の住所) の担当エリア > お客様の店舗 > 受け付けた店舗
    const initialAddress = f.siteAddress || f.address;
    const area = areaStoreOf(db, initialAddress || picked?.customer.rawAddress) ?? null;
    const rawFallback = picked?.customer.storeId ?? doc.storeId;
    // LINE は本部のままにせず、担当店舗を選んでもらう (お客様のご要望 2026-12-23「■4」)
    const line = meta.source === "line";
    const fallbackStoreId = line && rawFallback === "hq" ? (area?.storeId && area.storeId !== "hq" ? area.storeId : "") : rawFallback;
    const target = area?.storeId ?? fallbackStoreId;
    const chosenStore = meta.reg.storeManual && meta.reg.storeId && db.stores.some((s) => s.id === meta.reg.storeId) ? meta.reg.storeId : undefined;
    // 担当者の選択肢: 自店舗・担当店舗・案件の店舗の社員 + 本部の社員 (全店舗共通。お客様のご要望 2026-11-24「④」)
    const caseStores = [...(picked?.cases.open ?? []), ...(picked?.cases.past ?? [])].filter((c) => c.canAdd).map((c) => c.storeId);
    const near = new Set([user.storeId, target, ...caseStores, ...(chosenStore ? [chosenStore] : [])]);
    const managers = Object.fromEntries(db.stores.filter((s) => s.managerUserId && db.users.some((u) => u.id === s.managerUserId && u.active)).map((s) => [s.id, s.managerUserId!]));
    const managerIds = new Set(Object.values(managers));
    const users = db.users
      .filter((u) => u.active && (allStores || near.has(u.storeId) || managerIds.has(u.id) || u.role === "admin" || u.role === "hq_staff" || isCommonStaff(db, u)))
      .map((u) => ({ id: u.id, label: `${u.name} (${storeName(u.storeId)}${u.title ? `・${u.title}` : ""})` }));
    // 担当者の初期値: 自分の店舗の問い合わせは自分。ほかの店舗の問い合わせは、その店舗の店長 (案件に追加するときは案件の担当)
    const manager = target ? managers[target] : undefined;
    const byChannel: Partial<Record<string, MediaKey>> = { referral: "referral", event: "event" };
    const matched = new Set(initial.supplierIds);
    review = (
      <ReceptionReview
        key={`${doc.id}_${String(ex._readAt ?? "")}_${String((ex._edited as { at?: string } | undefined)?.at ?? "")}`}
        action={registerReception}
        lookupAction={lookupReception}
        id={doc.id}
        fields={f}
        channel={meta.channel}
        initial={initial}
        initialPick={initialPick}
        caseId={sp.caseId}
        suppliers={[...db.suppliers.filter((s) => matched.has(s.id)), ...db.suppliers.filter((s) => !matched.has(s.id))].slice(0, 400).map((s) => ({ id: s.id, name: s.name }))}
        users={users}
        stores={(line ? db.stores.filter((s) => s.kind !== "hq") : db.stores).map((s) => ({ id: s.id, name: s.name }))}
        canChooseStore={line || allStores || db.stores.every((s) => canEditCaseStore(user, s.id))}
        store={{ fallbackStoreId, choices: [...new Set([user.storeId, doc.storeId, fallbackStoreId].filter(Boolean))], initialAddress, initialArea: area, pickedStoreId: chosenStore }}
        currentUserId={user.id}
        userStoreId={user.storeId}
        managers={managers}
        defaultAssigneeId={target !== user.storeId && manager ? manager : user.id}
        assigneeChosen={meta.reg.assigneeId && users.some((u) => u.id === meta.reg.assigneeId) ? meta.reg.assigneeId : undefined}
        mediaDefault={mapMediaText(readMediaRules(db).rules, f.mediaText) ?? (isMediaKey(byChannel[meta.channel]) ? byChannel[meta.channel] : undefined)}
        mediaChosen={meta.reg.media}
        photo={memoPhoto}
        handoffDefault={meta.reg.handoff ?? true}
      />
    );
  }

  const raw = meta.text || f.memoText;
  const call = meta.call;

  return (
    <div className="max-w-6xl">
      <Flash msg={sp.msg} err={sp.err} />
      {pending && draft && <MarkSeen userId={user.id} keys={[seenKey("inq", draft.id)]} />}
      <PageHeader
        title={pending ? "問合せ登録" : receptionTitle(f) || "受付"}
        back={{ href: "/inquiries", label: "問い合わせ一覧" }}
        description={`${draft ? `${draft.number} · ` : ""}${RECEPTION_SOURCE_LABEL[meta.source]} · ${fmtDateTime(call?.startedAt ?? doc.uploadedAt)} · 受け付け: ${userName(doc.uploadedBy)}`}
      />
      <div className="grid grid-cols-1 gap-5 @4xl:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
        {/* スマートフォンでは登録の欄を先に、元のメモを後に。広い画面では元のメモを欄の横に固定して、見比べながら直す (お客様のご要望 2026-11-25「⑧」) */}
        <div className="order-2 space-y-4 @4xl:sticky @4xl:top-4 @4xl:order-1 @4xl:self-start">
          <Card>
            <CardHeader title={meta.source === "photo" ? "元のメモ" : meta.source === "audio" || meta.source === "phone_api" ? "通話の文字起こし" : meta.source === "line" ? "LINE のメッセージ" : meta.source === "mail" ? (meta.channel === "email" ? "届いたメール" : "届いたメール (ホームページのお問い合わせ)") : "入力した内容"} />
            {photo &&
              (memoPhoto ? (
                <div className="mb-3">
                  <MemoPhoto src={memoPhoto.src} fullSrc={memoPhoto.fullSrc} attachment={memoPhoto.attachment} />
                </div>
              ) : (
                <a href={`/api/attachments/${photo.id}`} target="_blank" rel="noopener" className="mb-3 flex h-20 items-center justify-center rounded-lg border border-line bg-subtle text-sm text-accent hover:underline">元のメモ (PDF) を開く</a>
              ))}
            {more.length > 0 && (
              <ul className="mb-3 space-y-1 text-xs" data-testid="reception-more-files">
                {more.map((a) => (
                  <li key={a.id}>
                    <a href={`/api/attachments/${a.id}`} target="_blank" rel="noopener" className="text-accent hover:underline">{a.fileName}</a>
                  </li>
                ))}
              </ul>
            )}
            {!photo && meta.source === "photo" && <p className="mb-3 text-xs text-ink-3">{doc.status === "confirmed" ? "元の写真は登録先の「資料・写真」にあります。" : "元の写真は保存されていません。"}</p>}
            {raw ? <pre className="max-h-[28rem] overflow-auto whitespace-pre-wrap rounded-lg bg-subtle px-3 py-2 text-xs leading-relaxed text-ink-2">{raw}</pre> : <p className="text-xs text-ink-3">(文字はありません)</p>}
            {call && (
              <div className="mt-3">
                <Dl
                  columns={1}
                  items={[
                    ["発信元", call.from ?? "番号非通知"],
                    ["着信先", call.to ?? "-"],
                    ["向き", call.direction === "outbound" ? "発信" : "着信"],
                    ["通話時間", call.durationSec ? `${Math.floor(call.durationSec / 60)} 分 ${call.durationSec % 60} 秒` : "-"],
                    ["内線・受けた人", [call.extension, call.staff].filter(Boolean).join(" / ") || "-"],
                    ["録音", call.recordingUrl ? <a key="r" href={call.recordingUrl} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline">開く</a> : "-"],
                  ]}
                />
              </div>
            )}
          </Card>
          {pending && (
            <form action={rereadReception}>
              <input type="hidden" name="id" value={doc.id} />
              <button type="submit" className="w-full rounded-lg border border-line bg-panel px-3 py-2 text-xs text-ink-2 hover:bg-subtle">もう一度 AI で読み取る (直した内容は消えます)</button>
            </form>
          )}
          {pending && <p className="text-[11px] text-ink-3">読み取り: {providerLabel(ex._provider)}{ex._model ? ` (${String(ex._model)})` : ""}</p>}
        </div>
        <Card className="order-1 min-w-0 @4xl:order-2">
          {pending ? (
            <>
              <CardHeader title="内容を確かめて「登録する」を押してください" description={`入口: ${CHANNEL_LABEL[meta.channel] ?? meta.channel}。違うところは直せます。足りない項目があれば、押したときにお知らせします`} />
              {doc.status === "failed" && <div className="mb-4"><Note tone="warn">写真を読み取れませんでした。写真を見ながら、下の欄に入力して登録してください。</Note></div>}
              {aiWarnings.length > 0 && doc.status !== "failed" && (
                <div className="mb-4">
                  <Note tone="warn">
                    {aiWarnings.map((w, i) => (
                      <div key={i}>{w}</div>
                    ))}
                  </Note>
                </div>
              )}
              {review}
            </>
          ) : (
            <>
              <CardHeader title={doc.status === "confirmed" ? "登録済み" : "閉じた受付"} />
              {meta.decision ? (
                <div className="space-y-2 text-sm">
                  <p>
                    {RECEPTION_ACTION_LABEL[meta.decision.action]}
                    {meta.decision.href && meta.decision.label && (
                      <>
                        {" → "}
                        <Link href={meta.decision.href} className="font-medium text-accent hover:underline">{meta.decision.label}</Link>
                      </>
                    )}
                  </p>
                  {meta.decision.note && <p className="text-xs text-ink-2">理由: {meta.decision.note}</p>}
                  <p className="text-xs text-ink-3">{userName(meta.decision.by)} · {fmtDateTime(meta.decision.at)}</p>
                </div>
              ) : (
                <p className="text-sm text-ink-2">この受付は処理済みです。</p>
              )}
              <div className="mt-4">
                <Dl
                  items={[
                    ["お名前", f.customerName || "-"],
                    ["電話番号", f.phone || "-"],
                    ["住所", f.address || "-"],
                    ["用件", f.summary || "-"],
                  ]}
                />
              </div>
            </>
          )}
        </Card>
      </div>
    </div>
  );
}
