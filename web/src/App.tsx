import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Menu, ShieldAlert } from 'lucide-react';
import { useRoute, navigate } from './lib/router';
import { pendingApprovalCount, useApp } from './store/AppStore';
import { Sidebar, LogoMark } from './components/Sidebar';
import { ToastViewport } from './components/Overlays';
import { WorkbenchPage } from './pages/WorkbenchPage';
import { CasesPage } from './pages/CasesPage';
import { ApprovalsPage } from './pages/ApprovalsPage';
import { KnowledgePage } from './pages/KnowledgePage';
import { ReportsPage } from './pages/ReportsPage';
import { TracePage } from './pages/TracePage';
import { SourcesPage } from './pages/SourcesPage';
import { EvaluationPage } from './pages/EvaluationPage';
import { AuditPage } from './pages/AuditPage';
import { SettingsPage } from './pages/SettingsPage';
import { HelpPage } from './pages/HelpPage';

export default function App() {
  const route = useRoute();
  const { data } = useApp();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const pendingCount = pendingApprovalCount(data);

  useEffect(() => {
    setSidebarOpen(false);
    const scroller = document.querySelector('.app-main');
    if (scroller) scroller.scrollTop = 0;
    window.scrollTo({ top: 0 });
  }, [route.raw]);

  const [first, second] = route.segments;
  let page: ReactNode;
  let activePath = route.path;

  if (!first) {
    if (data.caseOrder.length === 0 || !data.currentCaseId) {
      page = <CasesPage />;
    } else {
      page = <WorkbenchPage caseId={data.currentCaseId} />;
    }
    activePath = '/cases';
  } else if (first === 'cases') {
    if (second) {
      page = <WorkbenchPage caseId={decodeURIComponent(second)} />;
    } else {
      page = <CasesPage />;
    }
    activePath = '/cases';
  } else if (first === 'approvals') {
    page = <ApprovalsPage />;
  } else if (first === 'knowledge') {
    page = <KnowledgePage />;
  } else if (first === 'reports') {
    page = <ReportsPage />;
  } else if (first === 'trace') {
    page = (
      <TracePage
        initialCaseId={route.query.get('case') ?? undefined}
        focusEvidenceId={route.query.get('focus') ?? undefined}
      />
    );
  } else if (first === 'sources') {
    page = <SourcesPage />;
  } else if (first === 'evaluation') {
    page = <EvaluationPage />;
  } else if (first === 'audit') {
    page = <AuditPage />;
  } else if (first === 'settings') {
    page = <SettingsPage />;
  } else if (first === 'help') {
    page = <HelpPage />;
  } else {
    page = (
      <div className="page-missing">
        <div className="missing-card">
          <div className="missing-icon">
            <ShieldAlert size={22} />
          </div>
          <h1>页面不存在</h1>
          <p>无法识别路径 {route.path}，请返回调查工作台。</p>
          <button
            type="button"
            className="btn btn-primary-dark"
            onClick={() => navigate(`/cases/${data.currentCaseId}`)}
          >
            返回调查工作台
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <Sidebar path={activePath} open={sidebarOpen} onClose={() => setSidebarOpen(false)} />
      <div className="app-main-wrap">
        <header className="mobile-topbar">
          <button
            type="button"
            className="mobile-menu-btn"
            onClick={() => setSidebarOpen(true)}
            aria-label="打开导航菜单"
          >
            <Menu size={19} />
          </button>
          <button type="button" className="mobile-brand" onClick={() => navigate('/')}>
            <LogoMark size={26} />
            <span>QualiSleuth</span>
          </button>
          {pendingCount > 0 && (
            <button
              type="button"
              className="mobile-pending"
              onClick={() => navigate('/approvals')}
              aria-label={`${pendingCount} 项待审批`}
            >
              <i />
              {pendingCount} 项待审批
            </button>
          )}
        </header>
        <main className="app-main">{page}</main>
      </div>
      <ToastViewport />
    </div>
  );
}
