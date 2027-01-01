/*
 * Browser half of dsh-sol-pi.
 *
 * Registers the bundle overview page (`plugins.bundle.config`, key `dsh-sol-pi`)
 * and one live settings page per mechanism row (`plugins.row.config`, key
 * `dsh-sol-pi#<rowId>`). Row activation itself stays on the native plugin
 * manager row switches (`disabled` in the profile cordis.patch.yml); these
 * pages only read and mutate the volatile settings through ConfigForms /
 * ConfigPageForm so changes persist to the profile patch.
 */
window.__ModuleLoader__.load({
  id: 'dsh-sol-pi',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useCallback } = React;

    const NS = 'solPi';
    const BUNDLE = 'dsh-sol-pi';

    const CSS = `
.solpi-page{display:flex;flex-direction:column;gap:14px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary)}
.solpi-header{display:flex;flex-direction:column;gap:6px}
.solpi-title{margin:0;font-size:15px;font-weight:600;line-height:22px}
.solpi-intro,.solpi-note{margin:0;color:var(--dsw-alias-label-secondary)}
.solpi-note{font-size:12px;color:var(--dsw-alias-label-tertiary)}
.solpi-list{display:flex;flex-direction:column;gap:12px}
.solpi-card{border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg);padding:14px;display:flex;flex-direction:column;gap:10px;background:var(--dsw-alias-bg-base)}
.solpi-cardHead{display:flex;align-items:flex-start;gap:10px;justify-content:space-between}
.solpi-cardTitleRow{display:flex;flex-direction:column;gap:2px;min-width:0}
.solpi-cardTitle{margin:0;font-size:13px;font-weight:600;line-height:20px}
.solpi-cardDesc{margin:0;color:var(--dsw-alias-label-secondary)}
.solpi-id{font-family:var(--ds-font-family-code);font-size:11px;color:var(--dsw-alias-label-tertiary)}
.solpi-chip{flex:none;border-radius:999px;padding:1px 8px;font-size:11px;line-height:18px;border:.5px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary)}
.solpi-chip[data-state="ready"]{color:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary)}
.solpi-chip[data-state="unavailable"]{color:var(--dsw-alias-label-tertiary)}
.solpi-notice{margin:0;padding:10px 12px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-skeleton);color:var(--dsw-alias-label-secondary)}
.solpi-fields{display:flex;flex-direction:column;gap:10px}
.solpi-field{display:flex;flex-direction:column;gap:4px}
.solpi-fieldHead{display:flex;align-items:center;gap:8px;justify-content:space-between}
.solpi-label{font-weight:500;color:var(--dsw-alias-label-primary)}
.solpi-check{display:flex;align-items:flex-start;gap:8px}
.solpi-check input{margin-top:3px;accent-color:var(--dsw-alias-state-business-primary)}
.solpi-input{border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-base);min-height:32px;color:var(--dsw-alias-label-primary);font:inherit;padding:0 8px}
.solpi-input:disabled{opacity:.5;cursor:default}
.solpi-input[aria-invalid="true"]{border-color:var(--dsw-alias-state-error-primary)}
.solpi-hint{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.solpi-error{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}
.solpi-badge{font-size:11px;line-height:16px;border-radius:999px;padding:0 6px;background:var(--dsw-alias-bg-skeleton);color:var(--dsw-alias-label-secondary)}
.solpi-reset{border:0;background:transparent;color:var(--dsw-alias-link);font:inherit;font-size:12px;cursor:pointer;padding:0}
.solpi-reset:disabled{opacity:.5;cursor:default}
.solpi-footer{display:flex;align-items:center;gap:8px;justify-content:flex-end;flex-wrap:wrap}
.solpi-status{margin-right:auto;font-size:12px;color:var(--dsw-alias-label-secondary)}
.solpi-status[data-kind="error"]{color:var(--dsw-alias-state-error-primary)}
.solpi-btn{border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;min-height:28px;padding:0 10px;cursor:pointer}
.solpi-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.solpi-btn:disabled{opacity:.5;cursor:default}
.solpi-btnPrimary{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}
`;

    const ROW_DEFS = [
      {
        id: 'sol-pi-action-fusion',
        key: 'actionFusion',
        hook: 'useActionFusion',
        title: 'row.actionFusion.title',
        desc: 'row.actionFusion.desc',
        fields: [
          {
            name: 'thenRunDefaultTimeoutSeconds',
            kind: 'number',
            default: 0,
            min: 0,
            max: 3600,
            step: 1,
            label: 'field.thenRunTimeout.label',
            hint: 'field.thenRunTimeout.hint',
          },
        ],
      },
      {
        id: 'sol-pi-observation-pack',
        key: 'observationPack',
        hook: 'useObservationPack',
        title: 'row.observationPack.title',
        desc: 'row.observationPack.desc',
        fields: [
          {
            name: 'thresholdBytes',
            kind: 'number',
            default: 10240,
            min: 1,
            max: 100000000,
            step: 1,
            label: 'field.thresholdBytes.label',
            hint: 'field.thresholdBytes.hint',
          },
          {
            name: 'fullSends',
            kind: 'number',
            default: 2,
            min: 1,
            max: 1000,
            step: 1,
            label: 'field.fullSends.label',
            hint: 'field.fullSends.hint',
          },
        ],
      },
      {
        id: 'sol-pi-evidence-preserving-reducer',
        key: 'evidencePreservingReducer',
        hook: 'useEvidencePreservingReducer',
        title: 'row.reducer.title',
        desc: 'row.reducer.desc',
        fields: [
          {
            name: 'reducerProvider',
            kind: 'string',
            default: 'openai-codex',
            required: true,
            max: 256,
            label: 'field.reducerProvider.label',
            hint: 'field.reducerProvider.hint',
          },
          {
            name: 'reducerModel',
            kind: 'string',
            default: 'gpt-5.6-luna',
            required: true,
            max: 256,
            label: 'field.reducerModel.label',
            hint: 'field.reducerModel.hint',
          },
          {
            name: 'minBytes',
            kind: 'number',
            default: 4096,
            min: 1,
            max: 100000000,
            step: 1,
            label: 'field.minBytes.label',
            hint: 'field.minBytes.hint',
          },
          {
            name: 'timeoutMs',
            kind: 'number',
            default: 90000,
            min: 1,
            max: 3600000,
            step: 1,
            label: 'field.timeoutMs.label',
            hint: 'field.timeoutMs.hint',
          },
        ],
      },
      {
        id: 'sol-pi-online-context-compact',
        key: 'onlineContextCompact',
        hook: 'useOnlineContextCompact',
        title: 'row.occ.title',
        desc: 'row.occ.desc',
        fields: [
          {
            name: 'cacheWriteReadRatio',
            kind: 'number',
            default: 12.5,
            min: 0,
            max: 1000,
            step: 0.1,
            label: 'field.cacheWriteReadRatio.label',
            hint: 'field.cacheWriteReadRatio.hint',
          },
          {
            name: 'keepRecentTokens',
            kind: 'number',
            default: 20000,
            min: 1,
            max: 100000000,
            step: 1,
            label: 'field.keepRecentTokens.label',
            hint: 'field.keepRecentTokens.hint',
          },
        ],
      },
      {
        id: 'sol-pi-v2-handoff',
        key: 'v2Handoff',
        hook: 'useV2Handoff',
        title: 'row.v2Handoff.title',
        desc: 'row.v2Handoff.desc',
        fields: [
          {
            name: 'handoffModel',
            kind: 'string',
            default: '',
            max: 256,
            label: 'field.handoffModel.label',
            hint: 'field.handoffModel.hint',
          },
          {
            name: 'judgeModel',
            kind: 'string',
            default: '',
            max: 256,
            label: 'field.judgeModel.label',
            hint: 'field.judgeModel.hint',
          },
          {
            name: 'summaryModel',
            kind: 'string',
            default: '',
            max: 256,
            label: 'field.summaryModel.label',
            hint: 'field.summaryModel.hint',
          },
          {
            name: 'pricedCompaction',
            kind: 'boolean',
            default: false,
            label: 'field.pricedCompaction.label',
            hint: 'field.pricedCompaction.hint',
          },
        ],
      },
      {
        id: 'sol-pi-v2-bash-yield',
        key: 'v2BashYield',
        hook: 'useV2BashYield',
        title: 'row.v2BashYield.title',
        desc: 'row.v2BashYield.desc',
        fields: [
          {
            name: 'yieldMs',
            kind: 'number',
            default: 0,
            min: 0,
            max: 3600000,
            step: 1,
            label: 'field.yieldMs.label',
            hint: 'field.yieldMs.hint',
          },
          {
            name: 'gpu',
            kind: 'boolean',
            default: false,
            label: 'field.gpu.label',
            hint: 'field.gpu.hint',
          },
          {
            name: 'maxJobs',
            kind: 'number',
            default: 64,
            min: 1,
            max: 1000,
            step: 1,
            label: 'field.maxJobs.label',
            hint: 'field.maxJobs.hint',
          },
        ],
      },
    ];

    const en = {
      'bundle.title': 'SoL-Pi mechanisms',
      'bundle.intro': 'Overview of the six SoL-Pi efficiency mechanisms and their live settings.',
      'bundle.rowsNote': 'Use the native switches on this page to turn a row on or off. Disabled rows do not run; enable a row to edit its live settings. Saved settings persist in the profile cordis.patch.yml.',
      'row.pageNote': 'Activation is controlled by the row switch on the bundle page. Changes here persist to the profile cordis.patch.yml and apply without a restart.',
      'status.loading': 'Checking…',
      'status.ready': 'Enabled',
      'status.unavailable': 'Disabled / inactive',
      'notice.loading': 'Loading live settings…',
      'notice.unavailable': 'This row is disabled or not active. Turn on its switch on the bundle page to edit live settings.',
      'notice.readOnly': 'Settings are read-only in this profile.',
      'saved': 'Saved',
      'unsaved': 'Unsaved changes',
      'save': 'Save',
      'saving': 'Saving…',
      'discard': 'Discard',
      'reset': 'Reset',
      'overridden': 'Overridden',
      'saveFailed': 'Save failed: the Host rejected or could not store these values.',
      'saveError': 'Save failed: {message}',
      'error.number': 'Enter a finite number.',
      'error.min': 'Must be at least {min}.',
      'error.max': 'Must be at most {max}.',
      'error.step': 'Must be a multiple of {step}.',
      'error.required': 'A non-empty value is required.',
      'error.length': 'Must be at most {max} characters.',
      'row.actionFusion.title': 'Action Fusion',
      'row.actionFusion.desc': 'Adds an optional then_run command to edit/write so a follow-up check runs after the mutation succeeds.',
      'row.observationPack.title': 'Observation Pack',
      'row.observationPack.desc': 'Archives large pure-text tool results and replaces them with recallable observation handles after their full sends.',
      'row.reducer.title': 'Evidence-Preserving Reducer',
      'row.reducer.desc': 'Reduces long diagnostic logs to compact receipts only when every quote validates against the archive.',
      'row.occ.title': 'Online Context Compact',
      'row.occ.desc': 'Requests compaction at completed plan boundaries when the cache/window economics justify it.',
      'row.v2Handoff.title': 'SoL-Pi v2 Hand-off',
      'row.v2Handoff.desc': 'Judge-driven strong-to-cheap model hand-off with hand-back notes, measured-work review, and optional priced compaction (off by default).',
      'row.v2BashYield.title': 'SoL-Pi v2 Bash Yield',
      'row.v2BashYield.desc': 'Turns long foreground bash commands into background jobs and delivers completion notices on later tool results.',
      'field.thenRunTimeout.label': 'Default then_run timeout (seconds)',
      'field.thenRunTimeout.hint': 'Used when then_run omits its own timeout. 0 leaves no default timeout.',
      'field.thresholdBytes.label': 'Archive threshold (bytes)',
      'field.thresholdBytes.hint': 'Pure-text tool results at least this large are archived and replaced with a handle.',
      'field.fullSends.label': 'Full sends before replacement',
      'field.fullSends.hint': 'How many provider requests still receive the original tool result before the placeholder is shown.',
      'field.reducerProvider.label': 'Reducer provider',
      'field.reducerProvider.hint': 'Provider id used for the auxiliary reducer model call.',
      'field.reducerModel.label': 'Reducer model',
      'field.reducerModel.hint': 'Model id used for the auxiliary reducer model call.',
      'field.minBytes.label': 'Minimum bytes',
      'field.minBytes.hint': 'Diagnostic results smaller than this are never sent to the reducer.',
      'field.timeoutMs.label': 'Reducer timeout (ms)',
      'field.timeoutMs.hint': 'Maximum duration of one reducer model call before it fails open.',
      'field.cacheWriteReadRatio.label': 'Cache write/read ratio',
      'field.cacheWriteReadRatio.hint': 'Cost ratio used when pricing compaction decisions.',
      'field.keepRecentTokens.label': 'Keep recent tokens',
      'field.keepRecentTokens.hint': 'Estimated recent tokens kept outside the superseded archive range.',
      'field.handoffModel.label': 'Hand-off model',
      'field.handoffModel.hint': 'Optional provider/model-id override for the cheap hand-off model; empty uses environment or measured pairs.',
      'field.judgeModel.label': 'Judge model',
      'field.judgeModel.hint': 'Optional provider/model-id override for the judge model; empty uses environment or the cheapest available model.',
      'field.summaryModel.label': 'Summary model',
      'field.summaryModel.hint': 'Optional provider/model-id override for the compaction summary model (hand-back notes use the cheap model); empty uses environment or the cheapest available model.',
      'field.pricedCompaction.label': 'Experimental priced compaction',
      'field.pricedCompaction.hint': 'Enable plugin-owned priced cuts on non-OpenAI APIs. Off by default because the compaction commit is non-atomic.',
      'field.yieldMs.label': 'Foreground wait override (ms)',
      'field.yieldMs.hint': '0 uses the model default (Claude 2m, Claude with GPU 10m, other models 5m).',
      'field.gpu.label': 'GPU Claude wait',
      'field.gpu.hint': 'Use the 10-minute Claude foreground wait instead of 2 minutes.',
      'field.maxJobs.label': 'Max active background jobs',
      'field.maxJobs.hint': 'Maximum simultaneously active background bash jobs before waiting for the command.',
    };

    const zh = {
      'bundle.title': 'SoL-Pi 效率机制',
      'bundle.intro': '六个 SoL-Pi 效率机制概览及其可实时调整的设置。',
      'bundle.rowsNote': '使用本页的原生开关启用或停用行。停用的行不会运行；启用后即可编辑其实时设置。保存的设置会持久化到 profile 的 cordis.patch.yml。',
      'row.pageNote': '启用状态由包页面上的行开关控制。此处的更改会持久化到 profile 的 cordis.patch.yml，无需重启即可生效。',
      'status.loading': '检查中…',
      'status.ready': '已启用',
      'status.unavailable': '已停用 / 未激活',
      'notice.loading': '正在加载实时设置…',
      'notice.unavailable': '此行已停用或未激活。请在包页面打开其开关后再编辑实时设置。',
      'notice.readOnly': '当前 profile 中的设置为只读。',
      'saved': '已保存',
      'unsaved': '有未保存的更改',
      'save': '保存',
      'saving': '保存中…',
      'discard': '放弃',
      'reset': '重置',
      'overridden': '已覆盖',
      'saveFailed': '保存失败：Host 拒绝了这些值或无法写入。',
      'saveError': '保存失败：{message}',
      'error.number': '请输入有限数字。',
      'error.min': '不能小于 {min}。',
      'error.max': '不能大于 {max}。',
      'error.step': '必须是 {step} 的倍数。',
      'error.required': '必须填写非空值。',
      'error.length': '长度不能超过 {max} 个字符。',
      'row.actionFusion.title': '动作融合',
      'row.actionFusion.desc': '为 edit/write 增加可选的 then_run 命令，在写入成功后执行后续检查。',
      'row.observationPack.title': '观察包',
      'row.observationPack.desc': '归档大型纯文本工具结果，并在完整发送后替换为可召回的观察句柄。',
      'row.reducer.title': '证据保留压缩器',
      'row.reducer.desc': '仅当每条引用都与归档匹配时，才将长诊断日志压缩为保留证据的回执。',
      'row.occ.title': '在线上下文压缩',
      'row.occ.desc': '在完成的计划边界处，按缓存与窗口经济性判断请求压缩。',
      'row.v2Handoff.title': 'SoL-Pi v2 模型交接',
      'row.v2Handoff.desc': '由裁判驱动的强模型到廉价模型交接，包含回交笔记、实测工作复核与可选计价压缩（默认关闭）。',
      'row.v2BashYield.title': 'SoL-Pi v2 Bash 让出',
      'row.v2BashYield.desc': '将长时间运行的前台 bash 命令转为后台作业，并在后续工具结果中投递完成通知。',
      'field.thenRunTimeout.label': 'then_run 默认超时（秒）',
      'field.thenRunTimeout.hint': '当 then_run 未提供自身超时时使用。0 表示不设默认超时。',
      'field.thresholdBytes.label': '归档阈值（字节）',
      'field.thresholdBytes.hint': '达到该大小的纯文本工具结果会被归档并替换为句柄。',
      'field.fullSends.label': '替换前完整发送次数',
      'field.fullSends.hint': '在显示占位符之前，有多少次 provider 请求仍收到原始工具结果。',
      'field.reducerProvider.label': '压缩器 Provider',
      'field.reducerProvider.hint': '辅助压缩模型调用使用的 Provider id。',
      'field.reducerModel.label': '压缩器模型',
      'field.reducerModel.hint': '辅助压缩模型调用使用的模型 id。',
      'field.minBytes.label': '最小字节数',
      'field.minBytes.hint': '小于该值的诊断结果不会发送给压缩模型。',
      'field.timeoutMs.label': '压缩器超时（毫秒）',
      'field.timeoutMs.hint': '单次压缩模型调用的最长时间，超时后失败开放。',
      'field.cacheWriteReadRatio.label': '缓存写读比',
      'field.cacheWriteReadRatio.hint': '计算压缩决策时使用的成本比例。',
      'field.keepRecentTokens.label': '保留最近 token 数',
      'field.keepRecentTokens.hint': '被替换归档范围之外保留的估计最近 token 数。',
      'field.handoffModel.label': '交接模型',
      'field.handoffModel.hint': '可选的 provider/model-id 覆盖廉价交接模型；留空则使用环境变量或实测配对。',
      'field.judgeModel.label': '裁判模型',
      'field.judgeModel.hint': '可选的 provider/model-id 覆盖裁判模型；留空则使用环境变量或最便宜的可用模型。',
      'field.summaryModel.label': '摘要模型',
      'field.summaryModel.hint': '可选的 provider/model-id 覆盖压缩摘要模型（回交笔记使用弱模型撰写）；留空则使用环境变量或最便宜的可用模型。',
      'field.pricedCompaction.label': '实验性计价压缩',
      'field.pricedCompaction.hint': '在非 OpenAI API 上启用插件自有计价压缩。因其提交过程非原子，默认关闭。',
      'field.yieldMs.label': '前台等待覆盖（毫秒）',
      'field.yieldMs.hint': '0 使用模型默认值（Claude 2 分钟，GPU Claude 10 分钟，其他模型 5 分钟）。',
      'field.gpu.label': 'GPU Claude 等待',
      'field.gpu.hint': '使用 10 分钟的 Claude 前台等待而不是 2 分钟。',
      'field.maxJobs.label': '最大活跃后台作业数',
      'field.maxJobs.hint': '在改为等待命令结果之前允许同时活跃的后台 bash 作业数。',
    };

    function fill(template, params) {
      return String(template).replace(/\{(\w+)\}/g, (match, name) =>
        params !== undefined && Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
      );
    }

    function translate(t, key, params) {
      const value = typeof t === 'function' ? t(key) : key;
      return params === undefined ? value : fill(value, params);
    }

    function formatValue(field, value) {
      if (field.kind === 'boolean') return Boolean(value ?? field.default);
      if (value === undefined || value === null) return String(field.default ?? '');
      return String(value);
    }

    function validateField(field, text, t) {
      const trimmed = String(text ?? '').trim();
      if (field.kind === 'number') {
        if (trimmed === '') return undefined;
        const value = Number(trimmed);
        if (!Number.isFinite(value)) return translate(t, 'error.number');
        if (field.min !== undefined && value < field.min) return translate(t, 'error.min', { min: field.min });
        if (field.max !== undefined && value > field.max) return translate(t, 'error.max', { max: field.max });
        if (field.step !== undefined && field.step > 0) {
          const ratio = value / field.step;
          if (Math.abs(ratio - Math.round(ratio)) > 1e-9) return translate(t, 'error.step', { step: field.step });
        }
        return undefined;
      }
      if (field.kind === 'string') {
        if (field.required && trimmed === '') return translate(t, 'error.required');
        if (field.max !== undefined && trimmed.length > field.max) return translate(t, 'error.length', { max: field.max });
      }
      return undefined;
    }

    function SettingsCard(props) {
      const { row, t, snapshot, mutate } = props;
      const [drafts, setDrafts] = useState({});
      const [errors, setErrors] = useState({});
      const [saving, setSaving] = useState(false);
      const [feedback, setFeedback] = useState(null);

      const status = snapshot && snapshot.status ? snapshot.status : 'unavailable';
      const effective = snapshot && snapshot.value && typeof snapshot.value === 'object' ? snapshot.value : {};
      const base = snapshot && snapshot.base && typeof snapshot.base === 'object' ? snapshot.base : {};
      const user = snapshot && snapshot.user && typeof snapshot.user === 'object' ? snapshot.user : {};
      const writable = snapshot ? snapshot.writable !== false : false;
      const revision = snapshot ? snapshot.revision : undefined;
      const disabled = !writable || saving || status !== 'ready' || typeof mutate !== 'function';
      const draftKeys = Object.keys(drafts);
      const dirty = draftKeys.length > 0;

      const editField = useCallback((field, patch) => {
        setDrafts((previous) => ({ ...previous, [field.name]: { ...(previous[field.name] || {}), ...patch } }));
        setErrors((previous) => {
          if (!Object.prototype.hasOwnProperty.call(previous, field.name)) return previous;
          const next = { ...previous };
          delete next[field.name];
          return next;
        });
        setFeedback(null);
      }, []);

      const resetField = useCallback((field) => {
        setDrafts((previous) => ({ ...previous, [field.name]: { clear: true } }));
        setErrors((previous) => {
          if (!Object.prototype.hasOwnProperty.call(previous, field.name)) return previous;
          const next = { ...previous };
          delete next[field.name];
          return next;
        });
        setFeedback(null);
      }, []);

      const discardDrafts = useCallback(() => {
        setDrafts({});
        setErrors({});
        setFeedback(null);
      }, []);

      const save = useCallback(async () => {
        if (disabled) return;
        const ops = [];
        const nextErrors = {};
        for (const field of row.fields) {
          const draft = drafts[field.name];
          if (draft === undefined) continue;
          const current = effective[field.name];
          if (draft.clear) {
            ops.push({ op: 'unset', path: [field.name] });
            continue;
          }
          if (field.kind === 'boolean') {
            const next = Boolean(draft.value);
            if (next !== Boolean(current ?? field.default)) ops.push({ op: 'set', path: [field.name], value: next });
            continue;
          }
          const text = String(draft.text ?? '');
          const problem = validateField(field, text, t);
          if (problem !== undefined) {
            nextErrors[field.name] = problem;
            continue;
          }
          const trimmed = text.trim();
          if (field.kind === 'number') {
            if (trimmed === '') {
              ops.push({ op: 'unset', path: [field.name] });
              continue;
            }
            const value = Number(trimmed);
            if (value !== current) ops.push({ op: 'set', path: [field.name], value });
          } else if (trimmed === '') {
            if (field.required) {
              nextErrors[field.name] = translate(t, 'error.required');
              continue;
            }
            if (current !== undefined && current !== '' && current !== field.default) {
              ops.push({ op: 'unset', path: [field.name] });
            }
          } else if (trimmed !== String(current ?? '')) {
            ops.push({ op: 'set', path: [field.name], value: trimmed });
          }
        }
        if (Object.keys(nextErrors).length > 0) {
          setErrors(nextErrors);
          setFeedback({ kind: 'error', text: translate(t, 'saveFailed') });
          return;
        }
        if (ops.length === 0) {
          setDrafts({});
          setErrors({});
          setFeedback({ kind: 'ok', text: translate(t, 'saved') });
          return;
        }
        setSaving(true);
        setFeedback(null);
        try {
          const accepted = await mutate(ops, revision);
          if (accepted) {
            setDrafts({});
            setErrors({});
            setFeedback({ kind: 'ok', text: translate(t, 'saved') });
          } else {
            setFeedback({ kind: 'error', text: translate(t, 'saveFailed') });
          }
        } catch (error) {
          const message = error && error.message ? error.message : String(error);
          setFeedback({ kind: 'error', text: translate(t, 'saveError', { message }) });
        } finally {
          setSaving(false);
        }
      }, [disabled, drafts, effective, mutate, revision, row.fields, t]);

      const statusLabel = status === 'ready'
        ? translate(t, 'status.ready')
        : status === 'loading'
          ? translate(t, 'status.loading')
          : translate(t, 'status.unavailable');

      const body = status === 'ready'
        ? h('div', { className: 'solpi-fields' }, row.fields.map((field) => {
          const draft = drafts[field.name];
          const overridden = Object.prototype.hasOwnProperty.call(user, field.name);
          const id = 'solpi-' + row.id + '-' + field.name;
          const error = errors[field.name];
          const label = translate(t, field.label);
          const hint = translate(t, field.hint);
          if (field.kind === 'boolean') {
            const checked = draft === undefined
              ? Boolean(effective[field.name] ?? field.default)
              : draft.clear
                ? Boolean(base[field.name] ?? field.default)
                : Boolean(draft.value);
            return h('div', { className: 'solpi-field', key: field.name },
              h('div', { className: 'solpi-check' },
                h('input', {
                  id,
                  type: 'checkbox',
                  checked,
                  disabled,
                  'aria-describedby': id + '-hint',
                  onChange: (event) => { editField(field, { value: event.target.checked, clear: false }); },
                }),
                h('div', { className: 'solpi-field', style: { gap: '2px' } },
                  h('div', { className: 'solpi-fieldHead', style: { justifyContent: 'flex-start' } },
                    h('label', { className: 'solpi-label', htmlFor: id }, label),
                    overridden ? h('span', { className: 'solpi-badge' }, translate(t, 'overridden')) : null,
                    overridden || draft !== undefined
                      ? h('button', { type: 'button', className: 'solpi-reset', disabled, onClick: () => { resetField(field); } }, translate(t, 'reset'))
                      : null,
                  ),
                  h('p', { className: 'solpi-hint', id: id + '-hint' }, hint),
                ),
              ),
              error ? h('p', { className: 'solpi-error', role: 'alert' }, error) : null,
            );
          }
          const value = draft === undefined
            ? formatValue(field, effective[field.name])
            : draft.clear
              ? formatValue(field, base[field.name] !== undefined ? base[field.name] : field.default)
              : String(draft.text ?? '');
          return h('div', { className: 'solpi-field', key: field.name },
            h('div', { className: 'solpi-fieldHead' },
              h('label', { className: 'solpi-label', htmlFor: id }, label),
              h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
                overridden ? h('span', { className: 'solpi-badge' }, translate(t, 'overridden')) : null,
                overridden || draft !== undefined
                  ? h('button', { type: 'button', className: 'solpi-reset', disabled, onClick: () => { resetField(field); } }, translate(t, 'reset'))
                  : null,
              ),
            ),
            h('input', {
              id,
              className: 'solpi-input',
              type: 'text',
              inputMode: field.kind === 'number' ? 'decimal' : undefined,
              value,
              disabled,
              'aria-invalid': error ? 'true' : undefined,
              'aria-describedby': id + (error ? '-error' : '-hint'),
              onChange: (event) => { editField(field, { text: event.target.value, clear: false }); },
            }),
            error
              ? h('p', { className: 'solpi-error', id: id + '-error', role: 'alert' }, error)
              : h('p', { className: 'solpi-hint', id: id + '-hint' }, hint),
          );
        }))
        : h('p', { className: 'solpi-notice', role: 'status' },
          status === 'loading' ? translate(t, 'notice.loading') : translate(t, 'notice.unavailable'));

      return h('section', { className: 'solpi-card', 'data-solpi-row': row.id },
        h('div', { className: 'solpi-cardHead' },
          h('div', { className: 'solpi-cardTitleRow' },
            h('h4', { className: 'solpi-cardTitle' }, translate(t, row.title)),
            h('p', { className: 'solpi-cardDesc' }, translate(t, row.desc)),
            h('span', { className: 'solpi-id' }, row.id),
          ),
          h('span', { className: 'solpi-chip', 'data-state': status }, statusLabel),
        ),
        status === 'ready' && !writable ? h('p', { className: 'solpi-notice', role: 'status' }, translate(t, 'notice.readOnly')) : null,
        body,
        status === 'ready'
          ? h('div', { className: 'solpi-footer' },
            h('span', { className: 'solpi-status', 'data-kind': feedback && feedback.kind === 'error' ? 'error' : undefined, role: 'status' },
              feedback ? feedback.text : dirty ? translate(t, 'unsaved') : '',
            ),
            dirty
              ? h('button', { type: 'button', className: 'solpi-btn', disabled: saving, onClick: discardDrafts }, translate(t, 'discard'))
              : null,
            h('button', { type: 'button', className: 'solpi-btn solpi-btnPrimary', disabled: disabled || !dirty, onClick: () => { void save(); } },
              saving ? translate(t, 'saving') : translate(t, 'save'),
            ),
          )
          : null,
      );
    }

    function RowConfigPageFor(row) {
      return function RowConfigPage(props) {
        const { t, view, form } = props;
        if (view === 'summary') return translate(t, row.desc);
        return h('div', { className: 'solpi-page' },
          h('p', { className: 'solpi-note' }, translate(t, 'row.pageNote')),
          h(SettingsCard, {
            row,
            t,
            snapshot: form ? form.state : undefined,
            mutate: form ? form.mutate : undefined,
          }),
        );
      };
    }

    function BundleConfigPage(props) {
      const { t } = props;
      const snapshots = {
        actionFusion: props.useActionFusion((value) => value),
        observationPack: props.useObservationPack((value) => value),
        evidencePreservingReducer: props.useEvidencePreservingReducer((value) => value),
        onlineContextCompact: props.useOnlineContextCompact((value) => value),
        v2Handoff: props.useV2Handoff((value) => value),
        v2BashYield: props.useV2BashYield((value) => value),
      };
      return h('div', { className: 'solpi-page' },
        h('header', { className: 'solpi-header' },
          h('h3', { className: 'solpi-title' }, translate(t, 'bundle.title')),
          h('p', { className: 'solpi-intro' }, translate(t, 'bundle.intro')),
          h('p', { className: 'solpi-note' }, translate(t, 'bundle.rowsNote')),
        ),
        h('div', { className: 'solpi-list' }, ROW_DEFS.map((row) =>
          h(SettingsCard, {
            key: row.id,
            row,
            t,
            snapshot: snapshots[row.key],
            mutate: (ops, revision) => props.mutate(row.key, ops, revision),
          }),
        )),
      );
    }

    const inject = ['slots', 'locale', 'configForms'];

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'sol-pi: labels');
      ctx.effect(() => {
        const style = document.createElement('style');
        style.setAttribute('data-dsh-sol-pi', '');
        style.textContent = CSS;
        document.head.append(style);
        return () => { style.remove(); };
      }, 'sol-pi: styles');

      const forms = {};
      for (const row of ROW_DEFS) forms[row.key] = ctx.configForms.get(row.id);

      ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: BUNDLE,
        locale: NS,
        inject: () => ({
          hooks: {
            actionFusion: forms.actionFusion,
            observationPack: forms.observationPack,
            evidencePreservingReducer: forms.evidencePreservingReducer,
            onlineContextCompact: forms.onlineContextCompact,
            v2Handoff: forms.v2Handoff,
            v2BashYield: forms.v2BashYield,
          },
          mutate: (key, ops, revision) => forms[key].mutate(ops, revision),
        }),
      }, BundleConfigPage));

      for (const row of ROW_DEFS) {
        const component = RowConfigPageFor(row);
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: BUNDLE + '#' + row.id,
          locale: NS,
          inject: () => ({ rowId: row.id }),
        }, component));
      }
    }

    return { name: 'sol-pi', inject, apply };
  },
});
