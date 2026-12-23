import { env } from "cloudflare:workers";

export const dynamic = "force-dynamic";

type MenuRow = { id: number; name: string; description: string; price: number; available: number };
type RoundRow = { id: number; title: string; restaurantId: number | null; orderDate: string; closesAt: string; status: "open" | "closed" };

const MAX_BODY_BYTES = 65536;

function jsonResponse(data: unknown, init?: ResponseInit) {
  const headers = new Headers(init?.headers);
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "same-origin");
  return Response.json(data, { ...init, headers });
}

function db() {
  if (!env.DB) throw new Error("資料庫目前無法使用，請稍後再試。");
  return env.DB;
}

function taipeiDate(date = new Date()) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Taipei" }).format(date);
}

function displayTime(value: string) {
  return new Intl.DateTimeFormat("zh-TW", { timeZone: "Asia/Taipei", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(value));
}

async function isAdmin(request: Request) {
  const secret = env.LUNCH_ADMIN_CODE;
  const provided = request.headers.get("x-admin-code");
  if (!secret || !provided) return false;
  const encoder = new TextEncoder();
  const [providedDigest, secretDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(secret)),
  ]);
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(providedDigest, secretDigest);
  }
  const a = new Uint8Array(providedDigest);
  const b = new Uint8Array(secretDigest);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function menuRestaurantId(database: D1Database, body: Record<string, unknown>) {
  if (body.restaurantId !== undefined) {
    const id = Number(body.restaurantId);
    if (!Number.isInteger(id) || id < 1) return null;
    const restaurant = await database.prepare("SELECT id FROM restaurants WHERE id = ?").bind(id).first<{ id: number }>();
    return restaurant?.id ?? null;
  }
  // Existing clients may still send a group ID; the menu remains restaurant-owned.
  const roundId = Number(body.roundId);
  if (!Number.isInteger(roundId) || roundId < 1) return null;
  return (await database.prepare("SELECT restaurant_id AS restaurantId FROM order_rounds WHERE id = ?").bind(roundId).first<{ restaurantId: number | null }>())?.restaurantId ?? null;
}

async function ensureStarterData(database: D1Database) {
  const date = taipeiDate();
  let round = await database.prepare("SELECT id, title, status FROM order_rounds WHERE order_date = ? ORDER BY id DESC LIMIT 1").bind(date).first<{ id: number; title: string; status: "open" | "closed" }>();
  if (!round) {
    const previous = await database.prepare("SELECT id FROM order_rounds ORDER BY id DESC LIMIT 1").first<{ id: number }>();
    if (previous) await database.prepare("UPDATE menu_items SET round_id = ? WHERE round_id IS NULL").bind(previous.id).run();
    const close = `${date}T10:30:00+08:00`;
    await database.prepare("INSERT INTO order_rounds (title, order_date, closes_at, status) SELECT '尚未設定今日團購', ?, ?, 'closed' WHERE NOT EXISTS (SELECT 1 FROM order_rounds WHERE order_date = ?)").bind(date, close, date).run();
    round = await database.prepare("SELECT id, title, status FROM order_rounds WHERE order_date = ? ORDER BY id DESC LIMIT 1").bind(date).first<{ id: number; title: string; status: "open" | "closed" }>();
    if (round) await database.prepare("UPDATE menu_items SET round_id = ? WHERE round_id IS NULL").bind(round.id).run();
  } else {
    const [, month, day] = date.split("-").map(Number);
    const defaultTitle = `${month}/${day} 午餐團購`;
    if (round.title === defaultTitle && round.status === "open") {
      await database.prepare("UPDATE order_rounds SET title = '尚未設定今日團購', restaurant_id = NULL, status = 'closed' WHERE id = ?").bind(round.id).run();
    }
  }
}

