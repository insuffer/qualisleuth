import { useEffect, useRef, useState } from 'react';
import {
  BookOpen,
  Check,
  CircleHelp,
  ClipboardList,
  Database,
  FileText,
  Gauge,
  History,
  RotateCcw,
  Settings,
  ShieldCheck,
  UserCheck,
  X,
} from 'lucide-react';
import { navigate } from '../lib/router';
import { cx } from '../lib/format';
import { pendingApprovalCount, useApp } from '../store/AppStore';
import type { ToastMessage } from '../types';

const ROLE_LABEL: Record<string, string> = {
  qe: '质量工程师',
  quality_supervisor: '质量主管',
  quality_lead: '质量负责人',
  process_engineer: '工艺工程师',
  equipment_engineer: '设备工程师',
  customer_quality: '客户质量',
  auditor: '审计员',
};

export function LogoMark({ size = 36 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 40 40" fill="none" aria-hidden="true">
      <rect width="40" height="40" rx="11" fill="url(#ql-bg)" />
      <circle cx="19" cy="19" r="8.6" stroke="#172A4A" strokeWidth="3" />
      <path d="M23.4 23.6L29.2 29.4" stroke="#4458EA" strokeWidth="3.4" strokeLinecap="round" />
      <circle cx="19" cy="19" r="2.4" fill="#4458EA" />
      <defs>
        <linearGradient id="ql-bg" x1="4" y1="2" x2="36" y2="38" gradientUnits="userSpaceOnUse">
          <stop stopColor="#F3F6FF" />
          <stop offset="1" stopColor="#CFD9F4" />
        </linearGradient>
      </defs>
    </svg>
  );
}

interface NavItem {
  key: string;
  label: string;
  icon: typeof ClipboardList;
  href: string;
  badge?: string | number;
  badgeTone?: 'neutral' | 'danger';
  dot?: boolean;
  soon?: boolean;
}

interface SidebarProps {
  path: string;
  open: boolean;
  onClose: () => void;
}

