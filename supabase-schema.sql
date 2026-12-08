-- =========================================================
-- GitNote / GitBase — Supabase Fresh Schema (Singapore)
-- Chạy toàn bộ file này trong Supabase Dashboard -> SQL Editor
-- =========================================================

-- 1. Bảng cấu hình tài khoản đăng nhập
CREATE TABLE IF NOT EXISTS public.config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 2. Bảng ghi chú chính (Note + Kanban + Sheet)
CREATE TABLE IF NOT EXISTS public.notes (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  share_token TEXT NOT NULL DEFAULT '',
  share_perm TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  default_view TEXT NOT NULL DEFAULT 'note',
  kanban_data JSONB DEFAULT NULL,
  sheet_data JSONB DEFAULT NULL
);

-- 3. Bảng lịch sử chỉnh sửa ghi chú
CREATE TABLE IF NOT EXISTS public.note_logs (
  id BIGSERIAL PRIMARY KEY,
  note_id TEXT NOT NULL REFERENCES public.notes(id) ON DELETE CASCADE,
  actor TEXT NOT NULL DEFAULT 'admin',
  action TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. Index tối ưu tốc độ truy vấn
CREATE INDEX IF NOT EXISTS idx_notes_sort_updated
  ON public.notes (sort_order ASC, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_notes_share_token
  ON public.notes (share_token)
  WHERE share_token <> '';

CREATE INDEX IF NOT EXISTS idx_note_logs_note_created
  ON public.note_logs (note_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_note_logs_merge
  ON public.note_logs (note_id, actor, created_at DESC);

-- 5. Bật Row Level Security (chặn truy cập trực tiếp bằng publishable/anon key;
--    backend api/api.js dùng secret key sẽ tự bypass RLS an toàn)
ALTER TABLE public.config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.note_logs ENABLE ROW LEVEL SECURITY;

-- 6. Tạo Storage bucket public cho ảnh đính kèm
INSERT INTO storage.buckets (id, name, public)
VALUES ('uploads', 'uploads', true)
ON CONFLICT (id) DO UPDATE SET public = true;

-- 7. Tạo tài khoản đăng nhập ban đầu (SỬA username & password trước khi bấm Run!)
INSERT INTO public.config (key, value)
VALUES
  ('username', 'admin'),
  ('password', 'thay_mat_khau_cua_ban_o_day')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
