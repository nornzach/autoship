import type { RepositoryProfile } from '../../../packages/contracts/src/profile.js';

function StringList({ title, values, onChange, max, help }: { title: string; values: string[]; onChange: (values: string[]) => void; max: number; help: string }) {
  return <div className="string-list"><h3>{title}</h3><p className="field-help">{help}</p>{values.map((value, index) => <div className="string-list-row" key={index}><input aria-label={`${title} ${index + 1}`} value={value} required maxLength={200} onChange={event => onChange(values.map((item, i) => i === index ? event.target.value : item))} /><button type="button" className="quiet" aria-label={`删除${title} ${index + 1}`} onClick={() => onChange(values.filter((_, i) => i !== index))}>移除</button></div>)}<button className="quiet" type="button" disabled={values.length >= max} onClick={() => onChange([...values, ''])}>添加{title}</button></div>;
}
export function profileProblem(profile: RepositoryProfile): string | null {
  if (profile.language === 'go') {
    if (!profile.sourcePolicy.module?.trim()) return '请确认 go.mod 中的模块名。';
    if (!profile.sourcePolicy.allowedImports?.length || profile.sourcePolicy.allowedImports.some(value => !value.trim())) return '请确认允许的 Go imports，至少保留 testing。';
    if (!profile.context.files.includes('go.mod')) return 'Go 上下文必须包含 go.mod。';
    if (!/^(\.|[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_.-]+)*)$/.test(profile.verification.acceptance.packageDir)) return '验收包目录填写相对路径（如 calc），根目录填写 .，不要包含 ./ 前缀。';
  }
  if (profile.ci && (!profile.ci.workflowPath.trim() || !profile.ci.jobs.length || profile.ci.jobs.some(job => !job.trim()))) return 'CI 需要 workflow 路径和至少一个必需 job 名称。';
  if (profile.integration.merge === 'auto' && !profile.ci) return '自动合并必须配置 CI。';
  return null;
}

export function ProfileFields({ profile, onChange }: { profile: RepositoryProfile; onChange: (profile: RepositoryProfile) => void }) {
  const go = profile.language === 'go';
  const packageDir = (value: string) => {
    const acceptance = profile.verification.acceptance;
    const filename = acceptance.mountPath.split('/').at(-1)!;
    onChange({ ...profile, verification: { ...profile.verification, acceptance: { ...acceptance, packageDir: value,
      mountPath: value === '.' ? filename : `${value}/${filename}`,
      argv: ['test', '-run', `^${acceptance.testPrefix}`, '-count=1', value === '.' ? '.' : `./${value}`],
    } } });
  };
  return <div className="profile-fields">
    <p className="notice neutral">{go ? '任务自动从仓库快照定位可修改的文件。测试、依赖清单、CI 和 Git 元数据仍受验证策略保护。' : '既有试点使用固定验证契约。'}</p>
    <div className="profile-identity"><strong>{profile.repository}</strong><span>{profile.baseBranch} · {profile.visibility === 'private' ? '私有' : '公开'} · {profile.language}</span></div>
    {go && <><div className="form-grid"><label>Go 模块名<input readOnly value={profile.sourcePolicy.module ?? ''} /></label><label>独立验收目录<input required maxLength={200} value={profile.verification.acceptance.packageDir} onChange={event => packageDir(event.target.value)} /><span className="field-help">独立 Go 验收测试的包目录。根目录为 .。</span></label></div>
      <StringList title="允许的 Go import" values={profile.sourcePolicy.allowedImports ?? []} onChange={allowedImports => onChange({ ...profile, sourcePolicy: { ...profile.sourcePolicy, allowedImports } })} max={80} help="按完整 import 路径填写。禁止 C、unsafe、os/exec、syscall、plugin 及其子包；不会自动安装依赖。" /></>}
    <section className="profile-ci"><h3>CI 与自动合并</h3><label className="checkbox-label"><input type="checkbox" checked={!!profile.ci} onChange={event => onChange({ ...profile, ci: event.target.checked ? { workflowPath: '', jobs: [''] } : null, integration: { ...profile.integration, merge: 'disabled' } })} />配置必需的 GitHub Actions CI</label>
      {profile.ci && <><label>Workflow 路径<input required maxLength={200} placeholder=".github/workflows/ci.yml" value={profile.ci.workflowPath} onChange={event => onChange({ ...profile, ci: { ...profile.ci!, workflowPath: event.target.value } })} /></label><StringList title="必需 CI job" values={profile.ci.jobs} onChange={jobs => onChange({ ...profile, ci: { ...profile.ci!, jobs } })} max={10} help="填写 GitHub Checks 显示的准确 job 名称；仅接受对应 PR 精确 head 的检查。" /></>}
      <label className="checkbox-label"><input type="checkbox" disabled={!profile.ci} checked={profile.integration.merge === 'auto'} onChange={event => onChange({ ...profile, integration: { ...profile.integration, merge: event.target.checked ? 'auto' : 'disabled' } })} />CI 与全部门控通过后自动合并（{profile.integration.method}）</label>
      <p className="field-help">{!profile.ci ? '不配置 CI 仍可提交通过独立验证的 PR，但不会自动合并。' : '配置必须匹配仓库已有 CI，本页面不会修改 workflow、分支保护或发布规则。'} 合并不等于发布版本。</p>
      <label className="checkbox-label"><input type="checkbox" checked={profile.notify.issueComment} onChange={event => onChange({ ...profile, notify: { ...profile.notify, issueComment: event.target.checked } })} />向关联的 GitHub issue 发布受控交付回执</label>
      <label className="checkbox-label"><input type="checkbox" checked={profile.notify.pullRequestReview === true} onChange={event => onChange({ ...profile, notify: { ...profile.notify, pullRequestReview: event.target.checked } })} />将自动审查结果作为 GitHub COMMENT review 发布</label>
      <p className="field-help">会把模型摘要和发现发布到 PR 时间线（公开仓库对所有人可见）。只提交普通 COMMENT，不批准、请求修改或合并 PR。未知写入结果只对账，不重复创建。</p>
    </section>
    <details className="profile-boundaries"><summary>查看固定执行与验证边界</summary><dl className="setup-facts"><div><dt>验证镜像</dt><dd><code>{profile.verification.image || '未配置'}</code></dd></div><div><dt>回归检查</dt><dd>{profile.verification.regression.map(check => `${check.name}: ${check.argv.join(' ')}`).join('；')}</dd></div><div><dt>验收路径</dt><dd><code>{profile.verification.acceptance.mountPath}</code></dd></div><div><dt>上下文上限</dt><dd>{profile.context.maxBytes.toLocaleString()} bytes</dd></div><div><dt>单个编辑文件上限</dt><dd>{profile.scope.maxFileBytes.toLocaleString()} bytes</dd></div><div><dt>快照范围</dt><dd>{profile.snapshot.include.join(', ')}；排除 {profile.snapshot.exclude.join(', ')}</dd></div></dl></details>
  </div>;
}