async function getSnapshot(database: D1Database, request: Request, includeOrders: boolean) {
  const requestedRoundId = new URL(request.url).searchParams.get("roundId");
  let round: RoundRow | null = null;
  if (requestedRoundId) {
    const id = Number(requestedRoundId);
    if (!Number.isInteger(id) || id < 1) return jsonResponse({ error: "團購連結不正確。" }, { status: 400 });
    round = await database.prepare("SELECT id, title, restaurant_id AS restaurantId, order_date AS orderDate, closes_at AS closesAt, status FROM order_rounds WHERE id = ?").bind(id).first<RoundRow>();
  } else {
    await ensureStarterData(database);
    round = await database.prepare("SELECT id, title, restaurant_id AS restaurantId, order_date AS orderDate, closes_at AS closesAt, status FROM order_rounds WHERE order_date = ? ORDER BY id DESC LIMIT 1").bind(taipeiDate()).first<RoundRow>();
  }
  if (!round) return jsonResponse({ error: "找不到這個團購，請確認點餐連結。" }, { status: 404 });
  const openRounds = await database.prepare("SELECT id, closes_at AS closesAt FROM order_rounds WHERE status = 'open'").all<{ id: number; closesAt: string }>();
  const expiredIds = openRounds.results.filter(item => Date.now() >= Date.parse(item.closesAt)).map(item => item.id);
  if (expiredIds.length) await database.batch(expiredIds.map(id => database.prepare("UPDATE order_rounds SET status = 'closed' WHERE id = ?").bind(id)));
  if (round.status === "open" && Date.now() >= Date.parse(round.closesAt)) round.status = "closed";
  const menu = round.restaurantId === null ? { results: [] as MenuRow[] } : await database.prepare("SELECT m.id, m.name, m.description, m.price, COALESCE(a.available, 1) AS available FROM restaurant_menu_items m LEFT JOIN round_menu_availability a ON a.menu_item_id = m.id AND a.round_id = ? WHERE m.restaurant_id = ? AND m.active = 1 ORDER BY m.id").bind(round.id, round.restaurantId).all<MenuRow>();
  const summary = await database.prepare("SELECT COUNT(DISTINCT o.account) AS count, COUNT(DISTINCT o.id) AS orderCount, COALESCE(SUM(oi.quantity), 0) AS mealCount, COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS total FROM orders o LEFT JOIN order_items oi ON oi.order_id = o.id WHERE o.round_id = ?").bind(round.id).first<{ count: number; orderCount: number; mealCount: number; total: number }>();
  let rounds: (RoundRow & { orderCount: number; personCount: number; mealCount: number; orderTotal: number })[] = [];
  if (includeOrders) {
    const result = await database.prepare(
      `WITH recent AS (
         SELECT id, title, restaurant_id AS restaurantId, order_date AS orderDate, closes_at AS closesAt, status
         FROM order_rounds
         ORDER BY order_date DESC, id DESC
         LIMIT 100
       )
       SELECT r.id, r.title, r.restaurantId, r.orderDate, r.closesAt, r.status,
         COUNT(DISTINCT o.id) AS orderCount,
         COUNT(DISTINCT o.account) AS personCount,
         COALESCE(SUM(oi.quantity), 0) AS mealCount,
         COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS orderTotal
       FROM recent r
       LEFT JOIN orders o ON o.round_id = r.id
       LEFT JOIN order_items oi ON oi.order_id = o.id
       GROUP BY r.id, r.title, r.restaurantId, r.orderDate, r.closesAt, r.status
       ORDER BY r.orderDate DESC, r.id DESC`
    ).all<RoundRow & { orderCount: number; personCount: number; mealCount: number; orderTotal: number }>();
    rounds = result.results.map(item => ({ ...item, status: item.status === "open" && Date.now() >= Date.parse(item.closesAt) ? "closed" : item.status }));
  }
  let restaurants: { id: number; name: string; menuCount: number }[] = [];
  if (includeOrders) {
    restaurants = (await database.prepare("SELECT r.id, r.name, COUNT(m.id) AS menuCount FROM restaurants r LEFT JOIN restaurant_menu_items m ON m.restaurant_id = r.id AND m.active = 1 GROUP BY r.id ORDER BY r.name").all<{ id: number; name: string; menuCount: number }>()).results;
  }
  let orders: unknown[] = [];
  if (includeOrders) {
    const rows = await database.prepare("SELECT o.id, o.employee_name AS name, o.account, o.note, o.status, COALESCE(oi.item_name, i.name) AS itemName, oi.quantity, oi.unit_price AS price FROM orders o LEFT JOIN order_items oi ON oi.order_id = o.id LEFT JOIN menu_items i ON i.id = oi.menu_item_id WHERE o.round_id = ? ORDER BY o.created_at DESC, o.id").bind(round.id).all<{ id: string; name: string; account: string; note: string; status: "new" | "received"; itemName: string | null; quantity: number | null; price: number | null }>();
    const byId = new Map<string, { id: string; name: string; account: string; note: string; status: "new" | "received"; items: { name: string; quantity: number; price: number }[]; total: number }>();
    for (const row of rows.results) {
      let order = byId.get(row.id);
      if (!order) { order = { id: row.id, name: row.name, account: row.account, note: row.note, status: row.status, items: [], total: 0 }; byId.set(row.id, order); }
      if (row.itemName && row.quantity && row.price !== null) { order.items.push({ name: row.itemName, quantity: row.quantity, price: row.price }); order.total += row.quantity * row.price; }
    }
    orders = [...byId.values()];
  }
  return jsonResponse({ round, menu: menu.results, personCount: summary?.count ?? 0, orderCount: summary?.orderCount ?? 0, mealCount: summary?.mealCount ?? 0, orderTotal: summary?.total ?? 0, orders, rounds, restaurants }, { headers: { "cache-control": "no-store" } });
}

