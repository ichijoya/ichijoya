/**
 * 「確認が必要な受付」の区分をやめ、どの経路の問い合わせもすべて問い合わせ一覧に入れる (お客様のご要望 2026-12-30)
 *   node scripts/tests/reception/all-in-list.test.mjs   (npm run test:reception)
 * 1. 登録の途中の問い合わせが残っていても、新しい問い合わせを登録できる (以前は確認待ちの受付が終わるまで進めなかった)
 * 2. 「登録する」1 回で、お客様の紐付け・新しいお客様の登録と問い合わせの登録がまとめて終わる (番号はそのまま・2 件にならない)
 * 3. 足りない項目は全部まとめて知らせ、入力した内容は残る
 * 4. 登録の途中の問い合わせを開くと登録の画面、ほかの画面で対応を進めた問い合わせは今までどおり
 * 5. LINE: 一覧に入り、続きは同じ問い合わせ・担当店舗を選んで登録
 * 6. 以前の「確認待ち」のまま残っている受付も一覧に入る
 * 7. 問い合わせではないものは一覧から外せる・営業の可能性の目印
 * データは一時フォルダーの JSON (サンプルデータ)。名前・住所・電話は架空。外部への送信・AI は使わない
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-all-in-list-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "all-in-list-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-all-in-list",
  TZ: "Asia/Tokyo",
});
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|AI_INTAKE_|PHONE_INTAKE_|AI_VOICE)/.test(k)) delete process.env[k];
process.chdir(work);
const stubs = path.join(root, "scripts/tests/ops-reports/stubs");
const jiti = createJiti(import.meta.url, {
  alias: {
    "next/navigation": path.join(stubs, "next-navigation.cjs"),
    "next/cache": path.join(stubs, "next-cache.cjs"),
    "@/lib/auth/session": path.join(stubs, "session.cjs"),
    "@": path.join(root, "src"),
    "server-only": path.join(root, "scripts/tests/maps/empty.cjs"),
  },
  moduleCache: true,
});
const imp = (p) => jiti.import(path.join(root, "src", p));

let pass = 0;
const fails = [];
const ok = (cond, msg) => {
  if (cond) {
    pass++;
    console.log("  ✓", msg);
  } else {
    fails.push(msg);
    console.log("  ✗", msg);
  }
};
const eq = (a, b, msg) => ok(JSON.stringify(a) === JSON.stringify(b), JSON.stringify(a) === JSON.stringify(b) ? msg : `${msg} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`);
const section = (t) => console.log(`\n■ ${t}`);

async function act(user, fn) {
  globalThis.__testUser = user;
  try {
    await fn();
    return { path: null, msg: null, err: null };
  } catch (e) {
    if (e && typeof e.digest === "string" && e.digest.startsWith("NEXT_REDIRECT")) {
      const u = new URL(e.url, "http://test.local");
      return { path: u.pathname, msg: u.searchParams.get("msg"), err: u.searchParams.get("err") };
    }
    throw e;
  } finally {
    globalThis.__testUser = undefined;
  }
}
const form = (obj) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null) fd.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
  return fd;
};

const store = await imp("lib/db/store.ts");
const R = await imp("lib/reception.ts");
const RA = await imp("lib/actions/reception.ts");
await store.syncDb();
const db = () => store.getDb();
const nowIso = new Date().toISOString();
const koshi = db().stores.find((s) => s.id === "koshi");
const koshiManager = db().users.find((u) => u.id === koshi.managerUserId && u.active);
const staff = db().users.find((u) => u.active && u.storeId === "koshi" && u.role === "store_staff" && u.id !== koshiManager?.id);
ok(staff, "サンプルデータ: 合志店の社員がいる");

const RI = await imp("lib/reception-inquiry.ts");
const RL = await imp("lib/reception-lookup.ts");
const IA = await imp("lib/actions/inquiries.ts");
const Q = await imp("lib/db/queries.ts");
const IN = await imp("lib/notify/inbound.ts");
const base = { kana: "", type: "individual", postalCode: "", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: nowIso, updatedAt: nowIso, storeId: "koshi" };
await store.mutate((d) => {
  d.customers.push({ ...base, id: "cust_al1", code: "C-AL1", name: "一覧 太郎", kana: "イチラン タロウ", phone: "090-0000-9101", address: "合志市みほん町1-2" });
  d.customers.push({ ...base, id: "cust_al2", code: "C-AL2", name: "一覧 別人", phone: "090-0000-9102", address: "合志市みほん町7-8", email: "ichiran@example.jp" });
});
const nishi = db().users.find((u) => u.active && u.storeId === "nishi" && u.role === "store_staff");
const newReception = async (user, text, extra = {}) => {
  const r = await act(user, () => RA.createReception(form({ source: "text", text, ...extra })));
  const doc = db().documents.find((d) => d.id === r.path?.split("/").pop());
  return { r, doc, inq: db().inquiries.find((i) => i.id === doc?.linkedId) };
};
const docOf = (id) => db().documents.find((d) => d.id === id);
const inqOf = (id) => db().inquiries.find((i) => i.id === id);
const count = () => db().inquiries.length;
const register = (user, id, v) => act(user, () => RA.registerReception(form({ id, intent: "inquiry", ...v })));

/* ================================================================== */
section("1. 登録の途中の問い合わせが残っていても、新しい問い合わせを登録できる");
let first;
{
  const before = count();
  const a = await newReception(staff, "一覧太郎様から電話。090-0000-9101。合志市みほん町1-2。和室6畳の表替え");
  first = a;
  eq([a.inq?.status, a.inq?.storeId, a.inq?.customerId, count()], ["new", "koshi", undefined, before + 1], "読み取っただけで問い合わせ一覧に「未対応」で入る");
  ok(Q.notificationsFor(staff).newInquiryIds.includes(a.inq.id), "未対応の件数 (ヘッダー・ベル) に入る");
  const b = await newReception(staff, "新規 花子様から電話。090-0000-9201。網戸 2枚");
  ok(b.r.path === `/inquiries/reception/${b.doc.id}` && b.doc.id !== a.doc.id && count() === before + 2, "前の内容が残っていても、次のメモの登録の画面に進む");
  const r = await register(staff, b.doc.id, { pick: "new", customerName: "新規 花子", phone: "090-0000-9201", summary: "網戸 2枚", media: "flyer", confirmedUncertain: "on" });
  ok(!r.err && r.path === `/inquiries/${b.inq.id}`, `登録のあとは登録した問い合わせの画面へ (前の受付へは進まない) (${r.msg ?? r.err})`);
  eq([docOf(a.doc.id).status, inqOf(a.inq.id).status], ["extracted", "new"], "残しておいた問い合わせはそのまま一覧にある");
}

