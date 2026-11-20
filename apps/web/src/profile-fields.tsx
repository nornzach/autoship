import type { RepositoryProfile } from '../../../packages/contracts/src/profile.js';

function StringList({ title, values, onChange, max, help }: { title: string; values: string[]; onChange: (values: string[]) => void; max: number; help: string }) {
  return <div className="string-list"><h3>{title}</h3><p className="field-help">{help}</p>{values.map((value, index) => <div className="string-list-row" key={index}><input aria-label={`${title} ${index + 1}`} value={value} required maxLength={200} onChange={event => onChange(values.map((item, i) => i === index ? event.target.value : item))} /><button type="button" className="quiet" aria-label={`删除${title} ${index + 1}`} onClick={() => onChange(values.filter((_, i) => i !== index))}>移除</button></div>)}<button className="quiet" type="button" disabled={values.length >= max} onClick={() => onChange([...values, ''])}>添加{title}</button></div>;
}
function goAcceptance(acceptance: RepositoryProfile['verification']['acceptance'], kind: 'go-test' | 'browser', packageDir = acceptance.packageDir): RepositoryProfile['verification']['acceptance'] {
  const { server, ...contract } = acceptance;
  const filename = kind === 'browser' ? 'zz_autoship_acceptance.browser.json' : 'zz_autoship_acceptance_test.go';
  return { ...contract, kind, packageDir,
    mountPath: packageDir === '.' ? filename : `${packageDir}/${filename}`,
    argv: kind === 'browser' ? ['browser'] : ['test', '-run', `^${acceptance.testPrefix}`, '-count=1', packageDir === '.' ? '.' : `./${packageDir}`],
    ...(kind === 'browser' ? { server: server ?? { packageDir: '.', args: [], port: 8080 } } : {}),
  };
}

export function profileProblem(profile: RepositoryProfile): string | null {
  if (!/^sha256:[a-f0-9]{64}$/.test(profile.verification.image)) return '验证镜像需 sha256: + 64 位小写十六进制，且与全局一致';
  if (profile.language === 'go') {
    const acceptance = profile.verification.acceptance;
    if (!profile.sourcePolicy.module?.trim()) return '缺少 go.mod 模块名';
    if (!profile.sourcePolicy.allowedImports?.length || profile.sourcePolicy.allowedImports.some(value => !value.trim())) return '允许 imports 至少含 testing';
    if (!profile.context.files.includes('go.mod')) return '上下文需包含 go.mod';
    if (!/^(\.|[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_.-]+)*)$/.test(acceptance.packageDir) || acceptance.packageDir.includes('..') || acceptance.packageDir.length > 200) return '验收目录需相对路径（根目录填 .），不含 ./ 或上级目录';
    if (acceptance.kind !== 'go-test' && acceptance.kind !== 'browser') return '验收方式需 Go 测试或 Chromium';
    if (!/^[A-Za-z][A-Za-z0-9_]{0,60}$/.test(acceptance.testPrefix)) return '测试前缀需字母开头，仅字母/数字/下划线，≤ 61 字符';
    const expected = goAcceptance(acceptance, acceptance.kind);
    if (acceptance.mountPath.length > 200) return '验收路径 ≤ 200 字符';
    if (JSON.stringify(acceptance.argv) !== JSON.stringify(expected.argv)) return '验收参数与所选方式不一致';
    if (acceptance.kind === 'browser') {
      if (acceptance.mountPath !== expected.mountPath) return '浏览器验收路径需为验收目录下 zz_autoship_acceptance.browser.json';
      const server = acceptance.server;
      if (!server) return '浏览器验收需配置应用目录、端口与参数';
      if (!/^(\.|[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)$/.test(server.packageDir)) return '应用目录需 . 或相对 Go 目录（如 cmd/server）';
      if (!Number.isInteger(server.port) || server.port < 1024 || server.port > 65535) return '端口需 1024–65535，且与应用监听一致';
      if (server.args.length > 12 || server.args.some(arg => !arg.length || arg.length > 200 || /[\0\r\n]/.test(arg))) return '参数 ≤ 12 项，每项 1–200 字符，不含换行或空字符';
    } else if (acceptance.server) return 'Go 测试模式不能保留浏览器应用配置';
  }
  if (profile.ci && (!profile.ci.workflowPath.trim() || !profile.ci.jobs.length || profile.ci.jobs.some(job => !job.trim()))) return 'CI 需 workflow 路径与至少一个 job';
  if (profile.integration.merge === 'auto' && !profile.ci) return '自动合并需配置 CI';
  return null;
}