export async function GET(request: Request) {
  try {
    const database = db();
    if (new URL(request.url).searchParams.get("view") === "restaurants") {
      if (!(await isAdmin(request))) return jsonResponse({ error: "請先登入點餐後台，再管理餐廳與菜單。" }, { status: 401 });
      const restaurants = (await database.prepare("SELECT r.id, r.name, COUNT(m.id) AS menuCount FROM restaurants r LEFT JOIN restaurant_menu_items m ON m.restaurant_id = r.id AND m.active = 1 GROUP BY r.id ORDER BY r.name").all<{ id: number; name: string; menuCount: number }>()).results;
      const requested = new URL(request.url).searchParams.get("restaurantId");
      const restaurant = requested ? restaurants.find(item => item.id === Number(requested)) : restaurants[0] ?? null;
      if (requested && !restaurant) return jsonResponse({ error: "找不到這家餐廳，請從餐廳列表重新選擇。" }, { status: 404 });
      const menu = restaurant ? (await database.prepare("SELECT id, name, description, price FROM restaurant_menu_items WHERE restaurant_id = ? AND active = 1 ORDER BY id").bind(restaurant.id).all()).results : [];
      return jsonResponse({ restaurants, restaurant, menu }, { headers: { "cache-control": "no-store" } });
    }
    if (new URL(request.url).searchParams.get("view") === "list") {
      const result = await database.prepare("SELECT id, title, order_date AS orderDate, closes_at AS closesAt FROM order_rounds WHERE status = 'open' AND restaurant_id IS NOT NULL ORDER BY order_date, closes_at, id").all<{ id: number; title: string; orderDate: string; closesAt: string }>();
      return jsonResponse({ rounds: result.results.filter(round => Date.parse(round.closesAt) > Date.now()) }, { headers: { "cache-control": "no-store" } });
    }
    return await getSnapshot(database, request, await isAdmin(request));
  }
  catch (error) {
    if (error instanceof Error && error.message === "資料庫目前無法使用，請稍後再試。") return jsonResponse({ error: error.message }, { status: 503 });
    const errorId = crypto.randomUUID().slice(0, 8);
    console.error("ordering-read", errorId, error);
    return jsonResponse({ error: `無法載入點餐資料。請重新整理後再試；若持續失敗，請提供錯誤編號 ${errorId} 給系統管理者。`, errorId }, { status: 503 });
  }
}