/* ================================================================== */
section("2. 「登録する」1 回で、お客様と問い合わせの登録がまとめて終わる");
{
  const f = R.receptionFieldsOf(first.doc);
  const look = RL.receptionLookup(db(), staff, first.doc, f);
  eq(look.sureId, "cust_al1", "電話番号・住所が同じお客様が 1 人だけ → 初めから選んである");
  const picked = RL.receptionLookup(db(), staff, first.doc, f, { pickedId: "cust_al1" }).picked;
  ok(picked && picked.choice === "new" && !picked.cases.open.some((c) => c.id === first.inq.id), "登録の途中の問い合わせ自身は、案件の候補に出ない");
  const before = count();
  const custs = db().customers.length;
  const r = await register(staff, first.doc.id, { pick: "cust_al1", caseId: "new", customerName: "一覧 太郎", phone: "090-0000-9101", address: "合志市みほん町1-2", summary: "和室6畳の表替え", media: "repeat", storeId: "koshi", confirmedUncertain: "on" });
  const inq = inqOf(first.inq.id);
  eq([r.err, inq.customerId, inq.media, inq.number, count(), db().customers.length], [null, "cust_al1", "repeat", first.inq.number, before, custs], "登録済みのお客様: 同じ問い合わせ (番号もそのまま) にお客様と媒体が入る");
  eq([docOf(first.doc.id).status, RI.unfinishedReception(db(), inq)], ["confirmed", undefined], "登録が済んだ問い合わせは、ふつうの問い合わせの画面で開く");
  const again = await register(staff, first.doc.id, { pick: "cust_al1", summary: "x", media: "repeat" });
  ok(again.err && count() === before, "2 回押しても問い合わせは 1 件");

  const n = await newReception(staff, "番地 同じ様 合志市みほん町1-2 090-0000-9301 襖 1枚");
  const v = { pick: "new", customerName: "番地 同じ", phone: "090-0000-9301", address: "合志市みほん町1-2", summary: "襖 1枚", media: "unknown", confirmedUncertain: "on" };
  const c0 = db().customers.length;
  let r2 = await register(staff, n.doc.id, v);
  ok(/同じお客様の可能性/.test(r2.err ?? "") && db().customers.length === c0, "新しいお客様: 番地まで同じ住所のお客様がいれば、登録の前に確認する (二重登録を防ぐ)");
  r2 = await register(staff, n.doc.id, { ...v, confirmDuplicate: "on" });
  ok(!r2.err && db().customers.length === c0 + 1 && inqOf(n.inq.id).customerId === docOf(n.doc.id).extracted._customerCreated, `「別のお客様として登録する」→ 顧客と問い合わせを一度に登録 (${r2.msg ?? r2.err})`);
}

