'use strict'

// ─── Config ───────────────────────────────────────────────────────────────────
const API = '/api/v1'
const WS_PROTO = location.protocol === 'https:' ? 'wss:' : 'ws:'
const WS_ORIGIN = `${WS_PROTO}//${location.host}`

const PALETTE_COLORS = [
  '#1e1e1e','#e03131','#2f9e44','#1971c2','#f08c00',
  '#9c36b5','#099268','#c2255c','#868e96','#ffffff',
]
const TOOL_KEYS = {
  s:'select', h:'pan', p:'pen', m:'marker', e:'eraser',
  r:'rect', o:'ellipse', l:'line', a:'arrow', t:'text',
}
const CURSOR_COLORS = ['#e03131','#1971c2','#2f9e44','#f08c00','#9c36b5','#099268']

// ─── State ────────────────────────────────────────────────────────────────────
const S = {
  clientId: null, token: null,
  boardId: null, boardTitle: null, lastSeq: 0,
  elements: new Map(),
  cam: { x: 0, y: 0, scale: 1 },
  tool: 'pen', color: '#1e1e1e', strokeWidth: 3, opacity: 1.0,
  drawing: false, panning: false, panStart: null,
  pts: [], shapeStart: null, currentId: null,
  ws: null, wsReady: false,
  undoStack: [],   // [{type:'create'|'delete'|'move', ...}]
  redoStack: [],
  cursorColors: new Map(),
  spaceDown: false,
  // select tool
  selected: new Set(),
  selectDrag: null,  // { lastWx, lastWy, totalDx, totalDy }
}

// ─── DOM ──────────────────────────────────────────────────────────────────────
const $ = id => document.getElementById(id)
const bgCvs   = $('cv-bg'),   bgCtx   = bgCvs.getContext('2d')
const mainCvs = $('cv-main'), mainCtx = mainCvs.getContext('2d')
const overCvs = $('cv-over'), overCtx = overCvs.getContext('2d')
const cvArea  = $('cv')

// ─── Auth / API ───────────────────────────────────────────────────────────────
async function initAuth() {
  let cid = localStorage.getItem('wb_cid')
  if (!cid) {
    cid = 'user-' + Math.random().toString(36).slice(2, 10)
    localStorage.setItem('wb_cid', cid)
  }
  S.clientId = cid
  // Always get a fresh token — avoids stale tokens when SECRET_KEY changes
  localStorage.removeItem('wb_tok')
  const r = await apiFetch('POST', '/auth/token', { client_id: cid })
  S.token = r.token
}

async function apiFetch(method, path, body) {
  const headers = { 'Content-Type': 'application/json' }
  if (S.token) headers['Authorization'] = 'Bearer ' + S.token
  const res = await fetch(API + path, {
    method, headers,
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!res.ok) {
    const e = await res.json().catch(() => ({}))
    throw new Error(e?.error?.message || `HTTP ${res.status}`)
  }
  return res.status === 204 ? null : res.json()
}

async function postEvent(ev) {
  if (!S.boardId) return
  try { await apiFetch('POST', `/whiteboards/${S.boardId}/events`, { events: [ev] }) }
  catch (e) { console.error('event post failed', e) }
}

async function postEvents(evs) {
  if (!S.boardId || !evs.length) return
  try { await apiFetch('POST', `/whiteboards/${S.boardId}/events`, { events: evs }) }
  catch (e) { console.error('postEvents failed', e) }
}

function snapshotEl(eid) {
  const el = S.elements.get(eid)
  if (!el) return null
  return { ...el, data: JSON.parse(JSON.stringify(el.data)) }
}

function pushAction(action) {
  S.undoStack.push(action)
  S.redoStack = []          // new action invalidates redo history
}

function applyMoveLocally(element_ids, dx, dy) {
  for (const eid of element_ids) {
    const el = S.elements.get(eid); if (!el) continue
    const d = el.data
    if (d.points) d.points = d.points.map(([x, y]) => [x + dx, y + dy])
    else { d.x = (d.x || 0) + dx; d.y = (d.y || 0) + dy }
  }
}

// ─── WebSocket ────────────────────────────────────────────────────────────────
function connectWS(boardId) {
  if (S.ws) { try { S.ws.close() } catch(_){} S.ws = null }
  setDot('connecting')

  const ws = new WebSocket(`${WS_ORIGIN}${API}/whiteboards/${boardId}/ws?token=${S.token}`)
  S.ws = ws

  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'subscribe', since_seq: S.lastSeq }))
    setDot('online')
    S.wsReady = true
  }
  ws.onclose = () => {
    S.wsReady = false
    setDot('offline')
    if (S.boardId === boardId) setTimeout(() => connectWS(boardId), 3000)
  }
  ws.onerror = () => setDot('offline')
  ws.onmessage = e => {
    const msg = JSON.parse(e.data)
    if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong' }))
    } else if (msg.type === 'event') {
      const ev = msg.event
      // skip events we authored (already applied optimistically)
      if (ev.client_id !== S.clientId) {
        applyEvent(ev)
        renderAll()
      }
      S.lastSeq = Math.max(S.lastSeq, ev.seq)
    } else if (msg.type === 'cursor.move' && msg.client_id !== S.clientId) {
      showRemoteCursor(msg.client_id, msg.x, msg.y)
    }
  }
}

