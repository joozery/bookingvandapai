'use client';

import React, { useState, useEffect } from 'react';
import { 
  Lock, ShieldAlert, Trash2, Edit, Save, X, RefreshCw, 
  UserPlus, UserCog, UserX, AlertCircle, Key, User, Eye, EyeOff
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { dataStore } from '@/lib/browserDataStore';
import { convertImageToWebp } from '@/lib/imageToWebp';
import { useSession } from 'next-auth/react';
import { describePermission, LEVEL_LABELS, LEVELED_PERMISSIONS, levelOf, PERMISSIONS, withLevel, type Level } from '@/lib/permissions';

export interface AdminUser {
  id: string;
  username: string;
  name: string;
  avatar_url?: string;
  color?: string | null;
  permissions: string[];
  isBlocked: boolean;
  createdAt: string;
}

// Simple on/off menus. Payments, accounting and QR settings have their own
// three-level control below; staff management is main-admin only.
const AVAILABLE_PERMISSIONS = PERMISSIONS.filter(p => p.id !== 'staff');

export default function AdminsTab() {
  const [admins, setAdmins] = useState<AdminUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Form states
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  
  const [formUsername, setFormUsername] = useState('');
  const [formPassword, setFormPassword] = useState('');
  const [formName, setFormName] = useState('');
  const [formColor, setFormColor] = useState('#7c3aed');
  const [formBlocked, setFormBlocked] = useState(false);
  const [formPermissions, setFormPermissions] = useState<string[]>([]);
  const { data: session } = useSession();
  // Only the main admin may grant payment, accounting, QR-settings or staff access.
  const isMainAdmin = (session?.user as { username?: string } | undefined)?.username === 'admin';
  const [showPassword, setShowPassword] = useState(false);
  const [avatarFile, setAvatarFile] = useState<File | null>(null);
  const [avatarPreview, setAvatarPreview] = useState<string | null>(null);

  const fetchAdmins = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/admins');
      const data = await res.json();
      if (data.success) {
        setAdmins(data.admins || []);
      } else {
        if (data.error?.includes('relation "admins" does not exist')) {
          setError('ตาราง admins ยังไม่ถูกสร้างในฐานข้อมูล (โปรดสร้างตารางก่อนใช้งาน)');
        } else {
          setError(data.error || 'โหลดข้อมูลไม่สำเร็จ');
        }
      }
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchAdmins();
  }, []);

  const resetForm = () => {
    setFormUsername('');
    setFormPassword('');
    setFormName('');
    setFormColor('#7c3aed');
    setFormBlocked(false);
    setFormPermissions([]);
    setEditingId(null);
    setAvatarFile(null);
    setAvatarPreview(null);
    setShowForm(false);
  };

  const handleEdit = (admin: AdminUser) => {
    setFormUsername(admin.username);
    setFormPassword(''); // don't show password
    setFormName(admin.name);
    setFormColor(admin.color || '#7c3aed');
    setFormPermissions(admin.permissions || []);
    setFormBlocked(admin.isBlocked);
    setEditingId(admin.id);
    setAvatarFile(null);
    setAvatarPreview(admin.avatar_url || null);
    setShowForm(true);
  };

  const togglePermission = (id: string) => {
    setFormPermissions(prev => 
      prev.includes(id) ? prev.filter(p => p !== id) : [...prev, id]
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formUsername.trim()) return alert('กรุณากรอก Username');
    if (!formName.trim()) return alert('กรุณากรอกชื่อ-นามสกุล');
    if (!editingId && !formPassword) return alert('กรุณากรอกรหัสผ่าน');

    try {
      let finalAvatarUrl = formUsername ? null : avatarPreview; // For edit, default to old url. Wait, avatarPreview might be a blob if not handled correctly. But if avatarFile is null, avatarPreview is the old string URL.

      if (avatarFile) {
        const webpFile = await convertImageToWebp(avatarFile);
        const fileName = `admin-${Date.now()}.webp`;
        const filePath = `avatars/${fileName}`;

        const { error: uploadError } = await dataStore.storage
          .from('images')
          .upload(filePath, webpFile, { contentType: 'image/webp' });

        if (uploadError) {
          return alert('อัปโหลดรูปภาพไม่สำเร็จ: ' + uploadError.message);
        }

        const { data: urlData } = dataStore.storage.from('images').getPublicUrl(filePath);
        finalAvatarUrl = urlData.publicUrl;
      } else {
        // If no new file is selected, but we are editing, we keep the old URL (which is passed in admin.avatar_url).
        // Since avatarPreview could be null (if cleared), we can just use avatarPreview.
        finalAvatarUrl = avatarPreview;
      }

      const url = editingId ? `/api/admins/${editingId}` : '/api/admins';
      const method = editingId ? 'PUT' : 'POST';
      
      const body: any = { 
        name: formName.trim(), 
        permissions: formPermissions,
        isBlocked: formBlocked,
        avatar_url: finalAvatarUrl,
        color: formColor
      };

      if (!editingId) {
        body.username = formUsername.trim();
      }
      if (formPassword) {
        body.password = formPassword;
      }

      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const data = await res.json();

      if (data.success) {
        resetForm();
        fetchAdmins();
      } else {
        alert(data.error || 'เกิดข้อผิดพลาด');
      }
    } catch (err: any) {
      alert(err.message);
    }
  };

  const handleDelete = async (id: string) => {
    if (!confirm('ยืนยันลบสิทธินี้?')) return;
    try {
      const res = await fetch(`/api/admins/${id}`, { method: 'DELETE' });
      const data = await res.json();
      if (data.success) {
        fetchAdmins();
      } else {
        alert(data.error || 'ลบไม่สำเร็จ');
      }
    } catch (err: any) {
      alert(err.message);
    }
  };

  if (error) {
    return (
      <div className="bg-rose-50 border border-rose-200 rounded-xl p-6 flex flex-col items-center justify-center text-rose-600 space-y-3">
        <AlertCircle className="w-10 h-10" />
        <p className="font-bold">{error}</p>
        {error.includes('ตาราง') && (
          <div className="text-xs text-rose-500 max-w-lg bg-white p-4 rounded border border-rose-100 mt-2 text-left">
            <p className="font-semibold mb-2">คำสั่ง SQL สำหรับสร้างตาราง (Run ใน DataStore SQL Editor):</p>
            <pre className="overflow-x-auto">
{`create table admins (
  id uuid default uuid_generate_v4() primary key,
  username text not null unique,
  password text not null,
  name text not null,
  permissions jsonb not null default '[]'::jsonb,
  "isBlocked" boolean default false,
  "createdAt" timestamp with time zone default timezone('utc'::text, now())
);`}
            </pre>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* ── Toolbar ──────────────────────────────────────────────────────── */}
      <div className="bg-white border border-slate-200 rounded-xl shadow-sm p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-black text-slate-800 flex items-center gap-2">
            <Lock className="w-5 h-5 text-violet-600" />
            ระบบแอดมิน (Username & Password)
          </h2>
          <p className="text-xs text-slate-400 mt-1">กำหนดสิทธิแอดมินและการเข้าถึงเมนูต่างๆ</p>
        </div>
        <div className="flex items-center gap-2">

          {!showForm && (
            <button
              onClick={() => setShowForm(true)}
              className="flex items-center gap-2 px-4 py-2 rounded-lg bg-violet-600 text-white text-sm font-bold shadow-sm hover:bg-violet-700 transition theme-action"
            >
              <UserPlus className="w-4 h-4" />
              สร้างแอดมินใหม่
            </button>
          )}
        </div>
      </div>

      {/* ── Form ─────────────────────────────────────────────────────────── */}
      {showForm && (
        <form onSubmit={handleSubmit} className="bg-white border border-violet-200 rounded-xl shadow-sm p-5 animate-in slide-in-from-top-4 fade-in duration-200">
          <div className="flex items-center justify-between mb-4">
            <h3 className="font-bold text-slate-800 flex items-center gap-2">
              {editingId ? <UserCog className="w-4 h-4 text-violet-600" /> : <UserPlus className="w-4 h-4 text-violet-600" />}
              {editingId ? 'แก้ไขข้อมูลแอดมิน' : 'สร้างแอดมินใหม่'}
            </h3>
            <button type="button" onClick={resetForm} className="text-slate-400 hover:text-slate-600">
              <X className="w-5 h-5" />
            </button>
          </div>
          
          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            <div className="space-y-4">
              <h4 className="text-sm font-bold text-slate-700 border-b pb-2">ข้อมูลผู้ใช้</h4>
              
              <div className="space-y-1.5 flex flex-col items-center sm:items-start">
                <label className="text-xs font-bold text-slate-600">รูปโปรไฟล์ (ตัวเลือก)</label>
                <label className="w-20 h-20 sm:w-24 sm:h-24 rounded-full border-2 border-dashed border-slate-300 flex items-center justify-center bg-slate-50 hover:bg-slate-100 cursor-pointer overflow-hidden relative group transition-colors">
                  {avatarPreview ? (
                    <img src={avatarPreview} alt="Avatar Preview" className="w-full h-full object-cover" />
                  ) : (
                    <User className="w-8 h-8 text-slate-400 group-hover:text-slate-500 transition-colors" />
                  )}
                  <input
                    type="file"
                    accept="image/png, image/jpeg, image/webp"
                    className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) {
                        setAvatarFile(file);
                        setAvatarPreview(URL.createObjectURL(file));
                      }
                      e.target.value = '';
                    }}
                  />
                  <div className="absolute inset-0 bg-black/40 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">
                    <span className="text-white text-[10px] font-bold">เปลี่ยนรูป</span>
                  </div>
                </label>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-600">Username <span className="text-rose-500">*</span></label>
                <div className="relative">
                  <User className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                  <input
                    type="text"
                    required
                    disabled={!!editingId}
                    value={formUsername}
                    onChange={e => setFormUsername(e.target.value)}
                    placeholder="เช่น admin_01"
                    className="w-full pl-9 pr-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:border-violet-500 disabled:opacity-50"
                  />
                </div>
              </div>
              
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-600">ชื่อ-นามสกุล <span className="text-rose-500">*</span></label>
                <input
                  type="text"
                  required
                  value={formName}
                  onChange={e => setFormName(e.target.value)}
                  placeholder="เช่น สมชาย ใจดี"
                  className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:border-violet-500"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-600">สีประจำบัญชีสำหรับ Audit</label>
                <div className="flex items-center gap-2">
                  <input type="color" value={formColor} onChange={e => setFormColor(e.target.value)} className="h-10 w-14 cursor-pointer rounded-lg border border-slate-200 bg-white p-1" aria-label="เลือกสีประจำบัญชี" />
                  <span className="font-mono text-xs text-slate-500">{formColor}</span>
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-600">Password {editingId && '(กรอกเมื่อต้องการเปลี่ยน)'} {!editingId && <span className="text-rose-500">*</span>}</label>
                <div className="relative">
                  <Key className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                  <input
                    type={showPassword ? 'text' : 'password'}
                    required={!editingId}
                    value={formPassword}
                    onChange={e => setFormPassword(e.target.value)}
                    placeholder={editingId ? 'ปล่อยว่างไว้หากไม่ต้องการเปลี่ยน' : '••••••••'}
                    className="w-full pl-9 pr-10 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:border-violet-500"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-violet-600 transition"
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              {editingId && (
                <div className="flex items-center gap-2 mt-4 p-3 bg-rose-50 rounded-lg border border-rose-100">
                  <input
                    type="checkbox"
                    id="isBlocked"
                    checked={formBlocked}
                    onChange={e => setFormBlocked(e.target.checked)}
                    className="w-4 h-4 text-rose-600 rounded border-slate-300 focus:ring-rose-500 cursor-pointer"
                  />
                  <label htmlFor="isBlocked" className="text-sm font-bold text-rose-600 flex items-center gap-1 cursor-pointer">
                    <ShieldAlert className="w-4 h-4" /> ระงับการใช้งาน (Block)
                  </label>
                </div>
              )}
            </div>

            <div className="space-y-4">
              <h4 className="text-sm font-bold text-slate-700 border-b pb-2 flex justify-between">
                <span>สิทธิการเข้าถึงเมนู (Permissions)</span>
                <button type="button" onClick={() => setFormPermissions(prev => [...new Set([...prev, ...AVAILABLE_PERMISSIONS.map(p => p.id)])])} className="text-xs text-violet-600 hover:underline">เลือกทั้งหมด</button>
              </h4>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-[250px] overflow-y-auto pr-2 scrollbar-thin">
                {AVAILABLE_PERMISSIONS.map(perm => {
                  const checked = formPermissions.includes(perm.id);
                  return (
                    <label key={perm.id} className={cn("flex items-start gap-2 p-2.5 rounded-lg border cursor-pointer transition-colors", checked ? "bg-violet-50 border-violet-200" : "bg-white border-slate-200 hover:bg-slate-50")}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => togglePermission(perm.id)}
                        className="mt-0.5 w-4 h-4 text-violet-600 rounded border-slate-300 focus:ring-violet-500"
                      />
                      <span className={cn("text-xs font-semibold select-none", checked ? "text-violet-800" : "text-slate-600")}>
                        {perm.label}
                      </span>
                    </label>
                  );
                })}
              </div>

              <SensitiveAccess permissions={formPermissions} editable={isMainAdmin} onChange={setFormPermissions} />
            </div>
          </div>
          
          <div className="mt-6 flex justify-end gap-2 pt-4 border-t border-slate-100">
            <button type="button" onClick={resetForm} className="px-4 py-2 rounded-lg text-sm font-semibold text-slate-600 hover:bg-slate-100 transition">
              ยกเลิก
            </button>
            <button type="submit" className="px-5 py-2 rounded-lg bg-violet-600 text-white text-sm font-bold shadow-sm hover:bg-violet-700 transition flex items-center gap-2 theme-action">
              <Save className="w-4 h-4" /> บันทึกข้อมูล
            </button>
          </div>
        </form>
      )}

      {/* ── List ───────────────────────────────────────────────────────────── */}
      <div className="bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden">
        {loading && admins.length === 0 ? (
          <div className="py-20 flex justify-center"><RefreshCw className="w-6 h-6 text-slate-300 animate-spin" /></div>
        ) : admins.length === 0 ? (
          <div className="py-20 flex flex-col items-center justify-center text-slate-400 gap-2">
            <Lock className="w-10 h-10 opacity-20" />
            <p className="font-semibold text-sm">ยังไม่มีแอดมินในระบบ</p>
          </div>
        ) : (
          <>
            {/* Desktop Table View */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-100">
                    <th className="px-4 py-3 text-left text-[11px] font-black text-slate-400 uppercase tracking-wider">แอดมิน</th>
                    <th className="px-4 py-3 text-left text-[11px] font-black text-slate-400 uppercase tracking-wider">Username</th>
                    <th className="px-4 py-3 text-left text-[11px] font-black text-slate-400 uppercase tracking-wider">สิทธิเข้าถึง</th>
                    <th className="px-4 py-3 text-left text-[11px] font-black text-slate-400 uppercase tracking-wider">สร้างเมื่อ</th>
                    <th className="px-4 py-3 w-20"></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-50">
                  {admins.map((admin) => {
                    return (
                      <tr key={admin.id} style={!admin.isBlocked && admin.color ? { backgroundColor: `color-mix(in srgb, ${admin.color} 10%, white)` } : undefined} className={cn("hover:bg-slate-50/50 transition group", admin.isBlocked && "bg-rose-50/30")}>
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-3">
                            <div style={!admin.isBlocked && admin.color ? { backgroundColor: admin.color } : undefined} className={cn("w-9 h-9 rounded-full overflow-hidden flex items-center justify-center text-white font-bold text-xs shrink-0 border border-slate-200", admin.isBlocked ? "bg-rose-400" : !admin.color && "bg-gradient-to-br from-violet-500 to-purple-600")}>
                              {admin.avatar_url ? (
                                <img src={admin.avatar_url} alt="" className="w-full h-full object-cover" />
                              ) : (
                                admin.name.charAt(0).toUpperCase()
                              )}
                            </div>
                            <div className="min-w-0">
                              <p className="font-bold text-slate-800 text-xs truncate">
                                {admin.name}
                              </p>
                              {admin.isBlocked && (
                                <span className="inline-block mt-0.5 text-[9px] font-bold text-rose-600 bg-rose-100 px-1.5 rounded-sm">BLOCKED</span>
                              )}
                            </div>
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <span className="font-mono text-xs text-slate-500 bg-slate-100 px-2 py-1 rounded">{admin.username}</span>
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex flex-wrap gap-1">
                            {admin.permissions?.length > 0 ? (
                              admin.permissions.map(p => {
                                const pLabel = describePermission(p);
                                return (
                                  <span key={p} className="inline-block text-[9px] font-bold text-violet-700 bg-violet-100 border border-violet-200 px-1.5 py-0.5 rounded-md">
                                    {pLabel}
                                  </span>
                                );
                              })
                            ) : (
                              <span className="text-xs text-slate-400">ไม่มีสิทธิเข้าถึง</span>
                            )}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-xs text-slate-400">
                          {new Date(admin.createdAt).toLocaleDateString('th-TH')}
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex items-center justify-end gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                            <button
                              onClick={() => handleEdit(admin)}
                              className="w-7 h-7 rounded hover:bg-slate-200 flex items-center justify-center text-slate-500 transition"
                              title="แก้ไข"
                            >
                              <Edit className="w-3.5 h-3.5" />
                            </button>
                            <button
                              onClick={() => handleDelete(admin.id)}
                              className="w-7 h-7 rounded hover:bg-rose-100 flex items-center justify-center text-rose-500 transition"
                              title="ลบ"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Mobile Card View */}
            <div className="md:hidden divide-y divide-slate-100">
              {admins.map((admin) => (
                <div key={admin.id} style={!admin.isBlocked && admin.color ? { backgroundColor: `color-mix(in srgb, ${admin.color} 10%, white)` } : undefined} className={cn("p-4 flex flex-col gap-3", admin.isBlocked && "bg-rose-50/30")}>
                  <div className="flex items-start justify-between">
                    <div className="flex items-center gap-3">
                      <div style={!admin.isBlocked && admin.color ? { backgroundColor: admin.color } : undefined} className={cn("w-10 h-10 rounded-full overflow-hidden flex items-center justify-center text-white font-bold text-sm shrink-0 border border-slate-200", admin.isBlocked ? "bg-rose-400" : !admin.color && "bg-gradient-to-br from-violet-500 to-purple-600")}>
                        {admin.avatar_url ? (
                          <img src={admin.avatar_url} alt="" className="w-full h-full object-cover" />
                        ) : (
                          admin.name.charAt(0).toUpperCase()
                        )}
                      </div>
                      <div>
                        <p className="font-bold text-slate-800 text-sm">{admin.name}</p>
                        <div className="flex items-center gap-2 mt-0.5">
                          <span className="font-mono text-[10px] text-slate-500 bg-slate-100 px-1.5 py-0.5 rounded">{admin.username}</span>
                          {admin.isBlocked && (
                            <span className="text-[9px] font-bold text-rose-600 bg-rose-100 px-1.5 py-0.5 rounded-sm">BLOCKED</span>
                          )}
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-1">
                      <button onClick={() => handleEdit(admin)} className="p-2 rounded-lg bg-slate-50 text-slate-500 hover:bg-slate-100 transition">
                        <Edit className="w-4 h-4" />
                      </button>
                      <button onClick={() => handleDelete(admin.id)} className="p-2 rounded-lg bg-rose-50 text-rose-500 hover:bg-rose-100 transition">
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                  
                  <div>
                    <p className="text-[10px] font-bold text-slate-400 mb-1.5">สิทธิเข้าถึง:</p>
                    <div className="flex flex-wrap gap-1.5">
                      {admin.permissions?.length > 0 ? (
                        admin.permissions.map(p => {
                          const pLabel = describePermission(p);
                          return (
                            <span key={p} className="inline-block text-[10px] font-bold text-violet-700 bg-violet-100 border border-violet-200 px-2 py-0.5 rounded-md">
                              {pLabel}
                            </span>
                          );
                        })
                      ) : (
                        <span className="text-xs text-slate-400">ไม่มีสิทธิเข้าถึง</span>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** Three-level access for payments, accounting and QR settings, plus staff management. */
function SensitiveAccess({ permissions, editable, onChange }: { permissions: string[]; editable: boolean; onChange: (next: string[]) => void }) {
  const levels: Level[] = ['none', 'view', 'edit'];
  return (
    <div className="space-y-2 rounded-xl border border-amber-200 bg-amber-50/40 p-3">
      <div className="flex items-center justify-between gap-2">
        <h5 className="text-xs font-black text-amber-900">สิทธิ์ระบบการเงินและข้อมูลสำคัญ</h5>
        {!editable && <span className="text-[10px] font-bold text-amber-700">กำหนดได้เฉพาะแอดมินหลัก</span>}
      </div>
      {LEVELED_PERMISSIONS.map(perm => {
        const current = levelOf(permissions, perm.id);
        return (
          <div key={perm.id} className="flex flex-col gap-1.5 rounded-lg bg-white p-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="text-xs font-bold text-slate-800">{perm.label}</p>
              <p className="text-[10px] text-slate-500">{perm.hint}</p>
            </div>
            <div className="flex shrink-0 rounded-lg border border-slate-200 p-0.5" role="radiogroup" aria-label={perm.label}>
              {levels.map(level => (
                <button key={level} type="button" role="radio" aria-checked={current === level} disabled={!editable}
                  onClick={() => onChange(withLevel(permissions, perm.id, level))}
                  className={cn('rounded-md px-2 py-1 text-[11px] font-bold transition disabled:cursor-not-allowed',
                    current === level ? (level === 'edit' ? 'bg-violet-600 text-white' : level === 'view' ? 'bg-sky-600 text-white' : 'bg-slate-600 text-white') : 'text-slate-500 hover:bg-slate-50',
                    !editable && current !== level && 'opacity-40')}>
                  {LEVEL_LABELS[level]}
                </button>
              ))}
            </div>
          </div>
        );
      })}
      <label className={cn('flex items-center gap-2 rounded-lg bg-white p-2.5 text-xs font-bold text-slate-800', editable ? 'cursor-pointer' : 'cursor-not-allowed opacity-70')}>
        <input type="checkbox" disabled={!editable} checked={permissions.includes('staff')} onChange={e => onChange(e.target.checked ? [...permissions, 'staff'] : permissions.filter(p => p !== 'staff'))} className="h-4 w-4 accent-violet-600" />
        ทีมงาน / ผู้จัด (จัดการบัญชีผู้ดูแลทั่วไป)
      </label>
    </div>
  );
}
