import React, { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
  GitPullRequest,
  FolderGit2,
  Settings,
  Users,
  LogOut,
  KeyRound,
  Key,
  X,
  AlertCircle,
  CheckCircle2,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { api } from '../lib/api';
import { ApiTokensModal } from './ApiTokensModal';

export function Layout({ children }: { children: React.ReactNode }) {
  const { user, logout } = useAuth();
  const location = useLocation();
  const isAdmin = user?.role === 'admin';

  const [tokensOpen, setTokensOpen] = useState(false);
  const [pwdOpen, setPwdOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [pwdSaving, setPwdSaving] = useState(false);
  const [pwdError, setPwdError] = useState('');
  const [pwdSuccess, setPwdSuccess] = useState(false);

  const navItems = [
    {
      to: '/',
      label: '审核任务',
      icon: GitPullRequest,
      match: (p: string) => p === '/' || p.startsWith('/tasks'),
    },
    ...(isAdmin
      ? [
          {
            to: '/repos',
            label: '仓库管理',
            icon: FolderGit2,
            match: (p: string) => p.startsWith('/repos'),
          },
          {
            to: '/settings',
            label: '模型与设置',
            icon: Settings,
            match: (p: string) => p.startsWith('/settings'),
          },
          {
            to: '/users',
            label: '成员管理',
            icon: Users,
            match: (p: string) => p.startsWith('/users'),
          },
        ]
      : []),
  ];

  const openPwdModal = () => {
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setPwdError('');
    setPwdSuccess(false);
    setPwdOpen(true);
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwdError('');
    setPwdSuccess(false);

    if (newPassword.length < 6) {
      setPwdError('新密码长度至少 6 位');
      return;
    }
    if (newPassword !== confirmPassword) {
      setPwdError('两次输入的新密码不一致');
      return;
    }

    setPwdSaving(true);
    try {
      await api.changePassword(currentPassword, newPassword);
      setPwdSuccess(true);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setTimeout(() => {
        setPwdOpen(false);
        setPwdSuccess(false);
      }, 1200);
    } catch (err) {
      setPwdError(err instanceof Error ? err.message : '修改密码失败');
    } finally {
      setPwdSaving(false);
    }
  };

  return (
    <div className="min-h-screen flex flex-col bg-[#f3f5f8]">
      <header className="bg-[#1e2530] text-white shadow-sm sticky top-0 z-30">
        <div className="max-w-[1440px] mx-auto px-5 h-12 flex items-center justify-between">
          <div className="flex items-center gap-6">
            <Link
              to="/"
              className="font-bold text-base tracking-tight text-white flex items-center gap-2"
            >
              <span className="inline-flex h-6 w-6 items-center justify-center rounded bg-blue-600 text-xs font-bold">
                CR
              </span>
              <span>codereview</span>
            </Link>
            <nav className="flex items-center gap-1">
              {navItems.map((item) => {
                const active = item.match(location.pathname);
                const Icon = item.icon;
                return (
                  <Link
                    key={item.to}
                    to={item.to}
                    className={`flex items-center gap-1.5 px-3 py-1.5 rounded text-sm transition-colors ${
                      active
                        ? 'bg-white/10 text-white font-medium'
                        : 'text-slate-300 hover:text-white hover:bg-white/5'
                    }`}
                  >
                    <Icon className="w-4 h-4" />
                    {item.label}
                  </Link>
                );
              })}
            </nav>
          </div>

          <div className="flex items-center gap-4 text-sm">
            <span className="text-slate-300">{user?.username}</span>
            <button
              type="button"
              onClick={() => setTokensOpen(true)}
              className="flex items-center gap-1 text-slate-300 hover:text-white transition-colors cursor-pointer"
            >
              <Key className="w-3.5 h-3.5" />
              API 令牌
            </button>
            <button
              type="button"
              onClick={openPwdModal}
              className="flex items-center gap-1 text-slate-300 hover:text-white transition-colors cursor-pointer"
            >
              <KeyRound className="w-3.5 h-3.5" />
              修改密码
            </button>
            <button
              type="button"
              onClick={() => void logout()}
              className="flex items-center gap-1 text-slate-300 hover:text-white transition-colors cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              退出
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-[1440px] w-full mx-auto px-5 py-5">{children}</main>

      <ApiTokensModal open={tokensOpen} onClose={() => setTokensOpen(false)} />

      {pwdOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-[1px]">
          <div className="w-full max-w-md rounded-lg bg-white shadow-xl border border-slate-200 overflow-hidden">
            <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100">
              <h2 className="text-base font-semibold text-slate-900">修改登录密码</h2>
              <button
                type="button"
                onClick={() => setPwdOpen(false)}
                className="text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={(e) => void handleChangePassword(e)} className="p-5 space-y-4">
              {pwdError && (
                <div className="flex items-start gap-2 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 border border-rose-200">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{pwdError}</span>
                </div>
              )}
              {pwdSuccess && (
                <div className="flex items-center gap-2 rounded-md bg-emerald-50 px-3 py-2 text-xs text-emerald-700 border border-emerald-200">
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  <span>密码已修改成功</span>
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">当前密码</label>
                <input
                  type="password"
                  required
                  autoComplete="current-password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">
                  新密码（至少 6 位）
                </label>
                <input
                  type="password"
                  required
                  minLength={6}
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">确认新密码</label>
                <input
                  type="password"
                  required
                  minLength={6}
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setPwdOpen(false)}
                  className="rounded-md border border-slate-300 px-4 py-1.5 text-sm text-slate-700 hover:bg-slate-50 cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={pwdSaving}
                  className="rounded-md bg-blue-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50 cursor-pointer"
                >
                  {pwdSaving ? '提交中...' : '确认修改'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