// ─── Apply server events to local element map ─────────────────────────────────
function applyEvent(ev) {
  const { type: t, payload: p, ts, seq } = ev
  S.lastSeq = Math.max(S.lastSeq, seq ?? 0)

  if (t === 'element.create') {
    const eid = p.element_id; if (!eid) return
    if (S.elements.has(eid)) {
      const existing = S.elements.get(eid)
      if (existing.deleted) {
        // redo-create: restore the element with fresh data
        existing.deleted = false
        existing.data = { ...p.data }
        existing.z_index = p.z_index ?? existing.z_index
        existing.seq = seq
      } else {
        existing.seq = seq
      }
      return
    }
    S.elements.set(eid, {
      element_id: eid, type: p.type || 'stroke',
      created_at: ts, updated_at: ts,
      deleted: false, z_index: p.z_index ?? S.elements.size,
      data: { ...p.data }, seq,
    })
  } else if (t === 'element.update') {
    const el = S.elements.get(p.element_id); if (!el) return
    el.updated_at = ts
    if ('z_index' in p) el.z_index = p.z_index
    if ('data' in p) el.data = { ...el.data, ...p.data }
  } else if (t === 'element.delete') {
    for (const eid of (p.element_ids || [p.element_id]).filter(Boolean)) {
      const el = S.elements.get(eid)
      if (el) { el.deleted = true; el.updated_at = ts }
    }
  } else if (t === 'element.move') {
    const { element_ids = [], dx = 0, dy = 0 } = p
    for (const eid of element_ids) {
      const el = S.elements.get(eid); if (!el) continue
      const d = el.data
      if (d.points) d.points = d.points.map(([x, y]) => [x + dx, y + dy])
      else { d.x = (d.x || 0) + dx; d.y = (d.y || 0) + dy }
      el.updated_at = ts
    }
  } else if (t === 'element.reorder') {
    for (const { element_id, z_index } of (p.changes || [])) {
      const el = S.elements.get(element_id)
      if (el) { el.z_index = z_index; el.updated_at = ts }
    }
  }
}

function addLocal(eid, type, z_index, data) {
  S.elements.set(eid, {
    element_id: eid, type,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    deleted: false, z_index, data: { ...data }, seq: null,
  })
}

// ─── Rendering ────────────────────────────────────────────────────────────────
function clearCtx(ctx, cvs) {
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.clearRect(0, 0, cvs.width, cvs.height)
}

function applyCam(ctx) {
  ctx.translate(S.cam.x, S.cam.y)
  ctx.scale(S.cam.scale, S.cam.scale)
}

function renderBg() {
  clearCtx(bgCtx, bgCvs)
  bgCtx.fillStyle = '#ffffff'
  bgCtx.fillRect(0, 0, bgCvs.width, bgCvs.height)

  if (S.cam.scale > 0.2) {
    const gs = 24 * S.cam.scale
    const ox = ((S.cam.x % gs) + gs) % gs
    const oy = ((S.cam.y % gs) + gs) % gs
    const r  = Math.min(1.4, 0.75 * S.cam.scale)
    bgCtx.fillStyle = '#d0d0d0'
    for (let x = ox - gs; x < bgCvs.width + gs; x += gs)
      for (let y = oy - gs; y < bgCvs.height + gs; y += gs) {
        bgCtx.beginPath()
        bgCtx.arc(x, y, r, 0, Math.PI * 2)
        bgCtx.fill()
      }
  }
}

function renderAll() {
  clearCtx(mainCtx, mainCvs)
  mainCtx.save()
  applyCam(mainCtx)
  const sorted = [...S.elements.values()]
    .filter(el => !el.deleted)
    .sort((a, b) => a.z_index - b.z_index)
  for (const el of sorted) renderEl(mainCtx, el)
  mainCtx.restore()
}

function clearOver() { clearCtx(overCtx, overCvs) }

function renderEl(ctx, el) {
  ctx.save()
  ctx.globalAlpha = el.data.opacity ?? 1.0
  if (el.type === 'stroke') drawStroke(ctx, el.data)
  else if (el.type === 'shape')  drawShape(ctx, el.data)
  else if (el.type === 'text')   drawText(ctx, el.data)
  ctx.restore()
}

