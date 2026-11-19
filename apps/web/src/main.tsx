import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createHashRouter, RouterProvider, Navigate, NavLink, Route, Routes, useNavigate, useParams, useMatch, Link } from 'react-router-dom';
import { QueryClient, QueryClientProvider, useIsMutating, useMutation, useQuery } from '@tanstack/react-query';
import type { Project } from '../../../packages/contracts/src/index.js';
import { useSubmission } from './forms.js';
import { Login, Account } from './auth.js';
import type { Session } from './auth.js';
import { Compose } from './compose.js';
import { Tasks } from './tasks.js';
import { ExecutionPanel } from './execution.js';
import { Monitor } from './monitor.js';
import { Projects } from './projects.js';
import { ProjectWizard } from './project-wizard.js';
import { Connections } from './connections.js';
import { ProjectOnboarding } from './onboarding.js';
import { ProfileEditor } from './profile-editor.js';
import { Settings } from './settings.js';
import type { SettingsLeaveGuard } from './use-configuration.js';
import { api, errorText } from './api.js';
import { useProjectEvents } from './events.js';
import { Icon, Mark } from './icons.js';
import './style.css';
import './setup.css';
import './settings.css';
import './polish.css';

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 3000 }, mutations: { retry: false } } });

function Workspace({ token, projects, pending, error, refresh, leaveGuard }: { token: string; projects: Project[]; pending: boolean; error: unknown; refresh: () => void; leaveGuard: SettingsLeaveGuard }) {
  const { projectId = '' } = useParams();
  if (pending) return <div className="empty-state" role="status">正在读取项目…</div>;
  if (!projects.some(project => project.id === projectId)) return <div className="empty-state"><h1>无法打开此项目</h1><p>{error ? errorText(error) : '项目不存在，或当前账号无法访问。不会自动切换到其他项目。'}</p><code>{projectId}</code><div className="form-actions"><button className="quiet" onClick={refresh}>重新读取项目</button><Link className="primary" to="/projects">返回项目管理</Link></div></div>;
  return <Routes>
    <Route path="tasks/:runId?" element={<Tasks key={projectId} token={token} projectId={projectId} />} />
    <Route path="new" element={<Tasks key={projectId} token={token} projectId={projectId} />} />
    <Route path="monitor" element={<div className="standalone-page"><Monitor token={token} projectId={projectId} /></div>} />
    <Route path="settings/*" element={<Settings key={projectId} token={token} projectId={projectId} projectName={projects.find(project => project.id === projectId)!.name} leaveGuard={leaveGuard}
      overview={<ProjectOnboarding key={`ready-${projectId}`} token={token} projectId={projectId} />}
      execution={<ExecutionPanel key={projectId} token={token} projectId={projectId} />}
      repository={<ProfileEditor key={`profile-${projectId}`} token={token} projectId={projectId} />} />} />
    <Route path="*" element={<Navigate to={`/projects/${projectId}/tasks`} replace />} />
  </Routes>;
}

