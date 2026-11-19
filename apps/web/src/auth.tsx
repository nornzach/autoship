import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, ApiError, errorText } from './api.js';
import { Mark } from './icons.js';
import type { AuthSession } from '../../../packages/contracts/src/auth.js';

export type Session = AuthSession;

export function Login({ connect, message }: { connect: (session: Session) => void; message: string }) {
  const status = useQuery({ queryKey: ['auth-status'], queryFn: () => api<{ initialized: boolean }>('', '/auth/status'), staleTime: 0 });
  const setup = status.data?.initialized === false;
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [setupToken, setSetupToken] = useState('');
  const [validation, setValidation] = useState('');
  const login = useMutation({ mutationFn: () => api<Session>('', setup ? '/auth/setup' : '/auth/login', {
    method: 'POST', body: JSON.stringify(setup ? { setupToken, username: username.trim(), password } : { username: username.trim(), password }),
  }), onSuccess: session => { setPassword(''); setConfirmation(''); setSetupToken(''); connect(session); } });
  return <main className="login"><div className="login-card">
    <div className="brand"><Mark /> autoship</div><p className="eyebrow">FROM INTENT TO EVIDENCE</p>
    <h1>{setup ? '建立你的工作区' : '欢迎回到工作区'}</h1>
    <p className="muted">{setup ? '首次使用，创建维护者账号。随后连接 Git、模型与项目。' : '登录后继续管理项目、任务与执行证据。'}</p>
    {message && <p className="notice neutral" role="status">{message}</p>}
    {status.isPending && <p className="notice neutral" role="status">正在读取账号初始化状态…</p>}
    {status.isError && <div className="notice warning"><p role="alert">{errorText(status.error)}</p><button className="quiet" onClick={() => void status.refetch()}>重新读取初始化状态</button></div>}
    {status.data && <form onSubmit={event => {
      event.preventDefault();
      if (login.isPending) return;
      if (setup && password !== confirmation) { setValidation('两次输入的密码不一致。'); return; }
      setValidation(''); login.mutate();
    }}>
      <fieldset disabled={login.isPending} className="form-fields">
        {setup && <label>部署一次性初始化码<input type="password" autoComplete="off" value={setupToken} onChange={event => setSetupToken(event.target.value)} required maxLength={4096} /><span className="field-help">由部署维护者提供，仅用于首次创建账号。它不是 Git Token 或模型 Key。</span></label>}
        <label>用户名<input autoComplete="username" value={username} minLength={3} maxLength={64} onChange={event => setUsername(event.target.value)} required /></label>
        <label>密码<input type="password" autoComplete={setup ? 'new-password' : 'current-password'} value={password} onChange={event => setPassword(event.target.value)} minLength={12} maxLength={256} required /><span className="field-help">12–256 个字符</span></label>
        {setup && <label>确认密码<input type="password" autoComplete="new-password" value={confirmation} onChange={event => setConfirmation(event.target.value)} minLength={12} maxLength={256} required /></label>}
      </fieldset>
      {(validation || login.error) && <p className="error" role="alert">{validation || (login.error instanceof ApiError && login.error.status === 401 ? setup ? '初始化码无效，请向部署维护者核对。' : '用户名或密码不正确。' : errorText(login.error))}</p>}
      <button className="primary" disabled={login.isPending || username.trim().length < 3}>{login.isPending ? '正在提交…' : setup ? '创建账号并进入' : '登录工作区'}</button>
      {login.isError && setup && <button type="button" className="text-button" onClick={() => void status.refetch()}>重新读取初始化状态</button>}
    </form>}
    <p className="fine-print">会话仅保留在当前页面内存中，不写入 Cookie 或本地存储。刷新页面需重新登录。</p>
  </div></main>;
}

export function Account({ token, user, expiresAt, signedOut, logout, loggingOut }: {
  token: string; user: Session['user']; expiresAt: string; signedOut: (message: string) => void; logout: () => void; loggingOut: boolean;
}) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [validation, setValidation] = useState('');
  const change = useMutation({ mutationFn: () => api(token, '/auth/password', { method: 'PUT', body: JSON.stringify({ currentPassword, password }) }),
    onSuccess: () => { setCurrentPassword(''); setPassword(''); setConfirmation(''); signedOut('密码已修改，所有会话已撤销。请使用新密码登录。'); } });
  return <div className="management-content narrow-content"><header className="page-heading"><div><p className="eyebrow">ACCOUNT</p><h1>账号</h1><p className="muted">管理当前维护者身份与登录安全。</p></div></header>
    <section className="setup-card"><div className="section-heading"><div><h2>{user.username}</h2><p className="fine-print">会话到期：{new Date(expiresAt).toLocaleString('zh-CN')}</p></div><button className="quiet" disabled={loggingOut || change.isPending} onClick={logout}>{loggingOut ? '正在退出…' : '退出登录'}</button></div><p className="muted">这是内部维护者工作区；页面分区不代表客户权限隔离。</p></section>
    <section className="setup-card"><h2>修改密码</h2><p className="field-help">保存成功后会撤销包括本页面在内的所有会话。</p>
      <form onSubmit={event => { event.preventDefault(); if (change.isPending) return; if (password !== confirmation) { setValidation('两次输入的新密码不一致。'); return; } setValidation(''); change.mutate(); }}>
        <fieldset className="form-fields" disabled={change.isPending || loggingOut}>
          <label>当前密码<input type="password" autoComplete="current-password" value={currentPassword} onChange={event => setCurrentPassword(event.target.value)} required minLength={12} maxLength={256} /></label>
          <label>新密码<input type="password" autoComplete="new-password" value={password} onChange={event => setPassword(event.target.value)} required minLength={12} maxLength={256} /><span className="field-help">12–256 个字符</span></label>
          <label>确认新密码<input type="password" autoComplete="new-password" value={confirmation} onChange={event => setConfirmation(event.target.value)} required minLength={12} maxLength={256} /></label>
        </fieldset>
        {(validation || change.error) && <p className="error" role="alert">{validation || errorText(change.error)}</p>}
        <button className="primary" disabled={change.isPending || loggingOut}>{change.isPending ? '正在修改…' : '修改密码并退出'}</button>
      </form>
    </section>
  </div>;
}
