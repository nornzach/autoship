import { StrictMode, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, ArrowUp, Inbox as InboxIcon, LogOut, Menu, Moon, Plus, Settings as SettingsIcon, Sun, WifiOff } from 'lucide-react';
import type { InboxEntry, Project } from '../../../packages/contracts/src/index.js';
import { api, errorText } from './api.js';
import { connectLive, disconnectLive, useLiveStatus } from './live.js';
import { Inbox } from './pages/inbox.js';
import { MonitorPage } from './pages/monitor.js';
import { ProjectPage } from './pages/project.js';
import { NewProject, Projects } from './pages/projects.js';
import { RunPage } from './pages/run.js';
import { SettingsPage } from './pages/settings.js';
import { Mark, Modal, Textarea, Toaster } from './ui.js';
import './styles.css';

const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 5000, refetchOnWindowFocus: true } } });

function useTheme() {
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    try { return localStorage.getItem('autoship:theme') === 'dark' ? 'dark' : 'light'; } catch { return 'light'; }
  });
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem('autoship:theme', theme); } catch {}
  }, [theme]);
  return { theme, toggle: () => setTheme(current => current === 'dark' ? 'light' : 'dark') };
}

function Auth({ initialized, done }: { initialized: boolean; done: () => void }) {
  const [password, setPassword] = useState(''), [confirm, setConfirm] = useState(''), [error, setError] = useState('');
  const submit = useMutation({
    mutationFn: () => api(initialized ? '/auth/login' : '/auth/setup', { body: { password } }),
    onSuccess: done,
    onError: failure => setError(errorText(failure)),
  });
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!initialized && password !== confirm) { setError('两次输入的密码不一致'); return; }
    submit.mutate();
  };
  return <div className="auth"><form onSubmit={onSubmit}>
    <Mark size={18} />
    <div><h1>{initialized ? '登录 autoship' : '欢迎使用 autoship'}</h1>
      <p className="muted" style={{ marginTop: 6 }}>{initialized ? '输入访问密码继续。' : '先设一个访问密码，至少 8 位。'}</p></div>
    <input type="password" autoFocus placeholder="访问密码" value={password} onChange={event => { setPassword(event.target.value); setError(''); }} />
    {!initialized && <input type="password" placeholder="再输入一次" value={confirm} onChange={event => { setConfirm(event.target.value); setError(''); }} />}
    {!initialized && confirm && confirm !== password && <p className="error-text">两次输入的密码不一致</p>}
    {error && <p className="error-text">{error}</p>}
    <button className="primary" disabled={submit.isPending || password.length < (initialized ? 1 : 8)}>{submit.isPending ? '请稍候…' : initialized ? '登录' : '开始使用'}</button>
  </form></div>;
}

function Composer({ onClose }: { onClose: () => void }) {
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api<Project[]>('/projects') }).data ?? [];
  const [projectId, setProjectId] = useState(() => localStorage.getItem('autoship:last-project') ?? '');
  const [text, setText] = useState('');
  const navigate = useNavigate(), queryClient = useQueryClient();
  const selected = projects.find(project => project.id === projectId) ?? projects[0];
  const send = useMutation({
    mutationFn: () => api<{ runId: string }>('/items', { body: { projectId: selected!.id, text } }),
    onSuccess: ({ runId }) => {
      localStorage.setItem('autoship:last-project', selected!.id);
      void queryClient.invalidateQueries({ queryKey: ['inbox'] });
      onClose();
      navigate(`/runs/${runId}`);
    },
  });
  if (!projects.length) return <Modal title="新消息" onClose={onClose} footer={<>
    <span className="faint small grow">消息会交给项目里的 agent 处理。</span>
    <button className="primary" onClick={() => { onClose(); navigate('/projects/new'); }}><Plus size={15} />添加项目</button>
  </>}>
    <p className="muted">先添加一个项目，再给它发消息。</p>
  </Modal>;
  return <Modal title="新消息" onClose={onClose} footer={<>
    <span className="faint small grow"><kbd>⌘</kbd> <kbd>↵</kbd> 发送 · <kbd>Esc</kbd> 关闭</span>
    <button className="primary" disabled={!text.trim() || send.isPending} onClick={() => send.mutate()}><ArrowUp size={15} />{send.isPending ? '发送中…' : '发送'}</button>
  </>}>
    <div className="composer stack">
      {projects.length > 1 && <div className="project-chips">{projects.map(project => <button key={project.id} className={project.id === selected?.id ? 'on' : ''} onClick={() => setProjectId(project.id)}>{project.name}</button>)}</div>}
      <Textarea autoFocus rows={6} placeholder={`让 ${selected?.name ?? '它'} 做点什么。比如：给设置页加暗色模式；或者：看看 #42 是不是已经修好了`} value={text}
        onChange={event => setText(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && text.trim() && !send.isPending) send.mutate(); }} />
      {send.error && <p className="error-text">{errorText(send.error)}</p>}
    </div>
  </Modal>;
}

