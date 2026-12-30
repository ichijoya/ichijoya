"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { CircleAlert } from "lucide-react";

/**
 * 登録の前の「その場の知らせ」(お客様のご要望 2026-12-30: 登録内容に不備がある場合は、その場でアラートを表示し、直してから登録できるように)。
 * 足りない項目を全部まとめて出し、項目を押すとその欄へ移る。確かめるだけでよいときは「この内容で登録する」で続けられる。
 * Esc・「直す」で閉じる。入力した内容はそのまま残る
 */
export interface CheckItem {
  /** 押したときに移る欄 (フォームの name か data-check の値) */
  key: string;
  text: string;
}

export function CheckDialog({ title, items = [], children, fixLabel = "直す", onFix, proceedLabel, onProceed }: { title: string; items?: CheckItem[]; children?: ReactNode; fixLabel?: string; onFix: (key?: string) => void; proceedLabel?: string; onProceed?: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    first.current?.focus();
  }, []);
  // トースト (z-100) より上に出す: 直前の「読み取りました」の知らせが見出しを隠さないように
  // 画面のいちばん外に出す (欄の幅で段組みを決める枠の中では、固定の表示が枠の中に収まってしまうため)
  return createPortal(
    <div className="fixed inset-0 z-[110] flex items-center justify-center bg-ink/40 p-4" data-testid="check-dialog">
      <div
        ref={box}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="check-dialog-title"
        className="max-h-[85vh] w-full max-w-md overflow-y-auto rounded-2xl border border-line bg-panel p-5 shadow-card"
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onFix();
          }
          if (e.key !== "Tab") return;
          const f = [...(box.current?.querySelectorAll<HTMLElement>("button, a[href], input") ?? [])];
          const at = f.indexOf(document.activeElement as HTMLElement);
          if (f.length && (e.shiftKey ? at <= 0 : at === f.length - 1)) {
            e.preventDefault();
            f[e.shiftKey ? f.length - 1 : 0].focus();
          }
        }}
      >
        <h2 id="check-dialog-title" className="flex items-start gap-2 text-base font-semibold text-ink">
          <CircleAlert className="mt-0.5 h-5 w-5 shrink-0 text-warn" aria-hidden />
          {title}
        </h2>
        {items.length > 0 && (
          <ul className="mt-3 space-y-2" data-testid="check-dialog-items">
            {items.map((i) => (
              <li key={`${i.key}:${i.text}`}>
                <button type="button" onClick={() => onFix(i.key)} className="w-full rounded-lg border border-critical/40 bg-critical-soft/40 px-3 py-2.5 text-left text-sm font-medium text-critical-ink hover:bg-critical-soft">
                  {i.text}
                </button>
              </li>
            ))}
          </ul>
        )}
        {children && <div className="mt-3 text-sm text-ink">{children}</div>}
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <button ref={first} type="button" onClick={() => onFix(items[0]?.key)} className={`min-h-11 rounded-lg px-4 text-sm font-medium ${onProceed ? "border border-line bg-panel text-ink hover:bg-subtle" : "bg-accent text-white hover:bg-accent-hover"}`} data-testid="check-dialog-fix">
            {fixLabel}
          </button>
          {onProceed && (
            <button type="button" onClick={onProceed} className="min-h-11 rounded-lg bg-accent px-4 text-sm font-medium text-white hover:bg-accent-hover" data-testid="check-dialog-proceed">
              {proceedLabel ?? "この内容で登録する"}
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** 知らせの項目の欄へ移る (フォームの name か data-check の欄。たたんだ欄は開く) */
export function focusCheckField(form: HTMLFormElement | null, key: string | undefined) {
  if (!form || !key) return;
  const el = form.querySelector<HTMLElement>(`[data-check="${key}"]`) ?? form.querySelector<HTMLElement>(`[name="${key}"]:not([type="hidden"])`);
  if (!el) return;
  for (let d = el.closest("details"); d; d = d.parentElement?.closest("details") ?? null) d.open = true;
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  const target = el.matches("input, select, textarea, button") ? el : el.querySelector<HTMLElement>("input:not([type='hidden']), select, textarea, button");
  target?.focus({ preventScroll: true });
}