export function ProfileFields({ profile, onChange }: { profile: RepositoryProfile; onChange: (profile: RepositoryProfile) => void }) {
  const go = profile.language === 'go';
  const acceptance = profile.verification.acceptance;
  const browser = acceptance.kind === 'browser';
  const server = acceptance.server ?? { packageDir: '.', args: [], port: 8080 };
  const packageDir = (value: string) => {
    onChange({ ...profile, verification: { ...profile.verification, acceptance: goAcceptance(acceptance, browser ? 'browser' : 'go-test', value) } });
  };
  const acceptanceKind = (kind: 'go-test' | 'browser') => {
    onChange({ ...profile, verification: { ...profile.verification,
      ...(kind === 'browser' ? { memory: '2g', pids: 256, tmpfsExec: true } : {}),
      acceptance: goAcceptance(acceptance, kind),
    } });
  };
  const browserServer = (change: Partial<NonNullable<typeof acceptance.server>>) => {
    onChange({ ...profile, verification: { ...profile.verification, acceptance: { ...acceptance, server: { ...server, ...change } } } });
  };
  return <div className="profile-fields">
    <p className="notice neutral">{go ? '全仓固定提交读取，不裁剪文件 · 摘要预算仅影响单次阅读' : '试点固定验证契约'}</p>
    <div className="profile-identity"><strong>{profile.repository}</strong><span>{profile.baseBranch} · {profile.visibility === 'private' ? '私有' : '公开'} · {profile.language}</span></div>
    <div className="form-grid"><label>验证镜像摘要<input required maxLength={71} pattern="sha256:[a-f0-9]{64}" placeholder="sha256:…" value={profile.verification.image} onChange={event => onChange({ ...profile, verification: { ...profile.verification, image: event.target.value } })} /><span className="field-help">需与全局验证镜像一致 · 换镜像需重过基线探针</span></label></div>
    {go && <><div className="form-grid"><label>Go 模块名<input readOnly value={profile.sourcePolicy.module ?? ''} /></label><label>Go 验收方式<select value={acceptance.kind} onChange={event => acceptanceKind(event.target.value === 'browser' ? 'browser' : 'go-test')}><option value="go-test">Go 测试</option><option value="browser">Chromium 浏览器</option></select></label><label>独立验收目录<input required maxLength={200} value={acceptance.packageDir} onChange={event => packageDir(event.target.value)} /><span className="field-help">{browser ? '浏览器验收 JSON 目录' : 'Go 验收包目录'} · 根目录填 . · 变更需重过基线探针</span></label></div>
      {browser && <><p className="notice neutral">隔离环境运行真实 Chromium，Go 回归仍执行 · 默认 2g / 256 PID / 可执行 tmpfs · 保存后需重过基线探针</p>
        <div className="form-grid"><label>浏览器应用目录<input required maxLength={200} value={server.packageDir} onChange={event => browserServer({ packageDir: event.target.value })} /><span className="field-help">Go 应用包目录（. 或 cmd/server），非 shell 命令</span></label><label>浏览器应用端口<input type="number" required min={1024} max={65535} step={1} value={server.port || ''} onChange={event => browserServer({ port: Number(event.target.value) })} /><span className="field-help">与应用监听端口一致 · 1024–65535 · 变更需重过探针</span></label></div>
        <StringList title="浏览器应用参数" values={server.args} onChange={args => browserServer({ args })} max={12} help="每项原样作为一个 argv 参数，≤ 12 项、每项 1–200 字符 · 不拆分空格、不执行 shell" />
      </>}
      <StringList title="允许的 Go import" values={profile.sourcePolicy.allowedImports ?? []} onChange={allowedImports => onChange({ ...profile, sourcePolicy: { ...profile.sourcePolicy, allowedImports } })} max={80} help="完整 import 路径 · 禁止 C/unsafe/os/exec/syscall/plugin · 不自动装依赖" /></>}
    <section className="profile-ci"><h3>CI 与自动合并</h3><label className="checkbox-label"><input type="checkbox" checked={!!profile.ci} onChange={event => onChange({ ...profile, ci: event.target.checked ? { workflowPath: '', jobs: [''] } : null, integration: { ...profile.integration, merge: 'disabled' } })} />配置必需的 GitHub Actions CI</label>
      {profile.ci && <><label>Workflow 路径<input required maxLength={200} placeholder=".github/workflows/ci.yml" value={profile.ci.workflowPath} onChange={event => onChange({ ...profile, ci: { ...profile.ci!, workflowPath: event.target.value } })} /></label><StringList title="必需 CI job" values={profile.ci.jobs} onChange={jobs => onChange({ ...profile, ci: { ...profile.ci!, jobs } })} max={10} help="GitHub Checks 的准确 job 名 · 仅匹配 PR 精确 head" /></>}
      <label className="checkbox-label"><input type="checkbox" disabled={!profile.ci} checked={profile.integration.merge === 'auto'} onChange={event => onChange({ ...profile, integration: { ...profile.integration, merge: event.target.checked ? 'auto' : 'disabled' } })} />CI 与全部门控通过后自动合并（{profile.integration.method}）</label>
      <p className="field-help">{!profile.ci ? '无 CI 可提 PR，但不自动合并' : '需匹配仓库已有 CI · 不修改 workflow 与分支保护'} · 合并不等于发布</p>
      <label className="checkbox-label"><input type="checkbox" checked={profile.notify.issueComment} onChange={event => onChange({ ...profile, notify: { ...profile.notify, issueComment: event.target.checked } })} />向关联的 GitHub issue 发布受控交付回执</label>
      <label className="checkbox-label"><input type="checkbox" checked={profile.notify.pullRequestReview === true} onChange={event => onChange({ ...profile, notify: { ...profile.notify, pullRequestReview: event.target.checked } })} />将自动审查结果作为 GitHub COMMENT review 发布</label>
      <p className="field-help">摘要与发现公开可见 · 仅 COMMENT，不批准或合并 · 未知只对账</p>
    </section>
    <details className="profile-boundaries"><summary>执行与验证边界</summary><dl className="setup-facts"><div><dt>验证镜像</dt><dd><code>{profile.verification.image || '未配置'}</code></dd></div><div><dt>回归检查</dt><dd>{profile.verification.regression.map(check => `${check.name}: ${check.argv.join(' ')}`).join('；')}</dd></div><div><dt>验收路径</dt><dd><code>{profile.verification.acceptance.mountPath}</code></dd></div><div><dt>单次模型摘要预算</dt><dd>{profile.context.maxBytes.toLocaleString()} bytes · 不裁剪工作区</dd></div><div><dt>源码工作区</dt><dd>{go ? '全仓 · 无文件筛选' : '既有试点契约'}</dd></div></dl></details>
  </div>;
}
