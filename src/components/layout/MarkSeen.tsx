"use client";

import { useEffect } from "react";
import { addSeen, announceStorageKey, seenStorageKey } from "./seen-store";

/** この画面で確認したことになる通知のキーを確認済みにする (画面の場所だけでは決まらない記録。例: 登録の途中の問い合わせは登録の画面で開く)。
 * いま開いている記録なので、「新しく届いた」のトーストでも知らせない (自分で撮影したメモを「未対応の問い合わせ」と知らせないように)。表示なし */
export function MarkSeen({ userId, keys }: { userId: string; keys: string[] }) {
  const joined = keys.join("\n");
  useEffect(() => {
    if (!joined) return;
    addSeen(announceStorageKey(userId), joined.split("\n"));
    addSeen(seenStorageKey(userId), joined.split("\n"));
  }, [userId, joined]);
  return null;
}