/* ================================================================== */
section("3. 足りない項目は全部まとめて知らせる・入力した内容は残る");
{
  const n = await newReception(staff, "用件だけのメモ。畳の相談");
  const r = await register(staff, n.doc.id, { summary: "", detail: "直した内容", customerName: "途中 一子", confirmedUncertain: "on" });
  ok(/^まだ登録できません/.test(r.err ?? "") && /お客様を選んで/.test(r.err) && /用件/.test(r.err) && /媒体/.test(r.err), `お客様・用件・媒体を 1 回で知らせる (${r.err})`);
  eq([r.path, R.receptionFieldsOf(docOf(n.doc.id)).detail, R.receptionFieldsOf(docOf(n.doc.id)).customerName], [`/inquiries/reception/${n.doc.id}`, "直した内容", "途中 一子"], "同じ画面のまま・入力した内容は残る");
  eq([inqOf(n.inq.id).contactName, inqOf(n.inq.id).status], ["途中 一子", "new"], "一覧の問い合わせにも直した内容が出る");
  const none = await register(staff, n.doc.id, { pick: "new", customerName: "", phone: "", address: "", summary: "畳の相談", media: "unknown", confirmedUncertain: "on" });
  ok(/お名前|1 つ/.test(none.err ?? "") && !docOf(n.doc.id).extracted._customerId, `お名前・電話番号・住所のどれもなければ、新しいお客様にしない (${none.err})`);
  const good = await register(staff, n.doc.id, { pick: "new", customerName: "途中 一子", summary: "畳の相談", media: "unknown", confirmedUncertain: "on" });
  ok(!good.err && inqOf(n.inq.id).customerId, `直してもう一度押すと登録できる (${good.msg ?? good.err})`);
}

/* ================================================================== */
section("4. 登録の途中の問い合わせ・対応を進めた問い合わせ");
{
  const a = await newReception(staff, "依頼 先様から電話。090-0000-9401。障子 3枚");
  eq(RI.unfinishedReception(db(), a.inq)?.id, a.doc.id, "登録の途中の問い合わせを開くと、登録の画面の続きから");
  await act(staff, () => IA.linkInquiryToCustomer(a.inq.id, "cust_al2"));
  eq([inqOf(a.inq.id).customerId, RI.unfinishedReception(db(), inqOf(a.inq.id))], ["cust_al2", undefined], "ほかの画面でお客様を紐付けた問い合わせは、ふつうの問い合わせの画面");
  const r = await register(staff, a.doc.id, { pick: "new", customerName: "別 名", summary: "上書き", media: "flyer", confirmedUncertain: "on" });
  ok(r.path === `/inquiries/${a.inq.id}` && inqOf(a.inq.id).summary !== "上書き" && inqOf(a.inq.id).customerId === "cust_al2", "開いたままの古い登録の画面から、進んだ問い合わせを上書きしない");
  const b = await newReception(staff, "対応済み様 090-0000-9402 網戸");
  const h = await (async () => { globalThis.__testUser = staff; try { return await IA.markInquiryHandled(b.inq.id); } finally { globalThis.__testUser = undefined; } })();
  ok(h.ok && !RI.unfinishedReception(db(), inqOf(b.inq.id)), "一覧の「対応済み」で片付けられる (登録の画面に戻さない)");
  // どの店舗の社員も登録できる (顧客・問い合わせの登録は全社員がすべての店舗)
  const c = await newReception(staff, "他店 確認様 090-0000-9403 襖 2枚");
  const o = await register(nishi, c.doc.id, { pick: "new", customerName: "他店 確認", phone: "090-0000-9403", summary: "襖 2枚", media: "unknown", storeId: "nishi", confirmedUncertain: "on" });
  ok(!o.err && inqOf(c.inq.id).customerId, `ほかの店舗の社員も一覧から開いて登録できる (${o.msg ?? o.err})`);
}