function Dashboard({ session, signedOut }: { session: Session; signedOut: (message: string) => void }) {
  const { token } = session, submission = useSubmission(token), navigate = useNavigate();
  const settingsLeaveGuard = useRef<(() => boolean) | null>(null);
  const projectMatch = useMatch('/projects/:projectId/*');
  const query = useQuery({ queryKey: ['projects'], queryFn: () => api<{ projects: Project[] }>(token, '/projects') });
  const projects = query.data?.projects ?? [];
  const projectId = projectMatch?.params.projectId ?? '';
  const project = projects.find(item => item.id === projectId);
  const stream = useProjectEvents(token, project?.id ?? '');
  const creating = useIsMutating({ mutationKey: ['project-create'] }) > 0;
  const savingConfiguration = useIsMutating({ mutationKey: ['configuration-write'] }) > 0;
  const logout = useMutation({ mutationFn: () => api(token, '/auth/logout', { method: 'POST' }), onSuccess: () => signedOut('已退出登录，服务端会话已撤销。') });
  const busy = submission.isPending || creating || logout.isPending || savingConfiguration;
  const guard = (event: React.MouseEvent) => { if (busy) event.preventDefault(); };
  const exit = () => { if (!submission.isSubmitting() && !creating && !logout.isPending && settingsLeaveGuard.current?.() !== false) logout.mutate(); };
  return <div className="shell">
    <aside className="app-rail"><Link className="brand-symbol" to="/projects" onClick={guard} title="autoship 项目管理" aria-label="autoship 项目管理"><Mark /></Link>
      <nav className="global-navigation" aria-label="全局导航">
        <NavLink to="/projects" onClick={guard} title="项目管理"><Icon name="projects" /><span>项目</span></NavLink>
        <NavLink to="/connections" onClick={guard} title="连接管理"><Icon name="connections" /><span>连接</span></NavLink>
        <NavLink to="/settings" onClick={guard} title="全局设置"><Icon name="settings" /><span>设置</span></NavLink>
        <NavLink to="/account" onClick={guard} title="账号"><Icon name="account" /><span>账号</span></NavLink>
      </nav>
      {project && <nav className="project-navigation" aria-label="项目导航"><NavLink to={`/projects/${projectId}/tasks`} onClick={guard} title="任务工作区"><Icon name="tasks" /><span>任务</span></NavLink><NavLink to={`/projects/${projectId}/monitor`} onClick={guard} title="运行监控"><Icon name="activity" /><span>监控</span></NavLink><NavLink to={`/projects/${projectId}/settings`} onClick={guard} title="项目设置"><Icon name="settings" /><span>设置</span></NavLink></nav>}
      <button className="rail-logout" title="退出登录" aria-label="退出登录" disabled={busy} onClick={exit}><Icon name="logout" size={18} /></button>
    </aside>
    <div className="workspace-shell"><header className="workspace-top"><div className="workspace-brand"><strong>autoship</strong><span className="header-divider">/</span>
      <label className="sr-only" htmlFor="project">切换项目</label><select id="project" value={project?.id ?? ''} disabled={busy || query.isPending} onChange={event => navigate(event.target.value ? `/projects/${event.target.value}/tasks` : '/projects')}><option value="">项目管理</option>{projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select>
    </div><div className="workspace-top-right">{project && <span className={`connection ${stream}`} role="status"><i />{{ live: '实时连接', connecting: '连接中', reconnecting: '连接中断 · 重连中', unauthorized: '会话已失效' }[stream]}</span>}<Link className="account-link" to="/account" onClick={guard} title={`账号：${session.user.username}`}><Icon name="account" size={15} /><span>{session.user.username}</span></Link></div></header>
      {logout.error && <div className="inline-error" role="alert">退出尚未确认：{errorText(logout.error)} <button className="text-button" onClick={exit}>重试服务端退出</button></div>}
      <Routes>
        <Route path="/projects" element={<div className="standalone-page"><Projects projects={projects} pending={query.isPending} fetching={query.isFetching} error={query.error} refresh={() => void query.refetch()} /></div>} />
        <Route path="/projects/new" element={<div className="standalone-page"><ProjectWizard token={token} /></div>} />
        <Route path="/connections" element={<div className="standalone-page"><Connections token={token} /></div>} />
        <Route path="/settings/*" element={<Settings key="global" token={token} leaveGuard={settingsLeaveGuard} />} />
        <Route path="/account" element={<div className="standalone-page"><Account token={token} user={session.user} expiresAt={session.expiresAt} signedOut={signedOut} logout={exit} loggingOut={busy} /></div>} />
        <Route path="/projects/:projectId/*" element={<Workspace token={token} projects={projects} pending={query.isPending} error={query.error} refresh={() => void query.refetch()} leaveGuard={settingsLeaveGuard} />} />
        <Route path="/" element={<Navigate to="/projects" replace />} />
        <Route path="*" element={<div className="empty-state"><h1>页面不存在</h1><Link to="/projects">返回项目管理</Link></div>} />
      </Routes>
    </div>
    <Compose submission={submission} projectIds={projects.map(item => item.id)} />
  </div>;
}
function App() {
  const [session, setSession] = useState<Session | null>(null), [message, setMessage] = useState('');
  const signedOut = (reason: string) => { setSession(null); setMessage(reason); queryClient.clear(); };
  useEffect(() => {
    if (!session) return;
    const expired = (event: Event) => { if ((event as CustomEvent<string>).detail === session.token) signedOut('会话已失效，请重新登录。登录后将返回原目标页面。'); };
    window.addEventListener('autoship:session-expired', expired);
    return () => window.removeEventListener('autoship:session-expired', expired);
  }, [session]);
  return <QueryClientProvider client={queryClient}>{session ? <Dashboard session={session} signedOut={signedOut} /> : <Login message={message} connect={value => { queryClient.clear(); setMessage(''); setSession(value); }} />}</QueryClientProvider>;
}
// The data-router variant preserves hash URLs and supports blocking SPA navigation with dirty drafts.
const router = createHashRouter([{ path: '*', element: <App /> }]);
createRoot(document.getElementById('root')!).render(<React.StrictMode><RouterProvider router={router} /></React.StrictMode>);