function drawStroke(ctx, d) {
  if (!d.points?.length) return
  ctx.strokeStyle = d.color || '#1e1e1e'
  ctx.lineWidth   = d.width || 2
  ctx.lineCap = ctx.lineJoin = 'round'
  if (d.points.length === 1) {
    ctx.beginPath()
    ctx.arc(d.points[0][0], d.points[0][1], (d.width || 2) / 2, 0, Math.PI * 2)
    ctx.fillStyle = d.color || '#1e1e1e'
    ctx.fill()
    return
  }
  ctx.beginPath()
  ctx.moveTo(d.points[0][0], d.points[0][1])
  for (let i = 1; i < d.points.length; i++) ctx.lineTo(d.points[i][0], d.points[i][1])
  ctx.stroke()
}

function drawShape(ctx, d) {
  const stroke = d.style?.stroke ?? d.color ?? '#1e1e1e'
  const fill   = d.style?.fill
  const lw     = d.style?.width ?? d.width ?? 2
  ctx.strokeStyle = stroke
  ctx.lineWidth   = lw
  ctx.lineCap     = 'round'

  if (d.kind === 'line') {
    ctx.beginPath(); ctx.moveTo(d.x, d.y); ctx.lineTo(d.x + d.w, d.y + d.h); ctx.stroke()
    return
  }
  if (d.kind === 'arrow') { drawArrow(ctx, d.x, d.y, d.x + d.w, d.y + d.h, lw, stroke); return }

  ctx.beginPath()
  if (d.kind === 'rect') {
    ctx.rect(d.x, d.y, d.w, d.h)
  } else if (d.kind === 'ellipse') {
    ctx.ellipse(d.x + d.w / 2, d.y + d.h / 2, Math.abs(d.w / 2), Math.abs(d.h / 2), 0, 0, Math.PI * 2)
  }
  if (fill && fill !== 'transparent') { ctx.fillStyle = fill; ctx.fill() }
  ctx.stroke()
}

function drawArrow(ctx, x1, y1, x2, y2, lw, color) {
  const hl  = Math.max(10, lw * 4)
  const ang = Math.atan2(y2 - y1, x2 - x1)
  ctx.strokeStyle = ctx.fillStyle = color
  ctx.lineWidth   = lw
  ctx.lineCap     = 'round'
  ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke()
  ctx.beginPath()
  ctx.moveTo(x2, y2)
  ctx.lineTo(x2 - hl * Math.cos(ang - Math.PI / 6), y2 - hl * Math.sin(ang - Math.PI / 6))
  ctx.lineTo(x2 - hl * Math.cos(ang + Math.PI / 6), y2 - hl * Math.sin(ang + Math.PI / 6))
  ctx.closePath(); ctx.fill()
}

function drawText(ctx, d) {
  if (!d.content) return
  const sz = d.size || 18
  ctx.font      = `${d.bold ? 'bold ' : ''}${d.italic ? 'italic ' : ''}${sz}px ${d.font || 'sans-serif'}`
  ctx.fillStyle = d.color || '#1e1e1e'
  const lh = sz * 1.35
  d.content.split('\n').forEach((line, i) => ctx.fillText(line, d.x, d.y + (i + 1) * lh))
}

// ─── Camera helpers ───────────────────────────────────────────────────────────
function worldPt(e) {
  const r = overCvs.getBoundingClientRect()
  const cx = e.clientX - r.left, cy = e.clientY - r.top
  return [(cx - S.cam.x) / S.cam.scale, (cy - S.cam.y) / S.cam.scale]
}

function cvsPt(wx, wy) {
  return [wx * S.cam.scale + S.cam.x, wy * S.cam.scale + S.cam.y]
}

function doZoom(factor, cx, cy) {
  const prev = S.cam.scale
  S.cam.scale = Math.min(20, Math.max(0.05, prev * factor))
  S.cam.x = cx - (cx - S.cam.x) * (S.cam.scale / prev)
  S.cam.y = cy - (cy - S.cam.y) * (S.cam.scale / prev)
  renderBg(); renderAll(); updateZoomLbl()
}

function updateZoomLbl() { $('zoom-lbl').textContent = Math.round(S.cam.scale * 100) + '%' }