function Sidebar({ open, compose, close, theme, toggleTheme }: { open: boolean; compose: () => void; close: () => void; theme: 'light' | 'dark'; toggleTheme: () => void }) {
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api<Project[]>('/projects') }).data ?? [];
  const inbox = useQuery({ queryKey: ['inbox', 'all'], queryFn: () => api<InboxEntry[]>('/inbox') }).data ?? [];
  const waiting = inbox.filter(entry => entry.run.status === 'waiting' || entry.run.status === 'failed').length;
  const running = inbox.filter(entry => entry.run.status === 'running').length;
  const active = (projectId: string) => inbox.filter(entry => entry.run.projectId === projectId && ['queued', 'running'].includes(entry.run.status)).length;
  const logout = useMutation({ mutationFn: () => api('/auth/logout', { body: {} }), onSuccess: () => window.dispatchEvent(new Event('autoship:unauthorized')) });
  return <>
    <div className={`scrim ${open ? 'open' : ''}`} onClick={close} />
    <aside className={`sidebar ${open ? 'open' : ''}`} onClick={event => { if ((event.target as HTMLElement).closest('a')) close(); }}>
      <div className="brand"><Mark /><span>autoship</span><span className="brand-tag">v2</span></div>
      <button className="compose" onClick={compose} title="新消息（⌘K）"><Plus size={15} /><span>新消息</span><kbd>⌘K</kbd></button>
      <div className="nav-section">
        <NavLink className="nav-link" to="/" end title="收件箱"><InboxIcon size={15} /><span>收件箱</span>{waiting > 0 && <span className="count">{waiting}</span>}</NavLink>
        <NavLink className="nav-link" to="/monitor" title="运行台"><Activity size={15} /><span>运行台</span>{running > 0 && <span className="side"><span className="project-dot live" />{running}</span>}</NavLink>
      </div>
      <div className="nav-label">项目</div>
      <div className="nav-section grow">
        {projects.map(project => {
          const running = active(project.id);
          const dot = `project-dot ${project.paused ? 'paused' : running ? 'live' : ''}`;
          return <NavLink key={project.id} className="nav-link" to={`/projects/${project.id}`} title={`${project.name}${project.repo ?? project.localPath ? ` · ${project.repo ?? project.localPath}` : ''}`}>
            <span className="project-badge" aria-hidden="true">{project.name.trim().slice(0, 2).toUpperCase()}<span className={dot} /></span>
            <span className={dot} /><span className="ellipsis">{project.name}</span>
            {project.paused ? <span className="side">暂停</span> : running > 0 && <span className="side">{running}</span>}
          </NavLink>;
        })}
        <NavLink className="nav-link nav-add" to="/projects/new" end title="添加项目"><Plus size={14} /><span>添加项目</span></NavLink>
      </div>
      <div className="sidebar-foot">
        <button className="ghost" onClick={toggleTheme} aria-label="切换明暗主题" title={theme === 'dark' ? '浅色模式' : '深色模式'}>
          {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
          <span>{theme === 'dark' ? '浅色模式' : '深色模式'}</span>
        </button>
        <NavLink className="nav-link" to="/settings" title="设置"><SettingsIcon size={15} /><span>设置</span></NavLink>
        <button className="ghost" onClick={() => logout.mutate()} title="退出"><LogOut size={15} /><span>退出</span></button>
      </div>
    </aside>
  </>;
}

function Shell() {
  const [composing, setComposing] = useState(false), [menu, setMenu] = useState(false);
  const { theme, toggle } = useTheme();
  const liveStatus = useLiveStatus();
  const location = useLocation();
  useEffect(() => setMenu(false), [location.pathname]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'k' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); setComposing(true); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return <div className="app">
    <Sidebar open={menu} compose={() => setComposing(true)} close={() => setMenu(false)} theme={theme} toggleTheme={toggle} />
    <main className="main">
      {liveStatus === 'reconnecting' && <div className="live-banner" role="status"><WifiOff size={13} />实时连接已断开，正在自动重连…</div>}
      <div className="mobile-bar"><button className="ghost icon" onClick={() => setMenu(!menu)} aria-label="菜单"><Menu size={18} /></button><Mark /><strong className="grow">autoship</strong>
        <button className="ghost icon" aria-label="切换明暗主题" onClick={toggle}>{theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}</button>
        <button className="icon primary" aria-label="新消息" onClick={() => setComposing(true)}><Plus size={16} /></button></div>
      <Routes>
        <Route path="/" element={<Inbox />} />
        <Route path="/runs/:runId" element={<RunPage />} />
        <Route path="/monitor" element={<MonitorPage />} />
        <Route path="/projects" element={<Projects />} />
        <Route path="/projects/new" element={<NewProject />} />
        <Route path="/projects/:projectId/:tab?" element={<ProjectPage compose={() => setComposing(true)} />} />
        <Route path="/settings/:tab?" element={<SettingsPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </main>
    {composing && <Composer onClose={() => setComposing(false)} />}
    <Toaster />
  </div>;
}

function App() {
  const state = useQuery({ queryKey: ['auth'], queryFn: () => api<{ initialized: boolean; authenticated: boolean }>('/auth/state') });
  useEffect(() => {
    const onUnauthorized = () => { disconnectLive(); client.removeQueries({ predicate: query => query.queryKey[0] !== 'auth' }); void state.refetch(); };
    window.addEventListener('autoship:unauthorized', onUnauthorized);
    return () => window.removeEventListener('autoship:unauthorized', onUnauthorized);
  }, [state]);
  useEffect(() => { if (state.data?.authenticated) connectLive(client); }, [state.data?.authenticated]);
  if (state.isPending) return null;
  if (state.error) return <div className="auth"><div className="notice bad">连不上 autoship 服务：{errorText(state.error)}。确认服务已经启动后刷新页面。</div></div>;
  if (!state.data.authenticated) return <Auth initialized={state.data.initialized} done={() => void state.refetch()} />;
  return <Shell />;
}

createRoot(document.getElementById('root')!).render(<StrictMode>
  <QueryClientProvider client={client}><BrowserRouter><App /></BrowserRouter></QueryClientProvider>
</StrictMode>);
