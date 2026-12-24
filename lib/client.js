// Ardhan's live sidebar tab (browser half). Hand-written for DSH's client module loader: React comes from the host,
// no build step. It polls the host's /api/ardhan.* routes and renders the pipeline, agents, files, checks and usage.
window.__ModuleLoader__.load({ id: 'agent-ardhan', factory: (require) => {
  var module = { exports: {} }
  var exports = module.exports
  const React = require('react')
  const h = React.createElement
  const { useEffect, useState, useRef, useMemo } = React

  const STAGES = [
    ['plan', 'Plan'], ['approve', 'Approve'], ['implement', 'Build'], ['checks', 'Checks'],
    ['review', 'Review'], ['repair', 'Repair'], ['ready', 'Ready'], ['ship', 'Ship'],
  ]
  const DONE_ORDER = { plan: 0, approve: 1, implement: 2, checks: 3, review: 4, repair: 5, ready: 6, ship: 7, done: 8 }
  const ID = 'agent-ardhan/live'
  const KIND = 'ardhan'

  const CSS = `
.ardhan{--a-bg:var(--color-bg-primary,#0f1115);--a-card:color-mix(in srgb,currentColor 5%,transparent);--a-line:color-mix(in srgb,currentColor 12%,transparent);--a-dim:color-mix(in srgb,currentColor 55%,transparent);--a-ok:#22c55e;--a-bad:#ef4444;--a-warn:#f59e0b;--a-run:#6366f1;--a-gpt:#10a37f;--a-claude:#d97757;
  height:100%;overflow:auto;padding:14px 14px 28px;font:13px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;box-sizing:border-box}
.ardhan *{box-sizing:border-box}
.ardhan h3{font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--a-dim);margin:18px 0 8px;font-weight:600}
.ardhan .hdr{display:flex;align-items:center;gap:10px}
.ardhan .logo{width:30px;height:30px;border-radius:9px;background:conic-gradient(from 210deg,#6366f1,#22d3ee,#a855f7,#6366f1);display:grid;place-items:center;color:#fff;font-weight:700;box-shadow:0 0 0 0 rgba(99,102,241,.5)}
.ardhan .logo.busy{animation:ardhan-pulse 1.8s ease-out infinite}
@keyframes ardhan-pulse{0%{box-shadow:0 0 0 0 rgba(99,102,241,.55)}100%{box-shadow:0 0 0 12px rgba(99,102,241,0)}}
.ardhan .title{font-weight:650;font-size:15px}.ardhan .sub{color:var(--a-dim);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.ardhan .hdr>div:nth-child(2){min-width:0;flex:1}
.ardhan .hdr{position:relative}
.ardhan .runbtn{margin-left:auto;display:flex;align-items:center;gap:6px;background:var(--a-card);border:1px solid var(--a-line);color:inherit;border-radius:8px;padding:4px 9px;font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}
.ardhan .runbtn:hover{border-color:color-mix(in srgb,var(--a-run) 55%,transparent)}
.ardhan .runmenu{position:absolute;right:0;top:38px;z-index:20;width:min(330px,100%);max-height:320px;overflow:auto;background:var(--color-bg-elevated,var(--color-bg-primary,#16181d));border:1px solid var(--a-line);border-radius:10px;box-shadow:0 12px 32px rgba(0,0,0,.35);padding:4px;animation:ardhan-in .15s ease-out}
.ardhan .runitem{display:flex;gap:9px;align-items:flex-start;width:100%;text-align:left;background:none;border:0;color:inherit;font:inherit;padding:7px 8px;border-radius:7px;cursor:pointer}
.ardhan .runitem:hover,.ardhan .runitem.on{background:color-mix(in srgb,var(--a-run) 14%,transparent)}
.ardhan .runitem .t{font-size:12.5px;line-height:1.3;overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.ardhan .runitem .m{font-size:11px;color:var(--a-dim);margin-top:2px}
.ardhan .sd{width:8px;height:8px;border-radius:50%;flex:none;margin-top:5px;background:var(--a-dim)}
.ardhan .sd.run{background:var(--a-run);box-shadow:0 0 0 3px color-mix(in srgb,var(--a-run) 25%,transparent)}
.ardhan .sd.ok{background:var(--a-ok)}.ardhan .sd.bad{background:var(--a-bad)}.ardhan .sd.wait{background:var(--a-warn)}
.ardhan .pills{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.ardhan .pill{font-size:11px;padding:2px 8px;border-radius:99px;border:1px solid var(--a-line);color:var(--a-dim)}
.ardhan .pill.on{color:inherit;border-color:color-mix(in srgb,var(--a-ok) 50%,transparent)}
.ardhan .pipe{display:flex;align-items:center;gap:0;margin:14px 0 4px;position:relative}
.ardhan .st{flex:1;display:flex;flex-direction:column;align-items:center;gap:5px;position:relative;z-index:1;min-width:0}
.ardhan .dot{width:22px;height:22px;border-radius:50%;border:2px solid var(--a-line);background:var(--a-bg);display:grid;place-items:center;font-size:11px;transition:all .45s cubic-bezier(.2,.8,.2,1)}
.ardhan .st.done .dot{background:var(--a-ok);border-color:var(--a-ok);color:#fff}
.ardhan .st.now .dot{border-color:var(--a-run);background:var(--a-run);color:#fff;transform:scale(1.18);box-shadow:0 0 0 6px color-mix(in srgb,var(--a-run) 22%,transparent)}
.ardhan .st.now .dot::after{content:'';position:absolute;width:22px;height:22px;border-radius:50%;border:2px solid var(--a-run);animation:ardhan-ring 1.6s ease-out infinite}
@keyframes ardhan-ring{0%{transform:scale(1);opacity:.9}100%{transform:scale(2.1);opacity:0}}
.ardhan .st.bad .dot{background:var(--a-bad);border-color:var(--a-bad);color:#fff}
.ardhan .st .lbl{font-size:10.5px;color:var(--a-dim);white-space:nowrap}
.ardhan .st.now .lbl{color:inherit;font-weight:600}
.ardhan .bar{position:absolute;left:4%;right:4%;top:10px;height:2px;background:var(--a-line);z-index:0;border-radius:2px;overflow:hidden}
.ardhan .bar i{display:block;height:100%;background:linear-gradient(90deg,var(--a-ok),var(--a-run));transition:width .7s cubic-bezier(.2,.8,.2,1)}
.ardhan .status{margin-top:10px;padding:10px 12px;border-radius:10px;background:var(--a-card);border:1px solid var(--a-line);display:flex;gap:10px;align-items:flex-start}
.ardhan .status.ready{border-color:color-mix(in srgb,var(--a-ok) 60%,transparent);background:color-mix(in srgb,var(--a-ok) 10%,transparent)}
.ardhan .status.blocked{border-color:color-mix(in srgb,var(--a-bad) 60%,transparent);background:color-mix(in srgb,var(--a-bad) 9%,transparent)}
.ardhan .agents{display:flex;flex-direction:column;gap:8px}
.ardhan .agent{border:1px solid var(--a-line);border-radius:10px;padding:9px 11px;background:var(--a-card);animation:ardhan-in .35s ease-out;position:relative;overflow:hidden}
.ardhan .agent.running::before{content:'';position:absolute;inset:0;background:linear-gradient(100deg,transparent 30%,color-mix(in srgb,var(--a-run) 14%,transparent) 50%,transparent 70%);background-size:220% 100%;animation:ardhan-shine 2.2s linear infinite;pointer-events:none}
@keyframes ardhan-shine{0%{background-position:120% 0}100%{background-position:-120% 0}}
@keyframes ardhan-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
.ardhan .arow{display:flex;align-items:center;gap:8px}
.ardhan .role{font-weight:600;text-transform:capitalize}
.ardhan .chip{font-size:11px;padding:1px 7px;border-radius:99px;border:1px solid var(--a-line);white-space:nowrap}
.ardhan .chip.claude{color:var(--a-claude);border-color:color-mix(in srgb,var(--a-claude) 45%,transparent)}
.ardhan .chip.eff{color:var(--a-dim);font-size:10.5px;padding:1px 6px}
.ardhan .chip.eff.high,.ardhan .chip.eff.xhigh,.ardhan .chip.eff.max{color:inherit;border-color:color-mix(in srgb,var(--a-run) 50%,transparent)}
.ardhan .chip.codex{color:var(--a-gpt);border-color:color-mix(in srgb,var(--a-gpt) 45%,transparent)}
.ardhan .astat{margin-left:auto;font-size:11px;color:var(--a-dim);font-variant-numeric:tabular-nums}
.ardhan .act{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11.5px;color:var(--a-dim);margin-top:5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ardhan .spin{width:10px;height:10px;border-radius:50%;border:2px solid color-mix(in srgb,var(--a-run) 30%,transparent);border-top-color:var(--a-run);animation:ardhan-spin .8s linear infinite;display:inline-block}
@keyframes ardhan-spin{to{transform:rotate(360deg)}}
.ardhan .ok{color:var(--a-ok)}.ardhan .bad{color:var(--a-bad)}.ardhan .warn{color:var(--a-warn)}
.ardhan .checks{display:grid;grid-template-columns:1fr;gap:6px}
.ardhan .check{display:flex;align-items:center;gap:8px;padding:6px 10px;border-radius:8px;background:var(--a-card);position:relative;overflow:hidden}
.ardhan .check .prog{position:absolute;left:0;bottom:0;height:2px;background:var(--a-run);animation:ardhan-prog 2.4s ease-in-out infinite}
@keyframes ardhan-prog{0%{width:0;left:0}50%{width:60%;left:20%}100%{width:0;left:100%}}
.ardhan .files{display:flex;flex-direction:column;gap:3px}
.ardhan .file{display:flex;gap:8px;align-items:center;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11.5px;padding:3px 6px;border-radius:6px;animation:ardhan-in .35s ease-out}
.ardhan .file.fresh{animation:ardhan-flash 1.6s ease-out}
@keyframes ardhan-flash{0%{background:color-mix(in srgb,var(--a-run) 30%,transparent)}100%{background:transparent}}
.ardhan .file .n{margin-left:auto;color:var(--a-dim)}
.ardhan .ladder{display:flex;gap:4px}
.ardhan .rung{flex:1;text-align:center;font-size:10.5px;padding:5px 2px;border-radius:7px;background:var(--a-card);color:var(--a-dim);transition:all .4s}
.ardhan .rung.on{background:color-mix(in srgb,var(--a-warn) 22%,transparent);color:inherit;font-weight:600}
.ardhan .rung.stop.on{background:color-mix(in srgb,var(--a-bad) 25%,transparent)}
.ardhan .gauge{margin-bottom:9px}
.ardhan .gl{display:flex;justify-content:space-between;font-size:11.5px;margin-bottom:3px}
.ardhan .track{height:7px;border-radius:99px;background:var(--a-card);overflow:hidden}
.ardhan .track i{display:block;height:100%;border-radius:99px;transition:width .8s cubic-bezier(.2,.8,.2,1)}
.ardhan .tok{display:grid;grid-template-columns:repeat(3,1fr);gap:6px}
.ardhan .tk{background:var(--a-card);border-radius:8px;padding:7px 9px}
.ardhan .tk b{display:block;font-size:15px;font-variant-numeric:tabular-nums}
.ardhan .tk span{font-size:10.5px;color:var(--a-dim)}
.ardhan .feed{display:flex;flex-direction:column;gap:2px;font-size:11.5px}
.ardhan .feed div{color:var(--a-dim);animation:ardhan-in .3s ease-out}
.ardhan .empty{color:var(--a-dim);text-align:center;padding:30px 10px}
.ardhan .empty b{display:block;color:inherit;font-size:14px;margin-bottom:6px}
.ardhan code{font-family:ui-monospace,Consolas,monospace;font-size:11.5px;background:var(--a-card);padding:1px 5px;border-radius:5px}
.ardhan .roles{display:grid;grid-template-columns:auto 1fr;gap:3px 10px;font-size:11.5px}
.ardhan .roles span:nth-child(odd){color:var(--a-dim)}
.ardhan .cl,.ardhan .stp{display:flex;flex-direction:column;gap:4px}
.ardhan .li{display:flex;gap:7px;align-items:flex-start;min-width:0;font-size:12px}
.ardhan .li>b{flex:none;width:14px;text-align:center;font-weight:600}
.ardhan .li>span.tx{min-width:0;flex:1;overflow-wrap:anywhere}
.ardhan .li .id{color:var(--a-dim);margin-right:4px}
.ardhan .li.dim{opacity:.45}
.ardhan .li.sk{color:var(--a-dim)}
.ardhan .li .d{flex:none;color:var(--a-dim);font-size:11px;font-variant-numeric:tabular-nums;white-space:nowrap}
.ardhan .li .a{display:block;color:var(--a-dim);font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ardhan .todos{margin-top:6px;display:flex;flex-direction:column;gap:2px}
.ardhan .todos .th{font-size:11px;color:var(--a-dim)}
.ardhan .li.cur>span.tx{font-weight:600}
.ardhan .li.cur{background:color-mix(in srgb,var(--a-run) 14%,transparent);border-radius:5px;padding:1px 4px}
.ardhan .li.fin>span.tx{color:var(--a-dim);text-decoration:line-through}`

  function rpc(connection, endpoint, payload) {
    return connection.rpc.call('/api', `ardhan.${endpoint}`, payload || {}).then((r) => {
      if (!r || !r.ok) throw new Error(r && r.error ? r.error.message : 'ardhan api failed')
      return r.value
    })
  }
  function subs(connection, endpoint, payload) {
    return connection.rpc.call('/api', `subscriptions-auth.${endpoint}`, payload || {}).then((r) => (r && r.ok ? r.value : undefined)).catch(() => undefined)
  }

  function fmtTokens(n) { n = n || 0; return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n) }
  function since(t) { if (!t) return ''; const s = Math.max(0, Math.round((Date.now() - t) / 1000)); return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m` }
  function short(model) { return String(model || '').replace(/^claude-/, '').replace(/-(\d+)-(\d+)$/, ' $1.$2') }
  function colorFor(p) { return p >= 85 ? 'var(--a-bad)' : p >= 60 ? 'var(--a-warn)' : 'var(--a-ok)' }
  function resetIn(t) { if (!t) return ''; const ms = (t > 1e12 ? t : t * 1000) - Date.now(); if (ms <= 0) return 'now'; const m = Math.round(ms / 60000); return m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h` }

  /** Poll the host; also read subscription usage in the browser (it holds the login) and report it to the host. */
  function useArdhan(connection) {
    const [state, setState] = useState(null)
    const [usage, setUsage] = useState({})
    const [error, setError] = useState(null)
    const [, tick] = useState(0)
    useEffect(() => {
      let alive = true
      let timer
      const load = async () => {
        try {
          const s = await rpc(connection, 'state')
          if (alive) { setState(s); setError(null) }
        } catch (e) { if (alive) setError(String(e.message || e)) }
        if (alive) timer = setTimeout(load, document.hidden ? 5000 : 1200)
      }
      load()
      const clock = setInterval(() => tick((x) => x + 1), 1000)
      return () => { alive = false; clearTimeout(timer); clearInterval(clock) }
    }, [connection])
    useEffect(() => {
      let alive = true
      const loadUsage = async () => {
        const status = await subs(connection, 'status')
        const out = {}
        for (const provider of ['claude', 'codex']) {
          const accts = status && status.providers && status.providers[provider] && status.providers[provider].accounts || []
          const acct = accts.find((a) => a.isDefault) || accts[0]
          if (acct) out[provider] = await subs(connection, 'usage', { provider, account: acct.key })
        }
        if (!alive) return
        setUsage(out)
        rpc(connection, 'reportUsage', out).catch(() => {})
      }
      loadUsage()
      const t = setInterval(loadUsage, 120000)
      return () => { alive = false; clearInterval(t) }
    }, [connection])
    return { state, usage, error }
  }

  const ACTIVE = ['plan', 'approve', 'implement', 'checks', 'review', 'repair', 'ready', 'ship']
  const BUSY = ['plan', 'implement', 'checks', 'review', 'repair']
  function dotClass(stage) { return BUSY.includes(stage) ? 'run' : stage === 'done' || stage === 'ready' ? 'ok' : stage === 'blocked' ? 'bad' : stage === 'approve' || stage === 'ship' ? 'wait' : '' }
  function stageLabel(stage) { return { approve: 'waiting for your go', ship: 'waiting for ship it', done: 'shipped', blocked: 'stopped', cancelled: 'cancelled', ready: 'ready' }[stage] || stage }
  function repoName(p) { return String(p || '').split(/[\\/]/).filter(Boolean).pop() || '' }
  function ago(t) { if (!t) return ''; const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.floor(m / 60)}h ago` : `${Math.floor(m / 1440)}d ago` }

  /** A themed run switcher (the native select rendered a white, truncated popup in dark mode). */
  function RunPicker({ runs, run, onPick }) {
    const [open, setOpen] = useState(false)
    const ref = useRef(null)
    useEffect(() => {
      if (!open) return
      const close = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false) }
      const esc = (e) => { if (e.key === 'Escape') setOpen(false) }
      document.addEventListener('mousedown', close); document.addEventListener('keydown', esc)
      return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc) }
    }, [open])
    if (runs.length < 2) return null
    const live = runs.filter((r) => BUSY.includes(r.stage)).length
    return h('div', { ref, style: { marginLeft: 'auto' } },
      h('button', { className: 'runbtn', onClick: () => setOpen(!open), 'aria-expanded': open, title: 'Switch run' },
        h('span', { className: `sd ${dotClass(run && run.stage)}`, style: { marginTop: 0 } }),
        `Runs (${runs.length})${live ? ` · ${live} live` : ''}`, h('span', { style: { opacity: 0.6 } }, open ? '▴' : '▾')),
      open ? h('div', { className: 'runmenu', role: 'listbox' }, runs.map((r) =>
        h('button', { key: r.id, role: 'option', 'aria-selected': run && r.id === run.id, className: `runitem${run && r.id === run.id ? ' on' : ''}`, onClick: () => { onPick(r.id); setOpen(false) } },
          h('span', { className: `sd ${dotClass(r.stage)}` }),
          h('div', { style: { minWidth: 0 } },
            h('div', { className: 't' }, r.specTitle || r.goal || r.id),
            h('div', { className: 'm' }, `${stageLabel(r.stage)} · ${repoName(r.repo)} · ${ago(r.updatedAt || r.createdAt)}`))))) : null)
  }

  function Pipeline({ run }) {
    const stage = run ? run.stage : null
    const blocked = stage === 'blocked' || stage === 'cancelled'
    const reached = blocked ? Math.max(0, ...run.agents.map(() => 0)) : DONE_ORDER[stage] ?? -1
    const lastGood = blocked ? (run.history && run.history.length ? 3 : 2) : reached
    const pct = Math.max(0, Math.min(100, (lastGood / (STAGES.length - 1)) * 100))
    return h('div', { className: 'pipe' },
      h('div', { className: 'bar' }, h('i', { style: { width: `${pct}%` } })),
      STAGES.map(([key, label], i) => {
        const isNow = !blocked && key === stage
        const isDone = stage === 'done' || (!blocked && i < reached) || (blocked && i < lastGood)
        const isBad = blocked && i === lastGood
        return h('div', { key, className: `st${isDone ? ' done' : ''}${isNow ? ' now' : ''}${isBad ? ' bad' : ''}` },
          h('div', { className: 'dot' }, isDone ? '✓' : isBad ? '!' : i + 1),
          h('div', { className: 'lbl' }, label))
      }))
  }

  function StatusLine({ run }) {
    if (!run) return null
    if (run.stage === 'ready') return h('div', { className: 'status ready' }, h('span', null, '✅'), h('div', null, h('b', null, 'Ready for review. '), 'Checks passed and the review is clear. Type ', h('code', null, '/ardhan ship'), ' to see the PR preview.'))
    if (run.stage === 'done') return h('div', { className: 'status ready' }, h('span', null, '🚀'), h('div', null, h('b', null, 'Shipped. '), run.ship && run.ship.prUrl ? h('a', { href: run.ship.prUrl, target: '_blank', rel: 'noreferrer' }, run.ship.prUrl) : ''))
    if (run.stage === 'blocked' || run.stage === 'cancelled') return h('div', { className: 'status blocked' }, h('span', null, '⛔'), h('div', null, h('b', null, `Stopped: ${run.blocked ? run.blocked.reason.replace(/_/g, ' ') : run.stage}. `), run.blocked ? String(run.blocked.detail || '').slice(0, 400) : ''))
    if (run.stage === 'approve') return h('div', { className: 'status' }, h('span', null, '📝'), h('div', null, h('b', null, 'Waiting for you. '), 'Read the spec in the chat and answer ', h('code', null, 'go'), ' to start.'))
    if (run.stage === 'ship') return h('div', { className: 'status' }, h('span', null, '📦'), h('div', null, h('b', null, 'PR preview shown. '), 'Say ', h('code', null, 'yes / ship it'), ' to push.'))
    return h('div', { className: 'status' }, h('span', { className: 'spin' }), h('div', null, h('b', null, `${(STAGES.find(([k]) => k === run.stage) || [0, run.stage])[1]}${run.round ? ` · round ${run.round}` : ''}. `), run.activity || `${since(run.stageAt || run.createdAt)} in this stage`))
  }

  const CRIT_ICON = { pending: ['○', ''], in_progress: ['◐', 'warn'], done: ['✓', 'ok'], failed: ['✕', 'bad'] }
  /** The spec's acceptance criteria and their status (hidden for runs recorded before criteria existed). */
  function Checklist({ run }) {
    const list = run && run.criteria || []
    if (!list.length) return null
    return h('div', null, h('h3', null, `Checklist (${list.filter((c) => c.status === 'done').length}/${list.length})`), h('div', { className: 'cl' }, list.map((c) => {
      const [icon, cls] = CRIT_ICON[c.status] || CRIT_ICON.pending
      return h('div', { key: c.id, className: 'li', title: c.evidence || c.text },
        h('b', { className: cls }, icon), h('span', { className: 'tx' }, h('span', { className: 'id' }, c.id), c.text))
    })))
  }

  /** The implementer's own todo list on its agent card: n/m, the current item highlighted, done items checked. */
  function Todos({ todos }) {
    if (!todos || !todos.length) return null
    return h('div', { className: 'todos' },
      h('div', { className: 'th' }, `Todo ${todos.filter((t) => t.status === 'completed').length}/${todos.length}`),
      todos.map((t, i) => h('div', { key: i, className: `li${t.status === 'in_progress' ? ' cur' : t.status === 'completed' ? ' fin' : ''}`, title: t.content },
        h('b', { className: t.status === 'completed' ? 'ok' : '' }, t.status === 'completed' ? '☑' : t.status === 'in_progress' ? '▸' : '☐'),
        h('span', { className: 'tx' }, t.content))))
  }

  /** Every pipeline step with its state, duration and (while running) what the agent is doing; the ones not reached yet are dimmed. */
  function Steps({ run }) {
    const steps = run && run.steps || []
    if (!steps.length) return null
    const upcoming = run.upcoming || []
    const ROLE = { implement: 'implementer', repair: 'repairer', review: 'reviewer', 'cross-check': 'cross-check', 'review-security': 'security-reviewer', 'review-ui': 'ui-reviewer', 'review-ux': 'ux-reviewer', tester: 'tester', debugger: 'debugger' }
    return h('div', null, h('h3', null, 'Steps'), h('div', { className: 'stp' },
      steps.map((s, i) => {
        const icon = s.state === 'running' ? h('span', { className: 'spin' }) : h('b', { className: s.state === 'done' ? 'ok' : s.state === 'failed' ? 'bad' : '' }, s.state === 'done' ? '✓' : s.state === 'failed' ? '✕' : '–')
        const ag = (run.agents || []).filter((a) => a.status === 'running' && a.role === ROLE[s.key]).pop() // each step shows its own agent
        const act = s.state === 'running' ? (s.key.startsWith('check:') ? 'running' : ag && ag.activity) : s.detail
        return h('div', { key: `${i}${s.key}`, className: `li${s.state === 'skipped' ? ' sk' : ''}`, title: act || '' },
          icon,
          h('span', { className: 'tx' }, `${s.label}${s.round && !/round/i.test(s.label) ? ` · r${s.round}` : ''}`, act ? h('span', { className: `a${s.state === 'failed' ? ' bad' : ''}` }, act) : null),
          s.state === 'skipped' ? null : h('span', { className: 'd' }, s.endedAt ? `${Math.max(0, Math.round((s.endedAt - s.startedAt) / 1000))}s` : since(s.startedAt)))
      }),
      upcoming.map((u) => h('div', { key: `up-${u.key}`, className: 'li dim' }, h('b', null, '○'), h('span', { className: 'tx' }, u.label)))))
  }

  function Agents({ run }) {
    const list = (run && run.agents || []).slice(-6).reverse()
    if (!list.length) return null
    return h('div', null, h('h3', null, 'Agents'), h('div', { className: 'agents' }, list.map((a) =>
      h('div', { key: a.id, className: `agent ${a.status}` },
        h('div', { className: 'arow' },
          a.status === 'running' ? h('span', { className: 'spin' }) : h('span', { className: a.status === 'done' ? 'ok' : 'bad' }, a.status === 'done' ? '●' : '✕'),
          h('span', { className: 'role' }, a.role.replace(/-/g, ' ')),
          h('span', { className: `chip ${a.provider}` }, short(a.model)),
          h(Effort, { effort: a.effort }),
          h('span', { className: 'astat' }, a.tokens ? `${fmtTokens(a.tokens.input + a.tokens.output)} tok · ` : '', since(a.startedAt) && (a.endedAt ? since(a.startedAt) .replace(/.*/, `${Math.round((a.endedAt - a.startedAt) / 1000)}s`) : since(a.startedAt)))),
        a.status === 'running' && a.activity ? h('div', { className: 'act' }, '› ', a.activity) : null,
        h(Todos, { todos: a.todos }),
        a.error ? h('div', { className: 'act bad' }, a.error.slice(0, 160)) : null))))
  }

  function Checks({ run }) {
    const entries = Object.entries(run && run.checks || {})
    if (!entries.length) return null
    return h('div', null, h('h3', null, 'Checks'), h('div', { className: 'checks' }, entries.map(([name, c]) =>
      h('div', { key: name, className: 'check' },
        c.status === 'RUNNING' ? h('span', { className: 'spin' }) : h('span', { className: c.status === 'PASS' ? 'ok' : c.status === 'SKIP' ? '' : 'bad' }, c.status === 'PASS' ? '✓' : c.status === 'SKIP' ? '–' : '✕'),
        h('span', null, name),
        h('span', { className: 'astat' }, c.status === 'RUNNING' ? 'running' : `${c.status.toLowerCase()}${c.ms ? ` · ${(c.ms / 1000).toFixed(1)}s` : ''}`),
        c.status === 'RUNNING' ? h('i', { className: 'prog' }) : null))))
  }

  function Files({ run, fresh }) {
    const entries = Object.entries(run && run.files || {})
    if (!entries.length) return null
    return h('div', null, h('h3', null, `Files changed (${entries.length})`), h('div', { className: 'files' }, entries.slice(0, 40).map(([path, f]) =>
      h('div', { key: path, className: `file${fresh.has(path) ? ' fresh' : ''}` }, h('span', null, '✎'), h('span', { title: path }, path.length > 46 ? `…${path.slice(-45)}` : path), h('span', { className: 'n' }, f.lines ? `±${f.lines}` : '')))))
  }

  function Ladder({ run }) {
    if (!run || !run.history || run.history.length < 2 && !run.ladder?.fingerprint) return null
    const rung = run.ladder && run.ladder.rung
    const rungs = [['repair', 'Repair'], ['debug', 'Debugger'], ['escalate', 'Stronger model'], ['stop', 'Stop']]
    return h('div', null, h('h3', null, 'Repair ladder'), h('div', { className: 'ladder' }, rungs.map(([k, l]) => h('div', { key: k, className: `rung ${k}${rung === k ? ' on' : ''}` }, l))))
  }

  function Usage({ run, usage }) {
    const gauge = (label, u, color) => {
      const wins = u && u.windows || []
      if (!wins.length) return h('div', { className: 'gauge', key: label }, h('div', { className: 'gl' }, h('span', null, label), h('span', { className: 'astat' }, u === undefined ? 'not logged in' : 'no usage data')))
      return wins.slice(0, 2).map((w, i) => h('div', { className: 'gauge', key: `${label}${i}` },
        h('div', { className: 'gl' }, h('span', null, `${label} · ${w.kind === 'session' ? '5-hour' : w.kind}${w.scope ? ` (${w.scope})` : ''}`), h('span', { style: { color: colorFor(w.usedPercent) } }, `${Math.round(w.usedPercent)}%${w.resetsAt ? ` · resets ${resetIn(w.resetsAt)}` : ''}`)),
        h('div', { className: 'track' }, h('i', { style: { width: `${Math.min(100, w.usedPercent)}%`, background: color } }))))
    }
    const u = run && run.usage || { input: 0, output: 0, cacheRead: 0, byModel: {} }
    return h('div', null,
      h('h3', null, 'Subscription quota'),
      gauge('Claude Max', usage.claude, 'var(--a-claude)'),
      gauge('ChatGPT Plus', usage.codex, 'var(--a-gpt)'),
      run ? h('div', null, h('h3', null, 'This run'), h('div', { className: 'tok' },
        h('div', { className: 'tk' }, h('b', null, fmtTokens(u.input)), h('span', null, 'input tokens')),
        h('div', { className: 'tk' }, h('b', null, fmtTokens(u.output)), h('span', null, 'output tokens')),
        h('div', { className: 'tk' }, h('b', null, (run.agents || []).length), h('span', null, 'agents'))),
      Object.keys(u.byModel || {}).length ? h('div', { className: 'roles', style: { marginTop: 8 } }, Object.entries(u.byModel).flatMap(([m, n]) => [h('span', { key: `${m}k` }, short(m.split('/')[1])), h('span', { key: `${m}v` }, `${fmtTokens(n)} tokens`)])) : null) : null)
  }

  function Savings({ style, run }) {
    if (!style) return null
    const runSaved = run && run.usage && run.usage.rtkSaved || 0
    return h('div', null, h('h3', null, 'Token savers'),
      h('div', { className: 'pills' },
        h('span', { className: `pill${style.rtk ? ' on' : ''}`, title: 'rtk compresses check output before it goes into a repair prompt; agents run shell commands through it' }, style.rtk ? `RTK ${String(style.rtk).replace(/^rtk /, '')}` : 'RTK not found'),
        h('span', { className: `pill${style.caveman ? ' on' : ''}`, title: 'terse agent replies, reviews and commit messages' }, style.caveman ? `Caveman ${style.caveman}` : 'Caveman off'),
        h('span', { className: `pill${style.ponytail ? ' on' : ''}`, title: 'smallest complete change; reviewer flags overbuilding' }, style.ponytail ? 'Ponytail on' : 'Ponytail off')),
      style.rtk ? h('div', { className: 'sub', style: { marginTop: 6 } }, `RTK kept ~${fmtTokens(runSaved)} tokens out of this run's prompts${style.rtkSaved ? ` (~${fmtTokens(style.rtkSaved)} since DSH started)` : ''}.`) : null)
  }

  function SkillRouting({ skills }) {
    if (!skills) return null
    const e = skills.lastEval
    const f = (x) => (x == null ? 'n/a' : Number(x).toFixed(2))
    return h('div', null, h('h3', null, 'Skill routing'),
      h('div', { className: 'pills' },
        h('span', { className: 'pill', title: 'skills the router can hint' }, `${skills.count} skills`),
        h('span', { className: `pill${skills.flagged.length ? '' : ' on'}`, title: skills.flagged.map((s) => `${s.name}: ${s.flags.join(', ')}`).join('\n') || 'no skill failed the security scan' }, skills.flagged.length ? `${skills.flagged.length} flagged (off)` : 'none flagged'),
        h('span', { className: `pill${skills.enabled ? ' on' : ''}`, title: 'per-turn hint; needs a passing eval or force=true' }, skills.enabled ? 'Listener on' : 'Listener off')),
      h('div', { className: 'sub', style: { marginTop: 6, whiteSpace: 'normal' } }, e
        ? `Last eval ${new Date(e.at).toLocaleDateString()}: ${e.size} prompts, P@1 ${f(e.p1)}, no-match FPR ${f(e.fpr)}${e.size < 20 ? ' (small corpus)' : ''}. Measures the router only.`
        : 'No eval yet: no accuracy figure exists.'))
  }

  /** Reasoning effort chip; null/undefined = the model's own default. */
  function Effort({ effort }) {
    return h('span', { className: `chip eff ${effort || ''}`, title: 'reasoning effort' }, effort ? `${effort} effort` : 'default effort')
  }

  function Roles({ roles }) {
    if (!roles) return null
    return h('div', null, h('h3', null, 'Who does what'), h('div', { className: 'roles' }, Object.entries(roles).flatMap(([role, r]) => [
      h('span', { key: `${role}k` }, role.replace(/_/g, ' ')),
      h('span', { key: `${role}v`, className: r.error ? 'bad' : '' }, r.error ? r.error : h(React.Fragment, null,
        `${short(r.model)}${r.newer ? ` (newer: ${short(r.newer)})` : ''} `, h(Effort, { effort: r.effort }))),
    ])))
  }

  function Feed({ events, runId }) {
    const items = events.filter((e) => (!runId || e.runId === runId || e.sessionId) && ['note', 'loop', 'agent', 'check'].includes(e.type) && !(e.type === 'loop' && (e.outcome === 'skip' || e.outcome === 'off'))).slice(-8).reverse()
    if (!items.length) return null
    const text = (e) => e.type === 'note' ? e.text : e.type === 'loop' ? `auto-check: ${e.outcome}${e.reason ? ` (${e.reason})` : ''}` : e.type === 'agent' ? `${e.role} on ${short(e.model)}${e.effort ? ` (${e.effort})` : ''}: ${e.status}` : `check ${e.name}: ${String(e.status).toLowerCase()}`
    return h('div', null, h('h3', null, 'Activity'), h('div', { className: 'feed' }, items.map((e) => h('div', { key: e.seq }, `${new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}  ${text(e)}`))))
  }

  function Body(props) {
    const { connection } = props
    const { state, usage, error } = useArdhan(connection)
    const [selected, setSelected] = useState(null)
    const runs = state && state.runs || []
    const run = runs.find((r) => r.id === selected) || runs.find((r) => BUSY.includes(r.stage)) || runs.find((r) => ACTIVE.includes(r.stage)) || runs[0]
    const busy = run && !['ready', 'done', 'blocked', 'cancelled', 'approve', 'ship'].includes(run.stage)
    const prevFiles = useRef(new Set())
    const fresh = useMemo(() => {
      const now = new Set(Object.keys(run && run.files || {}))
      const f = new Set([...now].filter((p) => !prevFiles.current.has(p)))
      prevFiles.current = now
      return f
    }, [run && Object.keys(run.files || {}).join('|')])
    useEffect(() => {
      const style = document.createElement('style')
      style.setAttribute('data-plugin', 'agent-ardhan')
      style.textContent = CSS
      document.head.appendChild(style)
      return () => style.remove()
    }, [])
    return h('div', { className: 'ardhan' },
      h('div', { className: 'hdr' },
        h('div', { className: `logo${busy ? ' busy' : ''}` }, 'A'),
        h('div', null, h('div', { className: 'title' }, 'Ardhan'), h('div', { className: 'sub', title: run ? (run.specTitle || run.goal) : '' }, run ? `${repoName(run.repo)} · ${(run.specTitle || run.goal || '').slice(0, 48)}` : 'your engineering assistant')),
        h(RunPicker, { runs, run, onPick: setSelected })),
      error ? h('div', { className: 'status blocked', style: { marginTop: 12 } }, h('span', null, '⚠'), h('div', null, `Ardhan host not reachable: ${error}`)) : null,
      run ? h(React.Fragment, null,
        h(Pipeline, { run }),
        h(StatusLine, { run }),
        h(Checklist, { run }),
        h(Steps, { run }),
        h(Agents, { run }),
        h(Checks, { run }),
        h(Ladder, { run }),
        h(Files, { run, fresh })) :
        h('div', { className: 'empty' }, h('b', null, 'Nothing running'), 'Type ', h('code', null, '/ardhan <what you want>'), ' in the chat. Every code change you make with the agent is also checked automatically.'),
      h(Usage, { run, usage }),
      h(Savings, { style: state && state.style, run }),
      h(SkillRouting, { skills: state && state.skills }),
      h(Feed, { events: state && state.events || [], runId: run && run.id }),
      h(Roles, { roles: state && state.roles }))
  }

  function Title() { return h('span', null, 'Ardhan') }

  const inject = ['slots', 'connection', 'sidebarRight', 'sidebarRightTabs']
  function apply(ctx) {
    const connection = ctx.get('connection')
    ctx.effect(() => ctx.sidebarRightTabs.register({
      id: ID,
      kind: KIND,
      priority: 'extension',
      title: () => 'Ardhan',
      guide: [{ id: 'open', order: 5, title: () => 'Ardhan', description: () => 'Live runs, agents, checks and quota' }],
    }), 'agent-ardhan: tab type')
    ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab',
      key: ID,
      inject: () => ({ connection }),
    }, Body)), 'agent-ardhan: tab body')
    ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab.title',
      key: ID,
    }, Title)), 'agent-ardhan: tab title')
  }

  exports.apply = apply
  exports.inject = inject
  return module.exports
} })