// ─── Select tool helpers ──────────────────────────────────────────────────────
function elBounds(el) {
  const d = el.data
  if (el.type === 'stroke') {
    if (!d.points?.length) return null
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const [x, y] of d.points) {
      minX = Math.min(minX, x); maxX = Math.max(maxX, x)
      minY = Math.min(minY, y); maxY = Math.max(maxY, y)
    }
    const pad = (d.width || 2) / 2
    return { x: minX - pad, y: minY - pad, w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 }
  }
  if (el.type === 'shape') {
    const lw = (d.style?.width ?? d.width ?? 2) / 2
    if (d.kind === 'rect' || d.kind === 'ellipse') {
      return {
        x: Math.min(d.x, d.x + d.w) - lw, y: Math.min(d.y, d.y + d.h) - lw,
        w: Math.abs(d.w) + lw * 2,         h: Math.abs(d.h) + lw * 2,
      }
    }
    if (d.kind === 'line' || d.kind === 'arrow') {
      const pad = lw + 6
      return {
        x: Math.min(d.x, d.x + d.w) - pad, y: Math.min(d.y, d.y + d.h) - pad,
        w: Math.abs(d.w) + pad * 2,          h: Math.abs(d.h) + pad * 2,
      }
    }
  }
  if (el.type === 'text') {
    const sz = d.size || 18
    const lines = (d.content || '').split('\n')
    return { x: d.x, y: d.y, w: lines.reduce((m, l) => Math.max(m, l.length), 0) * sz * 0.6, h: lines.length * sz * 1.35 }
  }
  return null
}

function hitTest(wx, wy) {
  const tol = 6 / S.cam.scale
  return [...S.elements.values()]
    .filter(el => !el.deleted)
    .sort((a, b) => b.z_index - a.z_index)
    .find(el => {
      const b = elBounds(el)
      return b && wx >= b.x - tol && wx <= b.x + b.w + tol
                && wy >= b.y - tol && wy <= b.y + b.h + tol
    }) ?? null
}

function drawSelectionOverlay() {
  clearOver()
  if (!S.selected.size) return
  overCtx.save()
  applyCam(overCtx)
  for (const eid of S.selected) {
    const el = S.elements.get(eid)
    if (!el || el.deleted) continue
    const b = elBounds(el)
    if (!b) continue
    const pad  = 6  / S.cam.scale
    const lw   = 1.5 / S.cam.scale
    const dash = 5  / S.cam.scale
    const hs   = 7  / S.cam.scale
    overCtx.strokeStyle = '#5c6bc0'
    overCtx.lineWidth   = lw
    overCtx.setLineDash([dash, dash])
    overCtx.strokeRect(b.x - pad, b.y - pad, b.w + pad * 2, b.h + pad * 2)
    overCtx.setLineDash([])
    for (const [hx, hy] of [
      [b.x - pad,       b.y - pad],       [b.x + b.w + pad, b.y - pad],
      [b.x - pad,       b.y + b.h + pad], [b.x + b.w + pad, b.y + b.h + pad],
    ]) {
      overCtx.fillStyle = '#fff'; overCtx.strokeStyle = '#5c6bc0'
      overCtx.fillRect(hx - hs/2, hy - hs/2, hs, hs)
      overCtx.strokeRect(hx - hs/2, hy - hs/2, hs, hs)
    }
  }
  overCtx.restore()
}

// ─── Mouse / touch handlers ───────────────────────────────────────────────────
overCvs.addEventListener('mousedown',  onDown)
overCvs.addEventListener('mousemove',  onMove)
overCvs.addEventListener('mouseup',    onUp)
overCvs.addEventListener('mouseleave', onUp)
overCvs.addEventListener('wheel', onWheel, { passive: false })

function onDown(e) {
  if (!S.boardId || e.button !== 0) return
  e.preventDefault()

  if (S.spaceDown || S.tool === 'pan') {
    S.panning  = true
    S.panStart = { mx: e.clientX, my: e.clientY, cx: S.cam.x, cy: S.cam.y }
    overCvs.style.cursor = 'grabbing'
    return
  }

  if (S.tool === 'text') { const [wx,wy] = worldPt(e); openTextInput(wx, wy); return }

  if (S.tool === 'select') {
    const [wx, wy] = worldPt(e)
    const hit = hitTest(wx, wy)
    if (hit) {
      if (!e.shiftKey) S.selected.clear()
      S.selected.add(hit.element_id)
      S.selectDrag = { lastWx: wx, lastWy: wy, totalDx: 0, totalDy: 0 }
    } else {
      S.selected.clear()
      S.selectDrag = null
      clearOver()
    }
    drawSelectionOverlay()
    return
  }

  S.drawing   = true
  S.currentId = 'el-' + crypto.randomUUID().replace(/-/g, '')
  const [wx, wy] = worldPt(e)

  if (['pen','marker','eraser'].includes(S.tool)) {
    S.pts = [[wx, wy]]
  } else {
    S.shapeStart = [wx, wy]
  }
}