export async function POST(request: Request) {
  try {
    const contentType = (request.headers.get("content-type") || "").trim().toLowerCase();
    if (!contentType.startsWith("application/json")) {
      return jsonResponse({ error: "請使用 application/json 格式送出請求。" }, { status: 415 });
    }
    const contentLength = Number(request.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
      return jsonResponse({ error: "請求內容過大。" }, { status: 413 });
    }
    const rawBuffer = await request.arrayBuffer();
    if (rawBuffer.byteLength > MAX_BODY_BYTES) {
      return jsonResponse({ error: "請求內容過大。" }, { status: 413 });
    }
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(new TextDecoder().decode(rawBuffer));
    } catch {
      return jsonResponse({ error: "請求格式不正確，請提供有效的 JSON 內容。" }, { status: 400 });
    }
    if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
      return jsonResponse({ error: "請求格式不正確，請提供 JSON 物件。" }, { status: 400 });
    }
    const body = parsedBody as Record<string, unknown>;
    const database = db();
    const action = body.action;
    if (action === "admin-check") {
      if (!env.LUNCH_ADMIN_CODE) return jsonResponse({ error: "管理功能尚未設定，請聯絡系統管理者。" }, { status: 503 });
      if (!(await isAdmin(request))) return jsonResponse({ error: "管理碼不正確。" }, { status: 401 });
      return jsonResponse({ ok: true });
    }
    if (action !== "place-order" && !(await isAdmin(request))) return jsonResponse({ error: "管理驗證未通過。請重新輸入管理碼並登入後台，再執行此操作。" }, { status: 401 });

    if (action === "create-restaurant") {
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (!name || name.length > 100) return jsonResponse({ error: "請輸入 1～100 個字的餐廳名稱，例如自訂的健康餐、飲料店或麵店。" }, { status: 400 });
      const created = await database.prepare("INSERT INTO restaurants (name) VALUES (?) ON CONFLICT(name) DO NOTHING RETURNING id").bind(name).first<{ id: number }>();
      if (!created) return jsonResponse({ error: `「${name}」已存在，請從餐廳列表選擇它來管理菜單。` }, { status: 409 });
      return jsonResponse({ ok: true, restaurantId: created.id });
    }
    if (action === "create-round") {
      const selectedId = Number(body.restaurantId);
      const selectedName = typeof body.title === "string" ? body.title.trim() : "";
      const restaurant = body.restaurantId !== undefined
        ? Number.isInteger(selectedId) && selectedId > 0 ? await database.prepare("SELECT id, name FROM restaurants WHERE id = ?").bind(selectedId).first<{ id: number; name: string }>() : null
        : await database.prepare("SELECT id, name FROM restaurants WHERE name = ?").bind(selectedName).first<{ id: number; name: string }>();
      if (!restaurant) return jsonResponse({ error: "請選擇已建立的餐廳；自訂餐廳請先到「餐廳／菜單管理」新增。", field: "restaurantId" }, { status: 400 });
      const title = restaurant.name;
      const restaurantId = restaurant.id;
      const orderDate = typeof body.orderDate === "string" ? body.orderDate : "";
      const deadline = typeof body.deadline === "string" ? body.deadline : "";
      if (!title) return jsonResponse({ error: "店家名稱尚未填寫。請選擇一家店，或輸入店家名稱。", field: "title" }, { status: 400 });
      const parsedDate = new Date(`${orderDate}T00:00:00Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(orderDate) || !Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== orderDate) return jsonResponse({ error: "團購日期不正確。請使用日期欄位選擇有效日期。", field: "orderDate" }, { status: 400 });
      if (orderDate < taipeiDate()) return jsonResponse({ error: `團購日期 ${orderDate} 已過期。請選擇今天（${taipeiDate()}）或之後的日期。`, field: "orderDate" }, { status: 400 });
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(deadline)) return jsonResponse({ error: "截止時間不正確。請輸入 00:00～23:59 的時間，例如 13:30。", field: "deadline" }, { status: 400 });
      const closesAt = `${orderDate}T${deadline}:00+08:00`;
      if (!Number.isFinite(Date.parse(closesAt))) return jsonResponse({ error: "請填寫有效的日期與截止時間。" }, { status: 400 });
      const reusable = await database.prepare("SELECT r.id FROM order_rounds r WHERE r.order_date = ? AND r.title = '尚未設定今日團購' AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.round_id = r.id) AND NOT EXISTS (SELECT 1 FROM menu_items m WHERE m.round_id = r.id) ORDER BY r.id DESC LIMIT 1").bind(orderDate).first<{ id: number }>();
      if (reusable) {
        await database.prepare("UPDATE order_rounds SET title = ?, restaurant_id = ?, closes_at = ?, status = 'closed' WHERE id = ?").bind(title, restaurantId, closesAt, reusable.id).run();
        return jsonResponse({ ok: true, roundId: reusable.id });
      }
      const created = await database.prepare("INSERT INTO order_rounds (title, restaurant_id, order_date, closes_at, status) VALUES (?, ?, ?, ?, 'closed') RETURNING id").bind(title, restaurantId, orderDate, closesAt).first<{ id: number }>();
      if (!created) throw new Error("建立團購失敗，請再試一次。");
      return jsonResponse({ ok: true, roundId: created.id });
    }

    if (action === "place-order") {
      const name = typeof body.name === "string" ? body.name.trim().slice(0, 60) : "";
      const account = typeof body.account === "string" ? body.account.trim().slice(0, 80) : "";
      const note = typeof body.note === "string" ? body.note.trim().slice(0, 160) : "";
      const items = Array.isArray(body.items) ? body.items as { menuItemId?: unknown; quantity?: unknown }[] : [];
      if (!name) return jsonResponse({ error: "姓名尚未填寫。請輸入姓名後再送出訂單。" }, { status: 400 });
      if (!account) return jsonResponse({ error: "帳號尚未填寫。請輸入帳號後再送出訂單。" }, { status: 400 });
      if (!items.length) return jsonResponse({ error: "尚未選擇餐點。請將至少一項餐點的數量設為 1 以上。" }, { status: 400 });
      if (items.length > 30) return jsonResponse({ error: "一張訂單最多可選擇 30 種餐點。請減少餐點種類後再送出。" }, { status: 400 });
      const roundId = Number(body.roundId);
      if (!Number.isInteger(roundId) || roundId < 1) return jsonResponse({ error: "點餐連結不正確。" }, { status: 400 });
      const requestId = typeof body.requestId === "string" ? body.requestId : crypto.randomUUID();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) return jsonResponse({ error: "送出識別碼不正確。請重新整理後再試。" }, { status: 400 });
      const mode = body.mode === "append" || body.mode === "replace" ? body.mode : "new";
      const replaceOrderId = mode === "replace" && typeof body.replaceOrderId === "string" ? body.replaceOrderId : "";
      const fingerprint = JSON.stringify({ roundId, name, account, note, items, mode, replaceOrderId });
      const completed = await database.prepare("SELECT fingerprint, order_id AS orderId FROM order_requests WHERE id = ?").bind(requestId).first<{ fingerprint: string; orderId: string }>();
      if (completed) return completed.fingerprint === fingerprint ? jsonResponse({ ok: true, orderId: completed.orderId, replayed: true }) : jsonResponse({ error: "這次送出的內容與原操作不同。請重新整理並確認訂單後再送出。" }, { status: 409 });
      if (mode === "replace") {
        // The unguessable order ID is a receipt held only by its submitting browser and admins.
        const own = await database.prepare("SELECT id FROM orders WHERE id = ? AND round_id = ? AND account = ?").bind(replaceOrderId, roundId, account).first();
        if (!own) return jsonResponse({ error: "無法驗證這筆訂單的修改權限。請使用原本點餐的瀏覽器，或聯絡管理者。" }, { status: 403 });
      } else if (mode === "new") {
        const existing = await database.prepare("SELECT id FROM orders WHERE round_id = ? AND account = ? LIMIT 1").bind(roundId, account).first();
        if (existing) {
          const replay = await database.prepare("SELECT fingerprint, order_id AS orderId FROM order_requests WHERE id = ?").bind(requestId).first<{ fingerprint: string; orderId: string }>();
          if (replay?.fingerprint === fingerprint) return jsonResponse({ ok: true, orderId: replay.orderId, replayed: true });
          return jsonResponse({ error: "這個帳號已在本團下單。若要額外訂購，請選擇「追加這份訂單」；若要修改，請使用本機訂單的修改按鈕，或聯絡管理者。", code: "duplicate-order" }, { status: 409 });
        }
      }
      const round = await database.prepare("SELECT id, restaurant_id AS restaurantId, status, closes_at AS closesAt FROM order_rounds WHERE id = ?").bind(roundId).first<{ id: number; restaurantId: number | null; status: "open" | "closed"; closesAt: string }>();
      if (!round) return jsonResponse({ error: "找不到這張團購訂單。請向管理者索取正確的點餐連結。" }, { status: 404 });
      if (Date.now() >= Date.parse(round.closesAt)) return jsonResponse({ error: `這團已於 ${displayTime(round.closesAt)} 截止，無法送出訂單。請聯絡管理者調整截止時間。` }, { status: 409 });
      if (round.status !== "open") return jsonResponse({ error: "這團目前關閉中。請聯絡管理者開放點餐後再送出。" }, { status: 409 });
      if (round.restaurantId === null) return jsonResponse({ error: "這團尚未指定店家。請聯絡管理者先設定店家與菜單。" }, { status: 409 });
      const requestedItems: { menuItemId: number; quantity: number }[] = [];
      const seenItems = new Set<number>();
      for (const line of items) {
        const id = Number(line.menuItemId); const quantity = Number(line.quantity);
        if (!Number.isInteger(id) || id < 1 || !Number.isInteger(quantity) || quantity < 1 || quantity > 20 || seenItems.has(id)) return jsonResponse({ error: "每項餐點限 1～20 份，且同一餐點不能重複列入。請調整數量後再送出。" }, { status: 400 });
        seenItems.add(id);
        requestedItems.push({ menuItemId: id, quantity });
      }
      const menuRows = (await database.prepare(
        `SELECT m.id, m.name, m.description, m.price, COALESCE(a.available, 1) AS available
         FROM json_each(?) req
         JOIN restaurant_menu_items m ON m.id = req.value
         LEFT JOIN round_menu_availability a ON a.menu_item_id = m.id AND a.round_id = ?
         WHERE m.restaurant_id = ? AND m.active = 1`
      ).bind(JSON.stringify(requestedItems.map(item => item.menuItemId)), round.id, round.restaurantId).all<MenuRow>()).results;
      const menuById = new Map(menuRows.map(row => [row.id, row]));
      const normalized: { item: MenuRow; quantity: number }[] = [];
      for (const { menuItemId, quantity } of requestedItems) {
        const item = menuById.get(menuItemId);
        if (!item) return jsonResponse({ error: "所選餐點已從這家店的菜單移除。請重新整理頁面並重新選餐。" }, { status: 409 });
        if (!item.available) return jsonResponse({ error: `「${item.name}」已售完。請將此餐點數量設為 0，或重新整理後改選其他餐點。` }, { status: 409 });
        normalized.push({ item, quantity });
      }
      const orderId = mode === "replace" ? replaceOrderId : crypto.randomUUID();
      // D1 batch is a transaction. Admit the request against current database state,
      // then gate every write on that admission. JSON keeps 30 meals below D1's
      // per-statement parameter limit. No snapshots are written before admission.
      const admitted = "EXISTS (SELECT 1 FROM order_requests WHERE id = ? AND order_id = ?)";
      const ownership = mode === "replace"
        ? "EXISTS (SELECT 1 FROM orders WHERE id = ? AND round_id = ? AND account = ?)"
        : mode === "new"
          ? "NOT EXISTS (SELECT 1 FROM orders WHERE round_id = ? AND account = ?)"
          : "1";
      const ownershipArgs = mode === "replace" ? [orderId, round.id, account] : mode === "new" ? [round.id, account] : [];
      const statements: D1PreparedStatement[] = [
        database.prepare(`INSERT INTO order_requests (id, fingerprint, order_id)
          SELECT ?, ?, CASE WHEN EXISTS (
            SELECT 1 FROM order_rounds r
            WHERE r.id = ? AND r.restaurant_id = ? AND r.status = 'open'
              AND julianday(r.closes_at) > julianday('now')
              AND (SELECT COUNT(*) FROM json_each(?) requested
                JOIN restaurant_menu_items m ON m.id = json_extract(requested.value, '$.id')
                LEFT JOIN round_menu_availability a ON a.menu_item_id = m.id AND a.round_id = r.id
                WHERE m.restaurant_id = r.restaurant_id AND m.active = 1 AND COALESCE(a.available, 1) = 1
                  AND m.name = json_extract(requested.value, '$.name')
                  AND m.description = json_extract(requested.value, '$.description')
                  AND m.price = json_extract(requested.value, '$.price')) = ?
          ) AND ${ownership} THEN ? ELSE '' END`).bind(requestId, fingerprint, round.id, round.restaurantId, JSON.stringify(normalized.map(({ item }) => item)), normalized.length, ...ownershipArgs, orderId),
      ];
      if (mode === "replace") statements.push(
        database.prepare(`UPDATE orders SET employee_name = ?, note = ?, status = 'new' WHERE id = ? AND ${admitted}`).bind(name, note, orderId, requestId, orderId),
        database.prepare(`DELETE FROM order_items WHERE order_id = ? AND ${admitted}`).bind(orderId, requestId, orderId),
      );
      else statements.push(database.prepare(`INSERT INTO orders (id, round_id, employee_name, account, note, status) SELECT ?, ?, ?, ?, ?, 'new' WHERE ${admitted}`).bind(orderId, round.id, name, account, note, requestId, orderId));
      for (const { item, quantity } of normalized) statements.push(
        database.prepare(`INSERT INTO menu_items (round_id, name, description, price, available) SELECT ?, ?, ?, ?, 1 WHERE ${admitted}`).bind(round.id, item.name, item.description, item.price, requestId, orderId),
        // The preceding insert is the newest snapshot in this serialized batch.
        database.prepare(`INSERT INTO order_items (order_id, menu_item_id, item_name, quantity, unit_price) SELECT ?, (SELECT MAX(id) FROM menu_items WHERE round_id = ?), ?, ?, ? WHERE ${admitted}`).bind(orderId, round.id, item.name, quantity, item.price, requestId, orderId),
      );
      // Always reserve the request ID, even for a rejected admission: a concurrent
      // retry must hit the unique constraint rather than reuse an earlier marker.
      // Rejected markers are removed within this same transaction.
      statements.push(database.prepare("DELETE FROM order_requests WHERE id = ? AND order_id = ''").bind(requestId));
      try { await database.batch(statements); }
      catch (error) {
        const replay = await database.prepare("SELECT fingerprint, order_id AS orderId FROM order_requests WHERE id = ?").bind(requestId).first<{ fingerprint: string; orderId: string }>();
        if (replay?.fingerprint === fingerprint) return jsonResponse({ ok: true, orderId: replay.orderId, replayed: true });
        if (replay) return jsonResponse({ error: "這次送出的內容與原操作不同。請重新整理並確認訂單後再送出。" }, { status: 409 });
        throw error;
      }
      const saved = await database.prepare("SELECT order_id FROM order_requests WHERE id = ?").bind(requestId).first();
      if (!saved) {
        const replay = await database.prepare("SELECT fingerprint, order_id AS orderId FROM order_requests WHERE id = ?").bind(requestId).first<{ fingerprint: string; orderId: string }>();
        if (replay?.fingerprint === fingerprint) return jsonResponse({ ok: true, orderId: replay.orderId, replayed: true });
        if (mode === "new" && await database.prepare("SELECT id FROM orders WHERE round_id = ? AND account = ? LIMIT 1").bind(round.id, account).first())
          return jsonResponse({ error: "這個帳號剛剛已送出訂單。請確認既有訂單，或明確選擇追加。", code: "duplicate-order" }, { status: 409 });
        return jsonResponse({ error: "團購狀態或菜單剛剛已變更，訂單未儲存。請重新整理並確認截止時間、餐點與價格後再送出。", code: "order-state-changed" }, { status: 409 });
      }
      return jsonResponse({ ok: true, orderId });
    }
    if (action === "update-round") {
      const title = typeof body.title === "string" ? body.title.trim().slice(0, 100) : "";
      const deadline = typeof body.deadline === "string" ? body.deadline : "";
      if (!title) return jsonResponse({ error: "店家名稱尚未填寫。請選擇店家或輸入名稱。" }, { status: 400 });
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(deadline)) return jsonResponse({ error: "截止時間不正確。請輸入 00:00～23:59 的時間。" }, { status: 400 });
      const roundId = Number(body.roundId);
      if (!Number.isInteger(roundId) || roundId < 1) return jsonResponse({ error: "找不到這張團購訂單。請重新整理頁面，再從「所有團次」選擇訂單。" }, { status: 400 });
      const round = await database.prepare("SELECT title, restaurant_id AS restaurantId, order_date AS orderDate, status FROM order_rounds WHERE id = ?").bind(roundId).first<{ title: string; restaurantId: number | null; orderDate: string; status: "open" | "closed" }>();
      if (!round) return jsonResponse({ error: "找不到這張團購訂單。請重新整理頁面，再從「所有團次」選擇訂單。" }, { status: 404 });
      const date = round.orderDate;
      const closesAt = `${date}T${deadline}:00+08:00`;
      const openAfterSave = body.openAfterSave === true;
      if ((openAfterSave || round.status === "open") && Date.parse(closesAt) <= Date.now()) return jsonResponse({ error: `截止時間 ${displayTime(closesAt)} 已過期。這團日期是 ${date}，請將時間調整至現在之後；若要改為其他日期，請建立新訂單。` }, { status: 400 });
      if (openAfterSave && round.title !== title) return jsonResponse({ error: "店家已修改但尚未儲存。請先按「儲存店家與時間」，確認新店家的餐點後，再開放點餐。" }, { status: 409 });
      if (openAfterSave) {
        const count = await database.prepare("SELECT COUNT(*) AS count FROM restaurant_menu_items m LEFT JOIN round_menu_availability a ON a.menu_item_id = m.id AND a.round_id = ? WHERE m.restaurant_id = ? AND m.active = 1 AND COALESCE(a.available, 1) = 1").bind(roundId, round.restaurantId).first<{ count: number }>();
        if (!count?.count) return jsonResponse({ error: `「${round.title}」沒有供應中的餐點。請到「餐廳／菜單管理」新增餐點，或將本團售完餐點改為供應中，再開放點餐。` }, { status: 409 });
      }
      if (round.title !== title) {
        const orderCount = await database.prepare("SELECT COUNT(*) AS count FROM orders WHERE round_id = ?").bind(roundId).first<{ count: number }>();
        if (orderCount?.count) return jsonResponse({ error: "這團已有訂單，無法更換店家；請建立新團以保留訂單紀錄。" }, { status: 409 });
        const restaurant = await database.prepare("SELECT id FROM restaurants WHERE name = ?").bind(title).first<{ id: number }>();
        if (!restaurant) return jsonResponse({ error: "請先到「餐廳／菜單管理」新增這家餐廳，再回來選擇。" }, { status: 400 });
        const restaurantId = restaurant.id;
        const result = await database.prepare("UPDATE order_rounds SET title = ?, restaurant_id = ?, closes_at = ? WHERE id = ? AND NOT EXISTS (SELECT 1 FROM orders WHERE round_id = ?)").bind(title, restaurantId, closesAt, roundId, roundId).run();
        if (result.meta?.changes !== 1) return jsonResponse({ error: "這團已有訂單，無法更換店家；請建立新團以保留訂單紀錄。" }, { status: 409 });
        return jsonResponse({ ok: true });
      }
      if (round.restaurantId === null) {
        const restaurant = await database.prepare("SELECT id FROM restaurants WHERE name = ?").bind(title).first<{ id: number }>();
        if (!restaurant) return jsonResponse({ error: "請先到「餐廳／菜單管理」新增這家餐廳，再回來選擇。" }, { status: 400 });
        const restaurantId = restaurant.id;
        const result = await database.prepare("UPDATE order_rounds SET restaurant_id = ?, closes_at = ? WHERE id = ? AND NOT EXISTS (SELECT 1 FROM orders WHERE round_id = ?)").bind(restaurantId, closesAt, roundId, roundId).run();
        if (result.meta?.changes !== 1) return jsonResponse({ error: "這團已有訂單，無法更換店家；請建立新團以保留訂單紀錄。" }, { status: 409 });
      } else {
        await database.prepare("UPDATE order_rounds SET title = ?, closes_at = ?, status = CASE WHEN ? = 1 THEN 'open' ELSE status END WHERE id = ?").bind(title, closesAt, openAfterSave ? 1 : 0, roundId).run();
      }
      return jsonResponse({ ok: true });
    }
    if (action === "add-menu-item") {
      const name = typeof body.name === "string" ? body.name.trim().slice(0, 80) : "";
      const description = typeof body.description === "string" ? body.description.trim().slice(0, 160) : "";
      const price = Number(body.price);
      if (!name) return jsonResponse({ error: "餐點名稱尚未填寫。請輸入名稱後再新增。" }, { status: 400 });
      if (!Number.isInteger(price) || price < 1 || price > 10000) return jsonResponse({ error: "餐點價格不正確。請輸入 1～10,000 元的整數金額。" }, { status: 400 });
      const restaurantId = await menuRestaurantId(database, body);
      if (!restaurantId) return jsonResponse({ error: "找不到這家餐廳。請重新選擇餐廳後再新增餐點。" }, { status: 404 });
      await database.prepare("INSERT INTO restaurant_menu_items (restaurant_id, name, description, price, active) VALUES (?, ?, ?, ?, 1)").bind(restaurantId, name, description, price).run();
      return jsonResponse({ ok: true });
    }
    if (action === "update-menu-item") {
      const name = typeof body.name === "string" ? body.name.trim().slice(0, 80) : "";
      const description = typeof body.description === "string" ? body.description.trim().slice(0, 160) : "";
      const price = Number(body.price);
      if (!name) return jsonResponse({ error: "餐點名稱尚未填寫。請輸入名稱後再儲存。" }, { status: 400 });
      if (!Number.isInteger(price) || price < 1 || price > 10000) return jsonResponse({ error: "餐點價格不正確。請輸入 1～10,000 元的整數金額。" }, { status: 400 });
      const restaurantId = await menuRestaurantId(database, body);
      const itemId = Number(body.menuItemId);
      if (!restaurantId || !Number.isInteger(itemId)) return jsonResponse({ error: "請選擇有效的餐廳與餐點後再編輯。" }, { status: 400 });
      const item = await database.prepare("SELECT id FROM restaurant_menu_items WHERE restaurant_id = ? AND id = ? AND active = 1").bind(restaurantId, itemId).first<{ id: number }>();
      if (!item) return jsonResponse({ error: "這項餐點不屬於所選店家，或已被移除。請重新整理菜單後再編輯。" }, { status: 404 });
      await database.prepare("UPDATE restaurant_menu_items SET name = ?, description = ?, price = ? WHERE id = ? AND active = 1").bind(name, description, price, itemId).run();
      return jsonResponse({ ok: true });
    }
    if (action === "toggle-menu-item") {
      const roundId = Number(body.roundId);
      const round = Number.isInteger(roundId) ? await database.prepare("SELECT id, restaurant_id AS restaurantId FROM order_rounds WHERE id = ?").bind(roundId).first<{ id: number; restaurantId: number | null }>() : null;
      if (!round) return jsonResponse({ error: "找不到這張團購訂單。請重新整理頁面，再從「所有團次」選擇訂單。" }, { status: 404 });
      if (round.restaurantId === null) return jsonResponse({ error: "請先設定這團的店家。" }, { status: 409 });
      const menuItemId = Number(body.menuItemId);
      const item = await database.prepare("SELECT m.id, COALESCE(a.available, 1) AS available FROM restaurant_menu_items m LEFT JOIN round_menu_availability a ON a.menu_item_id = m.id AND a.round_id = ? WHERE m.id = ? AND m.restaurant_id = ? AND m.active = 1").bind(round.id, menuItemId, round.restaurantId).first<{ id: number; available: number }>();
      if (!item) return jsonResponse({ error: "找不到這項店家餐點。" }, { status: 404 });
      const nextAvailable = body.available !== undefined
        ? (body.available === true || body.available === 1 ? 1 : body.available === false || body.available === 0 ? 0 : null)
        : (item.available ? 0 : 1);
      if (nextAvailable === null) return jsonResponse({ error: "餐點供應狀態不正確。" }, { status: 400 });
      await database.prepare("INSERT INTO round_menu_availability (round_id, menu_item_id, available) VALUES (?, ?, ?) ON CONFLICT(round_id, menu_item_id) DO UPDATE SET available = excluded.available").bind(round.id, item.id, nextAvailable).run();
      return jsonResponse({ ok: true });
    }
    if (action === "remove-menu-item") {
      const restaurantId = await menuRestaurantId(database, body);
      if (!restaurantId) return jsonResponse({ error: "找不到這家餐廳。請重新選擇餐廳後再移除餐點。" }, { status: 404 });
      const itemId = Number(body.menuItemId);
      const item = await database.prepare("SELECT id FROM restaurant_menu_items WHERE id = ? AND restaurant_id = ? AND active = 1").bind(itemId, restaurantId).first<{ id: number }>();
      if (!item) return jsonResponse({ error: "找不到這家餐廳的餐點。請重新整理菜單後再試。" }, { status: 404 });
      await database.prepare("UPDATE restaurant_menu_items SET active = 0 WHERE id = ? AND restaurant_id = ?").bind(itemId, restaurantId).run();
      return jsonResponse({ ok: true });
    }
    if (action === "toggle-round") {
      const roundId = Number(body.roundId);
      const currentRound = Number.isInteger(roundId) ? await database.prepare("SELECT id, status, closes_at AS closesAt FROM order_rounds WHERE id = ?").bind(roundId).first<{ id: number; status: "open" | "closed"; closesAt: string }>() : null;
      if (!currentRound) return jsonResponse({ error: "找不到這張團購訂單。請重新整理頁面，再從「所有團次」選擇訂單。" }, { status: 404 });
      const desiredStatus = body.status !== undefined
        ? (body.status === "open" || body.status === "closed" ? body.status : null)
        : (currentRound.status === "open" ? "closed" : "open");
      if (desiredStatus === null) return jsonResponse({ error: "團購狀態不正確。" }, { status: 400 });
      if (desiredStatus === "open") {
        if (Date.now() >= Date.parse(currentRound.closesAt)) return jsonResponse({ error: `這團的截止時間為 ${displayTime(currentRound.closesAt)}，目前已過期。請先在「設定店家與截止時間」調整截止時間，再開放點餐。` }, { status: 409 });
        const count = await database.prepare("SELECT COUNT(*) AS count FROM order_rounds r JOIN restaurant_menu_items m ON m.restaurant_id = r.restaurant_id AND m.active = 1 LEFT JOIN round_menu_availability a ON a.round_id = r.id AND a.menu_item_id = m.id WHERE r.id = ? AND COALESCE(a.available, 1) = 1").bind(currentRound.id).first<{ count: number }>();
        if (!count?.count) return jsonResponse({ error: "請先新增至少一項供應中的餐點，再開放同事點餐。" }, { status: 409 });
      }
      if (body.status !== undefined) {
        await database.prepare("UPDATE order_rounds SET status = ? WHERE id = ?").bind(desiredStatus, currentRound.id).run();
      } else {
        await database.prepare("UPDATE order_rounds SET status = CASE status WHEN 'open' THEN 'closed' ELSE 'open' END WHERE id = ?").bind(currentRound.id).run();
      }
      return jsonResponse({ ok: true });
    }
    if (action === "toggle-order") {
      const orderId = typeof body.orderId === "string" ? body.orderId.trim() : "";
      if (!orderId) return jsonResponse({ error: "缺少訂單編號。" }, { status: 400 });
      const desiredStatus = body.status !== undefined
        ? (body.status === "new" || body.status === "received" ? body.status : null)
        : undefined;
      if (desiredStatus === null) return jsonResponse({ error: "訂單狀態不正確。" }, { status: 400 });
      const result = desiredStatus !== undefined
        ? await database.prepare("UPDATE orders SET status = ? WHERE id = ?").bind(desiredStatus, orderId).run()
        : await database.prepare("UPDATE orders SET status = CASE status WHEN 'new' THEN 'received' ELSE 'new' END WHERE id = ?").bind(orderId).run();
      if (!result.meta?.changes) return jsonResponse({ error: "找不到這筆訂單。" }, { status: 404 });
      return jsonResponse({ ok: true });
    }
    return jsonResponse({ error: "不支援的操作。" }, { status: 400 });
  } catch (error) {
    const errorId = crypto.randomUUID().slice(0, 8);
    console.error("ordering-operation", errorId, error);
    return jsonResponse({ error: `系統未能完成這次操作。請重新整理並確認訂單狀態後再試；若持續失敗，請提供錯誤編號 ${errorId} 給系統管理者。`, errorId }, { status: 500 });
  }
}
