import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';

const SESSION_COOKIE = 'gn_session';
const SESSION_TTL_SEC = 7 * 24 * 60 * 60; // 7 days

const MAX_IMG_SIZE = 5 * 1024 * 1024; // 5MB
const ALLOWED_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp']);
const MIME_TO_EXT = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp'
};

function json(res, data, status = 200) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.status(status).json(data);
}

function err(res, msg, status = 200) {
  return json(res, { error: msg }, status);
}

function unauthorized(res) {
  return json(res, { error: 'Chưa đăng nhập hoặc phiên đã hết hạn', unauthorized: true }, 401);
}

function getSessionSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const baseKey =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SECRET_KEY ||
    process.env.SUPABASE_ANON_KEY;
  if (!baseKey) {
    throw new Error('Thiếu khóa bảo mật phiên đăng nhập trên server');
  }
  return crypto.createHmac('sha256', baseKey).update('gitnote-session-v1').digest('hex');
}

function safeEqual(a, b) {
  const hashA = crypto.createHash('sha256').update(String(a)).digest();
  const hashB = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function signSession(username) {
  const payload = Buffer.from(
    JSON.stringify({ u: username, exp: Date.now() + SESSION_TTL_SEC * 1000, v: 1 })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', getSessionSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function parseCookies(req) {
  const header = req.headers?.cookie || '';
  const cookies = {};
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) cookies[k] = decodeURIComponent(v);
  }
  return cookies;
}