function onMove(e) {
  if (!S.boardId) return
  const [wx, wy] = worldPt(e)

  // Broadcast cursor
  if (S.ws?.readyState === WebSocket.OPEN)
    S.ws.send(JSON.stringify({ type: 'cursor.move', x: wx, y: wy }))

  if (S.panning && S.panStart) {
    S.cam.x = S.panStart.cx + (e.clientX - S.panStart.mx)
    S.cam.y = S.panStart.cy + (e.clientY - S.panStart.my)
    renderBg(); renderAll(); clearOver(); return
  }

  if (S.tool === 'select' && S.selectDrag && S.selected.size) {
    const [wx, wy] = worldPt(e)
    const dx = wx - S.selectDrag.lastWx
    const dy = wy - S.selectDrag.lastWy
    S.selectDrag.lastWx = wx; S.selectDrag.lastWy = wy
    S.selectDrag.totalDx += dx; S.selectDrag.totalDy += dy
    for (const eid of S.selected) {
      const el = S.elements.get(eid); if (!el) continue
      const d = el.data
      if (d.points) d.points = d.points.map(([x, y]) => [x + dx, y + dy])
      else { d.x = (d.x || 0) + dx; d.y = (d.y || 0) + dy }
    }
    renderAll(); drawSelectionOverlay(); return
  }

  if (!S.drawing) return

  if (['pen','marker','eraser'].includes(S.tool)) {
    S.pts.push([wx, wy])
    clearOver()
    overCtx.save(); applyCam(overCtx)
    overCtx.globalAlpha = S.tool === 'marker' ? 0.35 : S.opacity
    drawStroke(overCtx, {
      points: S.pts,
      color: S.tool === 'eraser' ? '#ffffff' : S.color,
      width: S.tool === 'eraser' ? S.strokeWidth * 2.5 : S.strokeWidth,
    })
    overCtx.restore()
  } else if (['rect','ellipse','line','arrow'].includes(S.tool)) {
    const [sx, sy] = S.shapeStart
    clearOver()
    overCtx.save(); applyCam(overCtx)
    drawShape(overCtx, {
      kind: S.tool, x: sx, y: sy, w: wx - sx, h: wy - sy,
      color: S.color, style: { stroke: S.color, width: S.strokeWidth },
    })
    overCtx.restore()
  }
}

function onUp(e) {
  if (S.panning) {
    S.panning = false; S.panStart = null
    overCvs.style.cursor = S.spaceDown ? 'grab' : getCursor(); return
  }

  if (S.tool === 'select') {
    if (S.selectDrag && S.selected.size) {
      const { totalDx, totalDy } = S.selectDrag
      if (Math.abs(totalDx) > 0.5 || Math.abs(totalDy) > 0.5) {
        const element_ids = [...S.selected]
        pushAction({ type: 'move', element_ids, dx: totalDx, dy: totalDy })
        postEvent({ type: 'element.move', payload: { element_ids, dx: totalDx, dy: totalDy } })
      }
    }
    S.selectDrag = null
    drawSelectionOverlay()
    return
  }

  if (!S.drawing) return
  S.drawing = false

  const [wx, wy] = worldPt(e)
  const eid = S.currentId; S.currentId = null
  if (!eid) return

  let ev = null

  if (['pen','marker','eraser'].includes(S.tool)) {
    if (S.pts.length === 1) S.pts.push([wx + 0.5, wy + 0.5])
    const isEraser = S.tool === 'eraser'
    const data = {
      points: S.pts,
      color: isEraser ? '#ffffff' : S.color,
      width: isEraser ? S.strokeWidth * 2.5 : S.strokeWidth,
      opacity: S.tool === 'marker' ? 0.35 : S.opacity,
      tool: S.tool,
    }
    addLocal(eid, 'stroke', S.elements.size, data)
    ev = { type: 'element.create', payload: { element_id: eid, type: 'stroke', z_index: S.elements.size - 1, data } }

  } else if (['rect','ellipse','line','arrow'].includes(S.tool)) {
    const [sx, sy] = S.shapeStart
    const w = wx - sx, h = wy - sy
    if (Math.abs(w) < 3 && Math.abs(h) < 3) { clearOver(); return }
    const data = {
      kind: S.tool, x: sx, y: sy, w, h,
      color: S.color, style: { stroke: S.color, fill: 'transparent', width: S.strokeWidth },
    }
    addLocal(eid, 'shape', S.elements.size, data)
    ev = { type: 'element.create', payload: { element_id: eid, type: 'shape', z_index: S.elements.size - 1, data } }
  }

  clearOver()
  if (!ev) return

  renderAll()
  pushAction({ type: 'create', snapshot: snapshotEl(eid) })
  postEvent(ev)
}