/* ================================================================== */
section("5. LINE: 一覧に入り、続きは同じ問い合わせ・担当店舗を選んで登録");
{
  const U = "U00000000000000000000000000al0001";
  const t = Date.now();
  const line = (id, text, at = t) => store.mutate((d) => IN.recordLineEvents(d, [{ type: "message", timestamp: at, source: { type: "user", userId: U }, message: { id, type: "text", text } }]));
  const before = count();
  await line("810001", "畳の表替えをお願いしたいです。6畳です");
  const doc = db().documents.find((d) => d.extracted?._lineUserId === U);
  const inq = inqOf(doc?.linkedId);
  eq([count(), inq?.status, inq?.channel, inq?.storeId, RI.unfinishedReception(db(), inq)?.id], [before + 1, "new", "line", "hq", doc.id], "未登録のお客様の LINE → 一覧に「未対応」(担当店舗を選ぶまで本部)");
  await line("810002", "名前は見本です。電話は 090-0000-9501", t + 1000);
  ok(count() === before + 1 && docOf(doc.id).extracted._text.includes("090-0000-9501"), "続きのメッセージは同じ問い合わせにまとめる");
  const admin = db().users.find((u) => u.active && u.role === "admin");
  let r = await register(admin, doc.id, { pick: "new", customerName: "見本 らいん", phone: "090-0000-9501", summary: "畳の表替え 6畳", media: "unknown", confirmedUncertain: "on" });
  ok(/担当店舗/.test(r.err ?? "") && !docOf(doc.id).extracted._customerId, "LINE は担当店舗を選んでいなければ、その場で知らせる (顧客もまだ作らない)");
  r = await register(admin, doc.id, { pick: "new", customerName: "見本 らいん", phone: "090-0000-9501", summary: "畳の表替え 6畳", media: "unknown", storeId: "chuo", confirmedUncertain: "on" });
  const done = inqOf(inq.id);
  eq([r.err, done.storeId, count(), db().customers.find((c) => c.id === done.customerId)?.lineId], [null, "chuo", before + 1, U], `担当店舗を選んで登録・お客様に LINE も登録 (${r.msg})`);
}

/* ================================================================== */
section("6. 以前の「確認待ち」のまま残っている受付も一覧に入る");
{
  await store.mutate((d) => {
    d.documents.push({ id: "doc_old_rcp", kind: "reception", fileName: "受付", status: "extracted", storeId: "koshi", uploadedBy: staff.id, uploadedAt: nowIso, confidence: 0.5, extracted: { summary: "以前の受付の内容", customerName: "以前 残り", _source: "text", _channel: "phone", _text: "以前の受付の内容" } });
  });
  const before = count();
  RI.triggerReceptionInquiries();
  for (let i = 0; i < 50 && !docOf("doc_old_rcp").linkedId; i++) await new Promise((r) => setTimeout(r, 20));
  const inq = inqOf(docOf("doc_old_rcp").linkedId);
  eq([count(), inq?.summary, inq?.contactName, inq?.status, RI.receptionsWithoutInquiry(db()).length], [before + 1, "以前の受付の内容", "以前 残り", "new", 0], "取り残しなく問い合わせ一覧に入る");
}

/* ================================================================== */
section("7. 問い合わせではないものは一覧から外せる");
{
  const a = await newReception(staff, "光回線の営業の電話でした");
  eq(R.receptionFieldsOf(a.doc).callType, "sales", "営業の電話の判定 (一覧に「営業の可能性」の目印)");
  const r = await act(staff, () => RA.registerReception(form({ id: a.doc.id, intent: "dismiss", dismissNote: "営業" })));
  ok(r.path === "/inquiries" && inqOf(a.inq.id).deleted && docOf(a.doc.id).status === "discarded" && !Q.notificationsFor(staff).newInquiryIds.includes(a.inq.id), "「一覧から外す」→ 一覧・未対応の件数から消える (削除済みとして記録は残る)");
}

/* ================================================================== */
section("8. 画面・通知に「確認が必要な受付」を出さない");
{
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : /\.(ts|tsx)$/.test(e.name) ? [path.join(dir, e.name)] : []));
  const code = walk(path.join(root, "src")).map((p) => [path.relative(root, p), fs.readFileSync(p, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")]);
  eq(code.filter(([, s]) => /確認が必要な受付|nextPendingReception|pendingReceptionIds|\?need=1/.test(s)).map(([p]) => p), [], "区分・件数の表示と、登録の前に別の受付へ進ませる動きが残っていない");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
fs.rmSync(work, { recursive: true, force: true });