export function Sidebar({ path, open, onClose }: SidebarProps) {
  const {
    data,
    resetDemo,
    pushToast,
    user,
    users,
    switchUser,
    connected,
    policy,
    demoMode,
    demoResetAllowed,
  } = useApp();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onDocClick = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [menuOpen]);

  const pending = pendingApprovalCount(data);

  const isActive = (item: NavItem): boolean => {
    if (item.key === 'cases') {
      return path === '/' || path === '/cases' || path.startsWith('/cases/');
    }
    return path === item.href || path.startsWith(`${item.href}/`);
  };

  const mainNav: NavItem[] = [
    {
      key: 'cases',
      label: '调查案件',
      icon: ClipboardList,
      href: '/cases',
      badge: data.caseOrder.length,
      badgeTone: 'neutral',
    },
    {
      key: 'approvals',
      label: '人工审批',
      icon: UserCheck,
      href: '/approvals',
      badge: pending,
      badgeTone: 'danger',
    },
    { key: 'knowledge', label: '历史案例与知识库', icon: BookOpen, href: '/knowledge' },
    { key: 'reports', label: '报告生成', icon: FileText, href: '/reports' },
    { key: 'trace', label: 'Trace 回放', icon: History, href: '/trace' },
  ];

  const platformNav: NavItem[] = [
    { key: 'sources', label: '数据源管理', icon: Database, href: '/sources', dot: true },
    { key: 'evaluation', label: '评测报告', icon: Gauge, href: '/evaluation' },
    { key: 'audit', label: '账号与访问审计', icon: ShieldCheck, href: '/audit' },
    { key: 'settings', label: '系统设置', icon: Settings, href: '/settings' },
    { key: 'help', label: '帮助中心', icon: CircleHelp, href: '/help' },
  ];

  const go = (href: string) => {
    navigate(href);
    onClose();
  };

  const handleReset = async () => {
    setMenuOpen(false);
    const ok = await resetDemo();
    if (!ok) return;
    pushToast('服务端演示数据已重置为初始状态（Harness Trace 与 SQLite 投影已重建）', 'success' as ToastMessage['tone']);
    navigate('/cases/QE-2025-0318');
    onClose();
  };

  const handleSwitchUser = async (userId: string) => {
    const ok = await switchUser(userId);
    if (ok) setMenuOpen(false);
  };

  const roleText = user.roles.map((role) => ROLE_LABEL[role] ?? role).join(' / ');
  const scopeText = user.dataScope.allowAll
    ? '全部工厂'
    : [user.dataScope.factories?.[0], user.dataScope.lines?.[0]].filter(Boolean).join(' · ') || '限定范围';

  const renderNav = (items: NavItem[]) =>
    items.map((item) => {
      const Icon = item.icon;
      const active = isActive(item);
      return (
        <button
          key={item.key}
          type="button"
          className={cx('nav-item', active && 'active')}
          onClick={() => go(item.href)}
          aria-current={active ? 'page' : undefined}
        >
          <Icon size={17} strokeWidth={1.9} className="nav-icon" />
          <span className="nav-label">{item.label}</span>
          {item.badge !== undefined && item.badge !== 0 && (
            <span className={cx('nav-badge', item.badgeTone === 'danger' && 'danger')}>{item.badge}</span>
          )}
          {item.badge === 0 && item.badgeTone === 'danger' && null}
          {item.dot && <span className="nav-dot" aria-label="1 个数据源降级" />}
        </button>
      );
    });

  return (
    <>
      <div
        className={cx('sidebar-scrim', open && 'show')}
        onClick={onClose}
        aria-hidden="true"
      />
      <aside className={cx('sidebar', open && 'open')} aria-label="主导航">
        <div className="brand-row">
          <LogoMark />
          <div className="brand-text">
            <div className="brand-name">QualiSleuth</div>
            <div className="brand-sub">质量异常调查 Agent</div>
          </div>
          <button type="button" className="sidebar-close" onClick={onClose} aria-label="关闭导航">
            <X size={18} />
          </button>
        </div>

        <nav className="nav-scroll" aria-label="工作区">
          <div className="nav-group">{renderNav(mainNav)}</div>
          <div className="nav-section-label">平台管理</div>
          <div className="nav-group">{renderNav(platformNav)}</div>
        </nav>

        <div className="sidebar-footer" ref={menuRef}>
          {menuOpen && (
            <div className="profile-menu profile-menu-users" role="menu">
              <div className="profile-menu-label">
                {demoMode && users.length > 0
                  ? '切换演示身份（服务端 SSO 目录 · 仅提交 userId）'
                  : '当前登录身份（QualiRoot SSO）'}
              </div>
              {users.map((candidate) => (
                <button
                  key={candidate.userId}
                  type="button"
                  role="menuitemradio"
                  aria-checked={candidate.userId === user.userId}
                  className={cx('profile-user-item', candidate.userId === user.userId && 'is-active')}
                  onClick={() => void handleSwitchUser(candidate.userId)}
                >
                  <span className="avatar avatar-sm">{candidate.displayName.slice(0, 1)}</span>
                  <span className="profile-user-text">
                    <strong>{candidate.displayName}</strong>
                    <em>
                      {candidate.roles.map((role) => ROLE_LABEL[role] ?? role).join(' / ')}
                      {candidate.dataScope.allowAll
                        ? ' · 全部范围'
                        : ` · ${candidate.dataScope.factories?.[0] ?? ''}${candidate.dataScope.lines?.[0] ? ` / ${candidate.dataScope.lines[0]}` : ''}`}
                    </em>
                  </span>
                  {candidate.userId === user.userId && <Check size={13} />}
                </button>
              ))}
              {!demoMode && (
                <div className="profile-menu-note">
                  当前身份：{user.displayName} · {roleText} · {scopeText}
                </div>
              )}
              {demoResetAllowed && (
                <>
                  <div className="profile-menu-divider" />
                  <button type="button" role="menuitem" onClick={() => void handleReset()}>
                    <RotateCcw size={14} />
                    重置服务端演示数据
                  </button>
                </>
              )}
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  go('/audit');
                }}
              >
                <ShieldCheck size={14} />
                查看账号与权限
              </button>
              <div className="profile-menu-note">
                {connected ? 'Host API 已连接 · SSE 实时投影' : 'Host API 重连中…'} · {policy?.policyId ?? '—'}
              </div>
            </div>
          )}
          <button
            type="button"
            className="profile-card"
            onClick={() => setMenuOpen((prev) => !prev)}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            title={`${user.displayName} · ${roleText} · ${scopeText}${demoMode && users.length > 0 ? '（点击切换演示身份）' : ''}`}
          >
            <span className="avatar">{user.displayName.slice(0, 1)}</span>
            <span className="profile-text">
              <span className="profile-name">{user.displayName}</span>
              <span className="profile-role">{roleText} · SSO</span>
            </span>
            <span className={cx('profile-conn-dot', connected && 'is-online')} aria-label={connected ? '已连接' : '重连中'} />
          </button>
        </div>
      </aside>
    </>
  );
}