function onWheel(e) {
  e.preventDefault()
  const r  = overCvs.getBoundingClientRect()
  const cx = e.clientX - r.left, cy = e.clientY - r.top
  const f  = e.deltaY < 0 ? 1.1 : 1 / 1.1
  doZoom(f, cx, cy)
}

// ─── Text tool ────────────────────────────────────────────────────────────────
function openTextInput(wx, wy) {
  const wrap  = $('text-wrap')
  const input = $('text-in')
  const [cx, cy] = cvsPt(wx, wy)
  wrap.style.left    = cx + 'px'
  wrap.style.top     = cy + 'px'
  wrap.style.display = 'block'
  input.style.fontSize = Math.max(12, 18 * S.cam.scale) + 'px'
  input.style.color    = S.color
  input.value = ''
  input.focus()

  const eid = 'el-' + crypto.randomUUID().replace(/-/g, '')

  function commit() {
    wrap.style.display = 'none'
    input.onblur  = null
    input.onkeydown = null
    const content = input.value.trim()
    if (!content) return
    const data = { x: wx, y: wy, content, size: 18, color: S.color, font: 'sans-serif' }
    addLocal(eid, 'text', S.elements.size, data)
    renderAll()
    pushAction({ type: 'create', snapshot: snapshotEl(eid) })
    postEvent({ type: 'element.create', payload: { element_id: eid, type: 'text', z_index: S.elements.size - 1, data } })
  }

  input.onblur = commit
  input.onkeydown = ev => {
    if (ev.key === 'Escape') { input.onblur = null; wrap.style.display = 'none' }
    if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); input.onblur = null; commit() }
    ev.stopPropagation()
  }
}

// ─── Remote cursors ───────────────────────────────────────────────────────────
function getCursorColor(cid) {
  if (!S.cursorColors.has(cid))
    S.cursorColors.set(cid, CURSOR_COLORS[S.cursorColors.size % CURSOR_COLORS.length])
  return S.cursorColors.get(cid)
}

function showRemoteCursor(cid, wx, wy) {
  const layer = $('cursors')
  let el = layer.querySelector(`[data-cid="${CSS.escape(cid)}"]`)
  if (!el) {
    el = document.createElement('div')
    el.className = 'rcursor'
    el.dataset.cid = cid
    const dot = document.createElement('div')
    dot.className = 'rcursor-dot'
    dot.style.background = getCursorColor(cid)
    const name = document.createElement('div')
    name.className = 'rcursor-name'
    name.style.background = getCursorColor(cid)
    name.textContent = cid.length > 14 ? cid.slice(0, 14) + '…' : cid
    el.appendChild(dot); el.appendChild(name)
    layer.appendChild(el)
  }
  const [cx, cy] = cvsPt(wx, wy)
  el.style.left = cx + 'px'; el.style.top = cy + 'px'
  clearTimeout(el._t)
  el._t = setTimeout(() => el.remove(), 6000)
}

// ─── Undo / Redo ──────────────────────────────────────────────────────────────
async function undo() {
  if (!S.undoStack.length || !S.boardId) return
  const action = S.undoStack.pop()
  S.redoStack.push(action)

  if (action.type === 'create') {
    const el = S.elements.get(action.snapshot.element_id)
    if (el) el.deleted = true
    renderAll(); drawSelectionOverlay()
    await postEvent({ type: 'element.delete', payload: { element_id: action.snapshot.element_id } })

  } else if (action.type === 'delete') {
    for (const snap of action.snapshots) {
      const el = S.elements.get(snap.element_id)
      if (el) { el.deleted = false; el.data = JSON.parse(JSON.stringify(snap.data)); el.z_index = snap.z_index }
      else S.elements.set(snap.element_id, { ...snap, deleted: false, data: JSON.parse(JSON.stringify(snap.data)) })
    }
    renderAll()
    await postEvents(action.snapshots.map(s => ({
      type: 'element.create',
      payload: { element_id: s.element_id, type: s.type, z_index: s.z_index, data: s.data },
    })))

  } else if (action.type === 'move') {
    applyMoveLocally(action.element_ids, -action.dx, -action.dy)
    renderAll(); drawSelectionOverlay()
    await postEvent({ type: 'element.move', payload: { element_ids: action.element_ids, dx: -action.dx, dy: -action.dy } })
  }
}

