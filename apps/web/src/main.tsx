import { StrictMode, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { InboxEntry, Project } from '../../../packages/contracts/src/index.js';
import { api, errorText } from './api.js';
import { connectLive, disconnectLive } from './live.js';
import { Inbox } from './pages/inbox.js';
import { ProjectPage } from './pages/project.js';
import { NewProject, Projects } from './pages/projects.js';
import { RunPage } from './pages/run.js';
import { SettingsPage } from './pages/settings.js';
import { Modal } from './ui.js';
import './styles.css';

const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 5000, refetchOnWindowFocus: true } } });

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
  return <div className="auth"><form className="card" onSubmit={onSubmit}>
    <div className="brand" style={{ padding: 0 }}><Mark />autoship</div>
    <div><h1>{initialized ? '登录' : '设置访问密码'}</h1><p className="subtle" style={{ marginTop: 4 }}>{initialized ? '输入访问密码。' : '第一次使用：设置一个访问密码（至少 8 位）。'}</p></div>
    <input type="password" autoFocus placeholder="密码" value={password} onChange={event => setPassword(event.target.value)} />
    {!initialized && <input type="password" placeholder="再输入一次" value={confirm} onChange={event => setConfirm(event.target.value)} />}
    {error && <p className="error-text">{error}</p>}
    <button className="primary" disabled={submit.isPending || password.length < (initialized ? 1 : 8)}>{initialized ? '登录' : '开始使用'}</button>
  </form></div>;
}

export const Mark = () => <span className="brand-mark"><svg width="14" height="14" viewBox="0 0 32 32"><path d="M7 21l9-12 9 12" stroke="white" strokeWidth="4" fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg></span>;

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
  if (!projects.length) return <Modal title="发一条消息" onClose={onClose}><p className="subtle">先添加一个项目。</p></Modal>;
  return <Modal title="发一条消息" onClose={onClose} footer={<>
    <span className="faint small-text grow">⌘ Enter 发送</span>
    <button onClick={onClose}>取消</button>
    <button className="primary" disabled={!text.trim() || send.isPending} onClick={() => send.mutate()}>发送</button>
  </>}>
    <div className="stack">
      <select value={selected?.id} onChange={event => setProjectId(event.target.value)}>
        {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select>
      <textarea autoFocus rows={6} placeholder="想让它做什么？比如：给设置页加暗色模式；或者：看看 #42 是不是已经修好了" value={text}
        onChange={event => setText(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && text.trim()) send.mutate(); }} />
      {send.error && <p className="error-text">{errorText(send.error)}</p>}
    </div>
  </Modal>;
}

function Sidebar({ open, compose, close }: { open: boolean; compose: () => void; close: () => void }) {
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api<Project[]>('/projects') }).data ?? [];
  const inbox = useQuery({ queryKey: ['inbox', 'all'], queryFn: () => api<InboxEntry[]>('/inbox') }).data ?? [];
  const waiting = inbox.filter(entry => entry.run.status === 'waiting' || entry.run.status === 'failed').length;
  const active = (projectId: string) => inbox.filter(entry => entry.run.projectId === projectId && ['queued', 'running'].includes(entry.run.status)).length;
  const logout = useMutation({ mutationFn: () => api('/auth/logout', { body: {} }), onSuccess: () => window.dispatchEvent(new Event('autoship:unauthorized')) });
  return <aside className={`sidebar ${open ? 'open' : ''}`} onClick={event => { if ((event.target as HTMLElement).closest('a')) close(); }}>
    <div className="brand"><Mark />autoship</div>
    <button className="compose-button" onClick={compose}>＋ 发消息<kbd>⌘K</kbd></button>
    <NavLink className="nav-link" to="/" end>收件箱{waiting > 0 && <span className="count">{waiting}</span>}</NavLink>
    <div className="nav-label">项目</div>
    {projects.map(project => <NavLink key={project.id} className="nav-link" to={`/projects/${project.id}`}>
      <span className="ellipsis">{project.name}</span>{project.paused ? <span className="muted">已暂停</span> : active(project.id) > 0 && <span className="muted">{active(project.id)} 进行中</span>}
    </NavLink>)}
    <NavLink className="nav-link" to="/projects/new"><span className="faint">＋ 添加项目</span></NavLink>
    <div className="sidebar-foot">
      <NavLink className="nav-link" to="/settings">设置</NavLink>
      <button className="ghost" style={{ justifyContent: 'flex-start' }} onClick={() => logout.mutate()}>退出</button>
    </div>
  </aside>;
}

function Shell() {
  const [composing, setComposing] = useState(false), [menu, setMenu] = useState(false);
  const location = useLocation();
  useEffect(() => setMenu(false), [location.pathname]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'k' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); setComposing(true); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return <div className="app">
    <Sidebar open={menu} compose={() => setComposing(true)} close={() => setMenu(false)} />
    <main className="main">
      <div className="mobile-bar"><button className="ghost icon" onClick={() => setMenu(!menu)} aria-label="菜单">☰</button><Mark /><strong className="grow">autoship</strong><button className="small" onClick={() => setComposing(true)}>＋ 消息</button></div>
      <Routes>
        <Route path="/" element={<Inbox compose={() => setComposing(true)} />} />
        <Route path="/runs/:runId" element={<RunPage />} />
        <Route path="/projects" element={<Projects />} />
        <Route path="/projects/new" element={<NewProject />} />
        <Route path="/projects/:projectId/:tab?" element={<ProjectPage />} />
        <Route path="/settings/:tab?" element={<SettingsPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </main>
    {composing && <Composer onClose={() => setComposing(false)} />}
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
  if (state.error) return <div className="auth"><p className="error-text">连不上 autoship 服务：{errorText(state.error)}</p></div>;
  if (!state.data.authenticated) return <Auth initialized={state.data.initialized} done={() => void state.refetch()} />;
  return <Shell />;
}

createRoot(document.getElementById('root')!).render(<StrictMode>
  <QueryClientProvider client={client}><BrowserRouter><App /></BrowserRouter></QueryClientProvider>
</StrictMode>);
