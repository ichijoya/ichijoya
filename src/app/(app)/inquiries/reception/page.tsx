import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canAccessStore, canEditCaseStore, canSeeAllStores, scopeByStore } from "@/lib/auth/permissions";
import { aiStatus, voiceEnabled } from "@/lib/ai/provider";
import { createReception } from "@/lib/actions/reception";
import { RECEPTION_CHANNELS } from "@/lib/constants";
import { caseSummary } from "@/lib/case-group";
import { fmtDateTime, toDateKey } from "@/lib/format";
import type { Channel } from "@/lib/db/types";
import { RECEPTION_ACTION_LABEL, isPendingReception, receptionFieldsOf, receptionHref, receptionMetaOf, receptionTitle } from "@/lib/reception";
import { ReceptionInput } from "@/components/reception/ReceptionInput";
import { Card, CardHeader, Flash, LinkButton, PageHeader } from "@/components/ui";
import { sampleAllowed } from "@/lib/ai/sample";

export const maxDuration = 60;

/**
 * 問合せ登録の入口: 手書きメモの写真・話して入力・通話の録音 → AI の読み取り → 問い合わせ一覧に入る → 登録の画面で確かめて「登録する」。
 * どの経路の問い合わせも一覧に入るので、ここには登録の途中のものを並べない (お客様のご要望 2026-12-30。src/lib/reception-inquiry.ts)
 */
export default async function ReceptionPage({ searchParams }: { searchParams: Promise<{ msg?: string; err?: string; customer?: string; caseId?: string; channel?: string }> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const ai = aiStatus();
  const recent = scopeByStore(user, db.documents)
    .filter((d) => d.kind === "reception" && !isPendingReception(d))
    .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt))
    .slice(0, 20);
  // 案件の画面の「この案件に問い合わせを追加」から開いたとき: 案件とお客様が決まっている (お客様のご要望 2026-11-26「■5」)
  const presetCase = sp.caseId ? caseSummary(db, sp.caseId, toDateKey(new Date())) : undefined;
  // 顧客の画面の「メモを撮影して問い合わせ」から開いたとき: お客様が決まっている (お客様のご要望 2026-11-24「■6」)
  const presetCustomerId = sp.customer ?? presetCase?.customerId;
  const preset = presetCustomerId ? db.customers.find((c) => c.id === presetCustomerId && canEditCaseStore(user, c.storeId)) : undefined;
  const caseForInput = presetCase && preset && presetCase.customerId === preset.id ? presetCase : undefined;
  const defaultChannel = sp.channel && (RECEPTION_CHANNELS as readonly string[]).includes(sp.channel) ? (sp.channel as Channel) : "phone";

  return (
    <div className="max-w-2xl">
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader
        title="問合せ登録"
        description="手書きのメモを撮影すると、AI がお名前・住所・電話・用件を読み取ります (話して入力・通話の録音もここから)"
        back={preset ? { href: `/customers/${preset.id}`, label: `${preset.name} 様` } : { href: "/inquiries", label: "問い合わせ一覧" }}
        actions={<LinkButton href={preset ? `/inquiries/new?customerId=${preset.id}${caseForInput ? `&caseId=${caseForInput.id}` : ""}` : "/inquiries/new"} variant="secondary" size="sm">手入力で登録</LinkButton>}
      />
      <Card>
        {preset && <CardHeader title={`${preset.name} 様の問合せ`} />}
        {preset && (
          <div className="mb-3 rounded-lg bg-accent-soft px-3 py-2 text-xs text-accent-ink" data-testid="reception-preset">
            お客様: <span className="font-semibold">{preset.name} 様</span> ({preset.code}{preset.address ? ` · ${preset.address}` : ""})
            {caseForInput && <> · 案件 <span className="font-semibold">{caseForInput.number}</span> ({caseForInput.title}) に追加</>}
          </div>
        )}
        <ReceptionInput
          action={createReception}
          stores={db.stores.map((s) => ({ id: s.id, name: s.name }))}
          defaultStoreId={preset && canAccessStore(user, preset.storeId) ? preset.storeId : user.storeId}
          canChooseStore={canSeeAllStores(user)}
          aiEnabled={ai.enabled}
          sampleAllowed={sampleAllowed()}
          voice={voiceEnabled()}
          customer={preset ? { id: preset.id, name: preset.name } : undefined}
          caseId={caseForInput?.id}
          defaultChannel={defaultChannel}
        />
      </Card>
      {recent.length > 0 && !preset && (
        <details className="mt-4 rounded-xl border border-line bg-panel px-4 py-3" data-testid="reception-recent">
          <summary className="cursor-pointer text-xs text-ink-2">最近登録したメモ</summary>
          <ul className="mt-2 divide-y divide-line text-sm">
            {recent.map((d) => {
              const meta = receptionMetaOf(d);
              return (
                <li key={d.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-2">
                  <span className="text-xs text-ink-3 tnum">{fmtDateTime(meta.call?.startedAt ?? d.uploadedAt)}</span>
                  <Link href={receptionHref(d.id)} className="min-w-0 flex-1 text-ink hover:text-accent">{receptionTitle(receptionFieldsOf(d))}</Link>
                  {meta.decision?.href ? (
                    <Link href={meta.decision.href} className="text-xs text-accent hover:underline">{meta.decision.label ?? RECEPTION_ACTION_LABEL[meta.decision.action]}</Link>
                  ) : (
                    <span className="text-xs text-ink-3">{meta.decision ? RECEPTION_ACTION_LABEL[meta.decision.action] : ""}</span>
                  )}
                </li>
              );
            })}
          </ul>
        </details>
      )}
    </div>
  );
}