async function redo() {
  if (!S.redoStack.length || !S.boardId) return
  const action = S.redoStack.pop()
  S.undoStack.push(action)

  if (action.type === 'create') {
    const el = S.elements.get(action.snapshot.element_id)
    if (el) { el.deleted = false; el.data = JSON.parse(JSON.stringify(action.snapshot.data)) }
    renderAll()
    await postEvent({ type: 'element.create', payload: { element_id: action.snapshot.element_id, type: action.snapshot.type, z_index: action.snapshot.z_index, data: action.snapshot.data } })

  } else if (action.type === 'delete') {
    for (const snap of action.snapshots) {
      const el = S.elements.get(snap.element_id)
      if (el) el.deleted = true
    }
    renderAll(); drawSelectionOverlay()
    await postEvents(action.snapshots.map(s => ({
      type: 'element.delete',
      payload: { element_id: s.element_id },
    })))

  } else if (action.type === 'move') {
    applyMoveLocally(action.element_ids, action.dx, action.dy)
    renderAll(); drawSelectionOverlay()
    await postEvent({ type: 'element.move', payload: { element_ids: action.element_ids, dx: action.dx, dy: action.dy } })
  }
}

// ─── Board management ─────────────────────────────────────────────────────────
async function loadBoard(idOrSlug) {
  setModalErr('')
  try {
    const wb = await apiFetch('GET', `/whiteboards/${idOrSlug}`)
    S.boardId = wb.id; S.boardTitle = wb.title
    S.lastSeq = 0; S.elements.clear(); S.undoStack = []; S.redoStack = []; S.selected.clear()

    const snap = await apiFetch('GET', `/whiteboards/${wb.id}/snapshot`)
    for (const el of snap.elements) S.elements.set(el.element_id, el)
    S.lastSeq = snap.seq

    renderBg(); renderAll()
    location.hash = wb.slug
    $('board-title').textContent = wb.title
    connectWS(wb.id)
    closeModal()
  } catch (e) {
    setModalErr('Could not open: ' + e.message)
  }
}

async function createBoard() {
  setModalErr('')
  try {
    const wb = await apiFetch('POST', '/whiteboards', { title: 'Untitled Board', visibility: 'link-shared' })
    await loadBoard(wb.id)
  } catch (e) {
    setModalErr('Could not create: ' + e.message)
  }
}

// ─── Fit to screen ────────────────────────────────────────────────────────────
function fitAll() {
  const els = [...S.elements.values()].filter(e => !e.deleted)
  if (!els.length) { S.cam = { x: 0, y: 0, scale: 1 }; renderBg(); renderAll(); updateZoomLbl(); return }

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const el of els) {
    const d = el.data
    if (d.points) for (const [x,y] of d.points) { minX=Math.min(minX,x); maxX=Math.max(maxX,x); minY=Math.min(minY,y); maxY=Math.max(maxY,y) }
    else if ('x' in d && 'w' in d) { minX=Math.min(minX,d.x); maxX=Math.max(maxX,d.x+(d.w||0)); minY=Math.min(minY,d.y); maxY=Math.max(maxY,d.y+(d.h||0)) }
    else if ('x' in d) { minX=Math.min(minX,d.x); maxX=Math.max(maxX,d.x+200); minY=Math.min(minY,d.y); maxY=Math.max(maxY,d.y+50) }
  }
  const pad = 80
  const cw = cvArea.offsetWidth, ch = cvArea.offsetHeight
  const ew = maxX - minX || 100, eh = maxY - minY || 100
  const scale = Math.min((cw - pad*2) / ew, (ch - pad*2) / eh, 4)
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2
  S.cam = { scale, x: cw / 2 - cx * scale, y: ch / 2 - cy * scale }
  renderBg(); renderAll(); updateZoomLbl()
}

// ─── Keyboard ─────────────────────────────────────────────────────────────────
document.addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return
  if (e.key === ' ')        { e.preventDefault(); S.spaceDown = true; overCvs.style.cursor = 'grab'; return }
  if ((e.key === 'Delete' || e.key === 'Backspace') && S.tool === 'select' && S.selected.size) {
    e.preventDefault()
    const toDelete = [...S.selected]
    const snapshots = toDelete.map(snapshotEl).filter(Boolean)
    toDelete.forEach(eid => { const el = S.elements.get(eid); if (el) el.deleted = true })
    pushAction({ type: 'delete', snapshots })
    postEvent({ type: 'element.delete', payload: { element_ids: toDelete } })
    S.selected.clear(); renderAll(); clearOver()
    return
  }
  if (e.ctrlKey || e.metaKey) {
    if (e.key === 'z' && !e.shiftKey) { e.preventDefault(); undo() }
    if (e.key === 'z' &&  e.shiftKey) { e.preventDefault(); redo() }
    if (e.key === 'y')                { e.preventDefault(); redo() }
    if (e.key === 'a') {
      e.preventDefault()
      selectTool('select')
      for (const el of S.elements.values()) if (!el.deleted) S.selected.add(el.element_id)
      drawSelectionOverlay()
    }
    if (e.key === '=' || e.key === '+') { e.preventDefault(); const c = cvArea.offsetWidth/2, d = cvArea.offsetHeight/2; doZoom(1.2, c, d) }
    if (e.key === '-')       { e.preventDefault(); const c = cvArea.offsetWidth/2, d = cvArea.offsetHeight/2; doZoom(1/1.2, c, d) }
    if (e.key === '0')       { e.preventDefault(); fitAll() }
    return
  }
  const t = TOOL_KEYS[e.key.toLowerCase()]
  if (t) selectTool(t)
})
document.addEventListener('keyup', e => {
  if (e.key === ' ') { S.spaceDown = false; overCvs.style.cursor = getCursor() }
})