function getAdminSession(req) {
  try {
    const token = parseCookies(req)[SESSION_COOKIE];
    if (!token || !token.includes('.')) return null;
    const [payload, sig] = token.split('.');
    if (!payload || !sig) return null;
    const expectedSig = crypto.createHmac('sha256', getSessionSecret()).update(payload).digest('base64url');
    if (!safeEqual(sig, expectedSig)) return null;
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed.u !== 'string' || typeof parsed.exp !== 'number') return null;
    if (parsed.exp <= Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

function isSecureRequest(req) {
  return (
    req.headers?.['x-forwarded-proto'] === 'https' ||
    Boolean(req.socket?.encrypted) ||
    process.env.VERCEL === '1'
  );
}

function setSessionCookie(req, res, username) {
  const token = signSession(username);
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${SESSION_TTL_SEC}`
  ];
  if (isSecureRequest(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req, res) {
  const parts = [
    `${SESSION_COOKIE}=`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    'Max-Age=0'
  ];
  if (isSecureRequest(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function nowISO() {
  return new Date().toISOString();
}

function randId() {
  return String(Date.now());
}

function randToken() {
  const a = Math.random().toString(36).slice(2, 6);
  const b = Date.now().toString(36).slice(-4);
  return `${a}${b}`;
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') return JSON.parse(req.body || '{}');

  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

let _supabaseClient = null;
let _supabaseCacheKey = '';

function getSupabase() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_ANON_KEY;

  if (!url || !key) {
    throw new Error('Thiếu SUPABASE_URL hoặc SUPABASE_SERVICE_ROLE_KEY trong Vercel Environment Variables');
  }

  const cacheKey = `${url}|${key}`;
  if (!_supabaseClient || _supabaseCacheKey !== cacheKey) {
    _supabaseClient = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false }
    });
    _supabaseCacheKey = cacheKey;
  }
  return _supabaseClient;
}

async function fetchAllNotes(db) {
  const { data: notes, error } = await db
    .from('notes')
    .select('id,title,content,created_at,updated_at,share_token,share_perm,sort_order,default_view,kanban_data,sheet_data')
    .order('sort_order', { ascending: true })
    .order('updated_at', { ascending: false });
  if (error) throw error;
  return (notes || []).map(n => ({ ...n, sort_order: Number(n.sort_order || 0) }));
}

function stripHtml(html) {
  if (!html) return '';
  let text = html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
  return text.replace(/\s+/g, ' ').trim();
}

function truncateDiff(str, maxLen = 100) {
  if (!str) return '';
  const clean = str.replace(/"/g, "'");
  if (clean.length <= maxLen) return clean;
  return clean.substring(0, maxLen) + '...';
}

function diffStrings(oldStr, newStr) {
  const oldText = stripHtml(oldStr || '').trim();
  const newText = stripHtml(newStr || '').trim();

  if (oldText === newText) return '';
  if (!oldText) return `thêm "${truncateDiff(newText)}"`;
  if (!newText) return `bị xóa "${truncateDiff(oldText)}"`;


  let start = 0;
  while (start < oldText.length && start < newText.length && oldText[start] === newText[start]) {
    start++;
  }

  let oldEnd = oldText.length - 1;
  let newEnd = newText.length - 1;
  while (oldEnd >= start && newEnd >= start && oldText[oldEnd] === newText[newEnd]) {
    oldEnd--;
    newEnd--;
  }

  const deleted = oldText.substring(start, oldEnd + 1).trim();
  const added = newText.substring(start, newEnd + 1).trim();

  if (deleted && added) {
    return `chỉnh sửa từ "${truncateDiff(deleted)}" thành "${truncateDiff(added)}"`;
  } else if (deleted) {
    return `bị xóa "${truncateDiff(deleted)}"`;
  } else if (added) {
    return `thêm "${truncateDiff(added)}"`;
  }

  return 'chỉnh sửa nội dung';
}

function mergeLogDescriptions(oldDesc, newDesc) {
  if (!oldDesc) return newDesc;
  if (!newDesc) return oldDesc;

  // Handle update_title: Đã đổi tiêu đề ghi chú từ "A" thành "B"
  const titleRegex = /^Đã đổi tiêu đề ghi chú từ "([\s\S]*?)" thành "([\s\S]*?)"$/;
  const oldTitleMatch = oldDesc.match(titleRegex);
  const newTitleMatch = newDesc.match(titleRegex);

  if (oldTitleMatch && newTitleMatch) {
    const oldFrom = oldTitleMatch[1];
    const oldTo = oldTitleMatch[2];
    const newFrom = newTitleMatch[1];
    const newTo = newTitleMatch[2];

    if (oldTo === newFrom) {
      return `Đã đổi tiêu đề ghi chú từ "${truncateDiff(oldFrom)}" thành "${truncateDiff(newTo)}"`;
    }
  }

  const regex = /^(.*?,\s*)(thêm|bị xóa|chỉnh sửa từ)\s+"([\s\S]*?)"(?:\s+thành\s+"([\s\S]*?)")?$/;
  const oldMatch = oldDesc.match(regex);
  const newMatch = newDesc.match(regex);

  if (!oldMatch || !newMatch) {
    return newDesc;
  }

  const [, oldPrefix, oldType, oldVal1, oldVal2] = oldMatch;
  const [, newPrefix, newType, newVal1, newVal2] = newMatch;

  if (oldPrefix !== newPrefix) return newDesc;

  if (oldType === 'thêm' && newType === 'thêm') {
    const merged = oldVal1 + newVal1;
    return `${oldPrefix}thêm "${truncateDiff(merged)}"`;
  }

  if (oldType === 'bị xóa' && newType === 'bị xóa') {
    const merged = newVal1 + oldVal1;
    return `${oldPrefix}bị xóa "${truncateDiff(merged)}"`;
  }

  if (oldType === 'chỉnh sửa từ' && newType === 'chỉnh sửa từ') {
    if (oldVal2 && oldVal2 === newVal1) {
      return `${oldPrefix}chỉnh sửa từ "${truncateDiff(oldVal1)}" thành "${truncateDiff(newVal2)}"`;
    }
  }

  return newDesc;
}

function generateDiffLogs(oldNote, newNote) {
  const logs = [];

  // 1. Compare Title
  if (newNote.title !== undefined && newNote.title !== oldNote.title) {
    logs.push({
      action: 'update_title',
      description: `Đã đổi tiêu đề ghi chú từ "${oldNote.title || 'Không có tiêu đề'}" thành "${newNote.title}"`
    });
  }

  // 2. Compare Content
  if (newNote.content !== undefined && newNote.content !== oldNote.content) {
    const diffText = diffStrings(oldNote.content, newNote.content);
    if (diffText) {
      logs.push({
        action: 'update_content',
        description: `Ghi chú "${oldNote.title || 'Không có tiêu đề'}", ${diffText}`
      });
    }
  }

  // 3. Compare Kanban Data
  if (newNote.kanban_data !== undefined) {
    const oldKanban = oldNote.kanban_data || { columns: [], cards: [] };
    const newKanban = newNote.kanban_data || { columns: [], cards: [] };


    const oldCols = Array.isArray(oldKanban.columns) ? oldKanban.columns : [];
    const newCols = Array.isArray(newKanban.columns) ? newKanban.columns : [];
    const oldCards = Array.isArray(oldKanban.cards) ? oldKanban.cards : [];
    const newCards = Array.isArray(newKanban.cards) ? newKanban.cards : [];

    // Compare Columns
    const oldColsMap = new Map(oldCols.map(c => [c.id, c]));
    const newColsMap = new Map(newCols.map(c => [c.id, c]));

    // Added Columns
    for (const [id, col] of newColsMap) {
      if (!oldColsMap.has(id)) {
        logs.push({
          action: 'kanban_column_add',
          description: `[Bảng Kanban] Đã thêm cột mới: "${col.name}"`
        });
      }
    }

    // Deleted Columns
    for (const [id, col] of oldColsMap) {
      if (!newColsMap.has(id)) {
        logs.push({
          action: 'kanban_column_delete',
          description: `[Bảng Kanban] Đã xóa cột: "${col.name}"`
        });
      }
    }

    // Modified Columns
    for (const [id, newCol] of newColsMap) {
      const oldCol = oldColsMap.get(id);
      if (oldCol) {
        if (newCol.name !== oldCol.name) {
          logs.push({
            action: 'kanban_column_rename',
            description: `[Bảng Kanban] Đã đổi tên cột từ "${oldCol.name}" thành "${newCol.name}"`
          });
        }
        if (newCol.code !== oldCol.code) {
          logs.push({
            action: 'kanban_column_edit_code',
            description: `[Bảng Kanban] Đã đổi mã cột "${newCol.name}" từ "${oldCol.code || 'trống'}" thành "${newCol.code || 'trống'}"`
          });
        }
      }
    }

    // Compare Cards
    const oldCardsMap = new Map(oldCards.map(c => [c.id, c]));
    const newCardsMap = new Map(newCards.map(c => [c.id, c]));

    // Added Cards
    for (const [id, card] of newCardsMap) {
      if (!oldCardsMap.has(id)) {
        const col = newColsMap.get(card.column_id);
        const colName = col ? col.name : 'Không rõ';
        logs.push({
          action: 'kanban_card_add',
          description: `[Bảng Kanban] Đã tạo thẻ mới: "${card.name}" tại cột "${colName}"`
        });
      }
    }

    // Deleted Cards
    for (const [id, card] of oldCardsMap) {
      if (!newCardsMap.has(id)) {
        logs.push({
          action: 'kanban_card_delete',
          description: `[Bảng Kanban] Đã xóa thẻ: "${card.name}"`
        });
      }
    }

    // Modified Cards
    for (const [id, newCard] of newCardsMap) {
      const oldCard = oldCardsMap.get(id);
      if (oldCard) {
        if (newCard.name !== oldCard.name) {
          logs.push({
            action: 'kanban_card_rename',
            description: `[Bảng Kanban] Đã đổi tên thẻ từ "${oldCard.name}" thành "${newCard.name}"`
          });
        }
        if (newCard.code !== oldCard.code) {
          logs.push({
            action: 'kanban_card_edit_code',
            description: `[Bảng Kanban] Đã đổi mã thẻ "${newCard.name}" từ "${oldCard.code || 'trống'}" thành "${newCard.code || 'trống'}"`
          });
        }
        if (newCard.content !== oldCard.content) {
          const diffText = diffStrings(oldCard.content, newCard.content);
          if (diffText) {
            logs.push({
              action: 'kanban_card_edit_desc',
              description: `[Bảng Kanban] Thẻ "${newCard.name}", ${diffText}`
            });
          }
        }
        if (newCard.column_id !== oldCard.column_id) {
          const oldCol = oldColsMap.get(oldCard.column_id) || newColsMap.get(oldCard.column_id);
          const newCol = newColsMap.get(newCard.column_id);
          const oldColName = oldCol ? oldCol.name : 'Không rõ';
          const newColName = newCol ? newCol.name : 'Không rõ';
          logs.push({
            action: 'kanban_card_move',
            description: `[Bảng Kanban] Đã chuyển thẻ "${newCard.name}" từ cột "${oldColName}" sang cột "${newColName}"`
          });
        }
        // Compare attached images
        const oldImgs = Array.isArray(oldCard.image_urls) ? oldCard.image_urls : [];
        const newImgs = Array.isArray(newCard.image_urls) ? newCard.image_urls : [];
        if (newImgs.length > oldImgs.length) {
          logs.push({
            action: 'kanban_card_add_img',
            description: `[Bảng Kanban] Đã tải lên ảnh đính kèm mới cho thẻ "${newCard.name}"`
          });
        } else if (newImgs.length < oldImgs.length) {
          logs.push({
            action: 'kanban_card_del_img',
            description: `[Bảng Kanban] Đã gỡ ảnh đính kèm khỏi thẻ "${newCard.name}"`
          });
        }
    }
  }
}

  // 4. Compare Sheet Data
  if (newNote.sheet_data !== undefined) {
    const oldSheet = oldNote.sheet_data || { columns: [], rows: [] };
    const newSheet = newNote.sheet_data || { columns: [], rows: [] };

    const oldCols = Array.isArray(oldSheet.columns) ? oldSheet.columns : [];
    const newCols = Array.isArray(newSheet.columns) ? newSheet.columns : [];
    const oldRows = Array.isArray(oldSheet.rows) ? oldSheet.rows : [];
    const newRows = Array.isArray(newSheet.rows) ? newSheet.rows : [];

    const oldColsMap = new Map(oldCols.map(c => [c.id, c]));
    const newColsMap = new Map(newCols.map(c => [c.id, c]));

    // Added Columns
    for (const [id, col] of newColsMap) {
      if (!oldColsMap.has(id)) {
        logs.push({
          action: 'sheet_column_add',
          description: `[Bảng tính] Đã thêm cột mới: "${col.name}"`
        });
      }
    }

    // Deleted Columns
    for (const [id, col] of oldColsMap) {
      if (!newColsMap.has(id)) {
        logs.push({
          action: 'sheet_column_delete',
          description: `[Bảng tính] Đã xóa cột: "${col.name}"`
        });
      }
    }

    // Modified Columns
    for (const [id, newCol] of newColsMap) {
      const oldCol = oldColsMap.get(id);
      if (oldCol) {
        if (newCol.name !== oldCol.name) {
          logs.push({
            action: 'sheet_column_rename',
            description: `[Bảng tính] Đã đổi tên cột từ "${oldCol.name}" thành "${newCol.name}"`
          });
        }
        if (newCol.width !== oldCol.width) {
          logs.push({
            action: 'sheet_resize',
            description: `[Bảng tính] Đã thay đổi kích thước cột/hàng`
          });
        }
      }
    }

    // Compare Rows
    const oldRowsMap = new Map(oldRows.map(r => [r.id, r]));
    const newRowsMap = new Map(newRows.map(r => [r.id, r]));

    // Added Rows
    for (const [id, row] of newRowsMap) {
      if (!oldRowsMap.has(id)) {
        logs.push({
          action: 'sheet_row_add',
          description: `[Bảng tính] Đã thêm hàng mới`
        });
      }
    }

    // Deleted Rows
    for (const [id, row] of oldRowsMap) {
      if (!newRowsMap.has(id)) {
        logs.push({
          action: 'sheet_row_delete',
          description: `[Bảng tính] Đã xóa hàng`
        });
      }
    }

    // Modified Rows
    for (const [id, newRow] of newRowsMap) {
      const oldRow = oldRowsMap.get(id);
      if (oldRow) {
        if (newRow.height !== oldRow.height) {
          logs.push({
            action: 'sheet_resize',
            description: `[Bảng tính] Đã thay đổi kích thước cột/hàng`
          });
        }

        const oldCells = oldRow.cells || {};
        const newCells = newRow.cells || {};

        let cellChanged = false;
        let lastDiffText = '';
        let lastColName = '';
        for (const colId of newColsMap.keys()) {
          const oldVal = oldCells[colId] || '';
          const newVal = newCells[colId] || '';
          if (newVal !== oldVal) {
            cellChanged = true;
            const col = newColsMap.get(colId);
            lastColName = col ? col.name : 'Không rõ';
            lastDiffText = diffStrings(oldVal, newVal);
          }
        }

        if (cellChanged && lastDiffText) {
          logs.push({
            action: 'sheet_cell_edit',
            description: `[Bảng tính] Cột "${lastColName}", ${lastDiffText}`
          });
        }
      }
    }
  }

  return logs;
}

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return json(res, {}, 204);
  if (req.method !== 'POST') return err(res, 'API chỉ hỗ trợ POST');

  let data;
  try {
    data = await readBody(req);
  } catch (e) {
    return err(res, 'Dữ liệu JSON không hợp lệ');
  }

  if (!data || !data.action) return err(res, 'Thiếu action');

  const action = data.action;

  try {
    if (action === 'logout') {
      clearSessionCookie(req, res);
      return json(res, { success: true });
    }

    const adminSession = getAdminSession(req);
    const isAdmin = Boolean(adminSession);

    if (action === 'checkAuth') {
      if (isAdmin && data.includeNotes) {
        const db = getSupabase();
        const notes = await fetchAllNotes(db);
        return json(res, { authenticated: true, notes });
      }
      return json(res, { authenticated: isAdmin });
    }

    const db = getSupabase();

    if (action === 'login') {
      const cfgPromise = db
        .from('config')
        .select('key,value')
        .in('key', ['username', 'password']);
      const notesPromise = data.includeNotes ? fetchAllNotes(db).catch(() => null) : Promise.resolve(null);

      const [{ data: rows, error }, prefetchedNotes] = await Promise.all([cfgPromise, notesPromise]);
      if (error) throw error;
      const cfg = Object.fromEntries((rows || []).map(r => [r.key, r.value]));
      if (!cfg.username || !cfg.password) return err(res, 'Chưa cấu hình tài khoản trong DB');

      const success =
        safeEqual(data.username || '', cfg.username) &&
        safeEqual(data.passwordHash || '', cfg.password);
      if (success) {
        setSessionCookie(req, res, cfg.username);
        if (data.includeNotes) {
          const notes = prefetchedNotes ?? (await fetchAllNotes(db));
          return json(res, { success: true, notes });
        }
      }
      return json(res, { success });
    }

    if (action === 'getNotes') {
      if (!isAdmin) return unauthorized(res);
      const notes = await fetchAllNotes(db);
      return json(res, notes);
    }

    if (action === 'createNote') {
      if (!isAdmin) return unauthorized(res);
      const rawId = typeof data.id === 'string' ? data.id.trim() : '';
      const id = rawId && /^[a-zA-Z0-9_-]{1,64}$/.test(rawId) ? rawId : randId();
      const now = nowISO();
      const title = data.title || 'Ghi chú mới';
      const content = data.content || '';

      let sort_order;
      if (typeof data.sort_order === 'number' && Number.isFinite(data.sort_order)) {
        sort_order = data.sort_order;
      } else {
        const { data: first, error: qErr } = await db
          .from('notes')
          .select('sort_order')
          .order('sort_order', { ascending: true })
          .limit(1)
          .maybeSingle();
        if (qErr) throw qErr;
        sort_order = first ? Number(first.sort_order || 0) - 1 : 0;
      }

      const { error } = await db.from('notes').insert({
        id,
        title,
        content,
        created_at: now,
        updated_at: now,
        share_token: '',
        share_perm: '',
        sort_order,
        default_view: 'note',
        kanban_data: null
      });
      if (error) throw error;
      return json(res, { id, created_at: now, sort_order });
    }

    if (action === 'updateNote') {
      const id = data.id || '';
      const now = nowISO();
      const actor = isAdmin ? (data.actor || 'admin') : 'Link chia sẻ';

      const updateData = { updated_at: now };
      if (data.title !== undefined) updateData.title = data.title;
      if (data.content !== undefined) updateData.content = data.content;
      if (isAdmin && data.default_view !== undefined) updateData.default_view = data.default_view;
      if (data.kanban_data !== undefined) updateData.kanban_data = data.kanban_data;
      if (data.sheet_data !== undefined) updateData.sheet_data = data.sheet_data;

      const hasDiffableFields =
        data.title !== undefined ||
        data.content !== undefined ||
        data.kanban_data !== undefined ||
        data.sheet_data !== undefined;

      // Fast path: admin updating only default_view (no diff logs needed) -> 1 single RTT
      if (isAdmin && !hasDiffableFields) {
        const { data: rows, error } = await db
          .from('notes')
          .update(updateData)
          .eq('id', id)
          .select('id');
        if (error) throw error;
        return json(res, { success: (rows || []).length > 0, updated_at: now });
      }

      // Select only the columns being updated (avoids downloading huge kanban_data/sheet_data unnecessarily)
      const selectCols = new Set(['title']);
      if (data.content !== undefined) selectCols.add('content');
      if (data.kanban_data !== undefined) selectCols.add('kanban_data');
      if (data.sheet_data !== undefined) selectCols.add('sheet_data');
      if (!isAdmin) {
        selectCols.add('share_token');
        selectCols.add('share_perm');
      }

      const timeThreshold = new Date(Date.now() - 5 * 60 * 1000).toISOString();
      const oldNotePromise = db
        .from('notes')
        .select([...selectCols].join(','))
        .eq('id', id)
        .maybeSingle();

      // Fetch recent logs in parallel with oldNote -> saves a full round-trip
      const recentLogsPromise = hasDiffableFields
        ? db
            .from('note_logs')
            .select('id, action, description')
            .eq('note_id', id)
            .eq('actor', actor)
            .gte('created_at', timeThreshold)
            .order('created_at', { ascending: false })
            .limit(20)
        : Promise.resolve({ data: [], error: null });

      const [{ data: oldNote, error: getErr }, { data: recentLogs, error: recentErr }] = await Promise.all([
        oldNotePromise,
        recentLogsPromise
      ]);

      if (!isAdmin) {
        const shareToken = String(data.shareToken || '').trim();
        if (
          !shareToken ||
          getErr ||
          !oldNote ||
          !oldNote.share_token ||
          oldNote.share_perm !== 'edit' ||
          !safeEqual(oldNote.share_token, shareToken)
        ) {
          return unauthorized(res);
        }
      }

      // Prepare batch diff logs in memory (0ms) so note update + all log writes run in parallel (1 RTT)
      const updateNotePromise = db
        .from('notes')
        .update(updateData)
        .eq('id', id)
        .select('id');

      const logWritePromises = [];
      if (!getErr && oldNote && hasDiffableFields) {
        const diffLogs = generateDiffLogs(oldNote, data);
        if (diffLogs.length > 0) {
          const mergeableActions = new Set(['update_content', 'kanban_card_edit_desc', 'update_title', 'sheet_cell_edit', 'sheet_resize']);
          const latestByAction = new Map();
          if (!recentErr && Array.isArray(recentLogs)) {
            for (const row of recentLogs) {
              if (!latestByAction.has(row.action)) latestByAction.set(row.action, row);
            }
          }
          const toInsert = [];
          for (const log of diffLogs) {
            const existing = mergeableActions.has(log.action) ? latestByAction.get(log.action) : null;
            if (existing) {
              const mergedDesc = mergeLogDescriptions(existing.description, log.description);
              existing.description = mergedDesc;
              logWritePromises.push(
                Promise.resolve(
                  db
                    .from('note_logs')
                    .update({ description: mergedDesc, created_at: now })
                    .eq('id', existing.id)
                ).catch(e => console.error('Lỗi cập nhật lịch sử:', e))
              );
            } else {
              toInsert.push({
                note_id: id,
                actor,
                action: log.action,
                description: log.description,
                created_at: now
              });
            }
          }
          if (toInsert.length > 0) {
            logWritePromises.push(
              Promise.resolve(
                db
                  .from('note_logs')
                  .insert(toInsert)
              ).catch(e => console.error('Lỗi ghi lịch sử hoạt động:', e))
            );
          }
        }
      }

      const [noteRes] = await Promise.all([updateNotePromise, ...logWritePromises]);
      if (noteRes.error) throw noteRes.error;

      return json(res, { success: (noteRes.data || []).length > 0, updated_at: now });
    }

    if (action === 'deleteNote') {
      if (!isAdmin) return unauthorized(res);
      const id = data.id || '';
      const { data: rows, error } = await db
        .from('notes')
        .delete()
        .eq('id', id)
        .select('id');
      if (error) throw error;
      return json(res, { success: (rows || []).length > 0 });
    }

    if (action === 'createShare') {
      if (!isAdmin) return unauthorized(res);
      const id = data.id || '';
      const perm = data.perm || 'view';
      let slug = String(data.slug || '').trim();

      if (!slug) {
        const { data: note, error: qErr } = await db
          .from('notes')
          .select('share_token')
          .eq('id', id)
          .maybeSingle();
        if (qErr) throw qErr;
        slug = note && note.share_token ? note.share_token : randToken();
      }

      const { error } = await db
        .from('notes')
        .update({ share_token: slug, share_perm: perm })
        .eq('id', id);
      if (error) throw error;
      return json(res, { token: slug });
    }

    if (action === 'getByToken') {
      const token = data.token || '';
      const { data: note, error } = await db
        .from('notes')
        .select('id,title,content,share_perm,default_view,kanban_data,sheet_data')
        .eq('share_token', token)
        .neq('share_token', '')
        .neq('share_perm', 'private')
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      if (!note) return err(res, 'Token không hợp lệ');
      return json(res, note);
    }

    if (action === 'uploadImage') {
      if (!isAdmin) {
        const shareToken = String(data.shareToken || '').trim();
        if (!shareToken) return unauthorized(res);
        const { data: sharedNote, error: sErr } = await db
          .from('notes')
          .select('id')
          .eq('share_token', shareToken)
          .eq('share_perm', 'edit')
          .limit(1)
          .maybeSingle();
        if (sErr || !sharedNote) return unauthorized(res);
      }
      const base64 = data.base64 || '';
      const mimeType = data.mimeType || 'image/png';
      const originalName = String(data.filename || `img_${Date.now()}.png`).replace(/[^a-zA-Z0-9_.-]/g, '_');
      let ext = (MIME_TO_EXT[mimeType] || originalName.split('.').pop() || 'png').toLowerCase();
      if (ext === 'jpeg') ext = 'jpg';
      if (!ALLOWED_EXT.has(ext)) return err(res, 'Định dạng ảnh không hợp lệ');

      const buffer = Buffer.from(base64, 'base64');
      if (!buffer.length) return err(res, 'Dữ liệu ảnh không hợp lệ');
      if (buffer.length > MAX_IMG_SIZE) return err(res, 'Ảnh quá lớn (tối đa 5MB)');

      const newName = `${Date.now()}_${Math.random().toString(16).slice(2, 10)}.${ext}`;
      const { error: uploadError } = await db.storage
        .from('uploads')
        .upload(newName, buffer, { contentType: mimeType, upsert: false });
      if (uploadError) throw uploadError;

      const { data: publicData } = db.storage.from('uploads').getPublicUrl(newName);
      return json(res, { url: publicData.publicUrl });
    }

    if (action === 'reorderNotes') {
      if (!isAdmin) return unauthorized(res);
      const order = Array.isArray(data.order) ? data.order : [];
      const results = await Promise.all(
        order.map(item =>
          db
            .from('notes')
            .update({ sort_order: Number(item.sort_order || 0) })
            .eq('id', item.id)
        )
      );
      const failed = results.find(r => r.error);
      if (failed) throw failed.error;
      return json(res, { success: true });
    }

    if (action === 'changeCredentials') {
      if (!isAdmin) return unauthorized(res);
      const curUsername = data.curUsername || '';
      const curPassword = data.curPassword || '';
      const newUsername = data.newUsername || null;
      const newPassword = data.newPassword || null;

      const { data: rows, error } = await db
        .from('config')
        .select('key,value')
        .in('key', ['username', 'password']);
      if (error) throw error;

      const cfg = Object.fromEntries((rows || []).map(r => [r.key, r.value]));
      if (!cfg.username || !cfg.password) return err(res, 'Chưa cấu hình tài khoản trong DB');

      if (!safeEqual(curUsername, cfg.username) || !safeEqual(curPassword, cfg.password)) {
        return json(res, { success: false, error: 'Sai tài khoản hoặc mật khẩu hiện tại.' });
      }

      if (newUsername) {
        const { error: uErr } = await db.from('config').upsert({ key: 'username', value: newUsername });
        if (uErr) throw uErr;
      }
      if (newPassword) {
        const { error: pErr } = await db.from('config').upsert({ key: 'password', value: newPassword });
        if (pErr) throw pErr;
      }

      setSessionCookie(req, res, newUsername || cfg.username);
      return json(res, { success: true });
    }

    if (action === 'getNoteLogs') {
      if (!isAdmin) return unauthorized(res);
      const note_id = data.note_id || '';
      const { data: logs, error } = await db
        .from('note_logs')
        .select('id,actor,action,description,created_at')
        .eq('note_id', note_id)
        .order('created_at', { ascending: false });
      if (error) throw error;
      return json(res, logs || []);
    }

    return err(res, 'Action không hợp lệ');
  } catch (e) {
    return err(res, e.message || 'Server error');
  }
}
