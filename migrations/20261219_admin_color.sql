ALTER TABLE public.admins
  ADD COLUMN IF NOT EXISTS color text NOT NULL DEFAULT '#7c3aed';

ALTER TABLE public.admins
  ADD CONSTRAINT admins_color_hex_check
  CHECK (color ~ '^#[0-9A-Fa-f]{6}$');