// ─── Tool selection ───────────────────────────────────────────────────────────
function selectTool(t) {
  if (t !== 'select') { S.selected.clear(); clearOver() }
  S.tool = t
  document.querySelectorAll('.tbtn[data-tool]').forEach(b => b.classList.toggle('active', b.dataset.tool === t))
  overCvs.style.cursor = getCursor()
}

function getCursor() {
  if (S.spaceDown || S.tool === 'pan')    return 'grab'
  if (S.tool === 'text')                  return 'text'
  if (S.tool === 'select')                return 'default'
  if (S.tool === 'eraser')                return 'cell'
  return 'crosshair'
}

// ─── UI helpers ───────────────────────────────────────────────────────────────
function setDot(state) {
  const d = $('conn-dot'); d.className = 'conn-dot ' + state
  d.title = state === 'online' ? 'Connected' : state === 'connecting' ? 'Connecting…' : 'Disconnected'
}

function setColor(c) {
  S.color = c
  $('color-custom').value = c
  document.querySelectorAll('.swatch').forEach(s => s.classList.toggle('active', s.dataset.c === c))
}

function openModal()   { $('modal-bg').classList.add('open') }
function closeModal()  { $('modal-bg').classList.remove('open') }
function setModalErr(msg) { $('modal-err').textContent = msg }

// ─── Canvas resize ────────────────────────────────────────────────────────────
function resizeCvs() {
  const w = cvArea.offsetWidth, h = cvArea.offsetHeight
  for (const c of [bgCvs, mainCvs, overCvs]) { c.width = w; c.height = h }
  renderBg(); renderAll()
}
const ro = new ResizeObserver(resizeCvs)
ro.observe(cvArea)

// ─── Init ─────────────────────────────────────────────────────────────────────
async function init() {
  resizeCvs()

  // Build colour palette
  const pal = $('palette')
  for (const c of PALETTE_COLORS) {
    const sw = document.createElement('div')
    sw.className = 'swatch' + (c === S.color ? ' active' : '')
    sw.style.background = c; sw.dataset.c = c
    sw.addEventListener('click', () => setColor(c))
    pal.appendChild(sw)
  }

  // Tool buttons
  document.querySelectorAll('.tbtn[data-tool]').forEach(b => b.addEventListener('click', () => selectTool(b.dataset.tool)))

  // Props
  const ws = $('w-slider')
  ws.addEventListener('input', () => { S.strokeWidth = +ws.value; $('w-val').textContent = ws.value })
  const os = $('op-slider')
  os.addEventListener('input', () => { S.opacity = +os.value / 100; $('op-val').textContent = os.value + '%' })
  $('color-custom').addEventListener('input', e => setColor(e.target.value))

  // Zoom
  $('btn-zoom-in').addEventListener('click', () => doZoom(1.2, cvArea.offsetWidth/2, cvArea.offsetHeight/2))
  $('btn-zoom-out').addEventListener('click', () => doZoom(1/1.2, cvArea.offsetWidth/2, cvArea.offsetHeight/2))
  $('btn-fit').addEventListener('click', fitAll)
  $('btn-undo').addEventListener('click', undo)
  $('btn-redo').addEventListener('click', redo)

  // Board mgmt
  $('btn-new').addEventListener('click', openModal)
  $('btn-open').addEventListener('click', openModal)
  $('modal-x').addEventListener('click', () => { if (S.boardId) closeModal() })
  $('modal-bg').addEventListener('click', e => { if (e.target === $('modal-bg') && S.boardId) closeModal() })
  $('modal-create').addEventListener('click', createBoard)
  $('modal-open').addEventListener('click', () => { const v = $('modal-input').value.trim(); if (v) loadBoard(v) })
  $('modal-input').addEventListener('keydown', e => { if (e.key === 'Enter') { const v = $('modal-input').value.trim(); if (v) loadBoard(v) } })

  // Auth
  await initAuth()

  // Load board from URL hash
  const hash = location.hash.slice(1)
  if (hash) {
    try { await loadBoard(hash) } catch { openModal() }
  } else {
    openModal()
  }
}

init()
