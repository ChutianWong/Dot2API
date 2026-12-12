'use strict'

// Each example describes one non-streaming request. Nothing is submitted.
const owner = [
  ['Request', '请求', 'POST /v1/chat/completions',
    'The owner sends one message with model “dot”.', '所有者用模型“dot”发送一条消息。'],
  ['Queue', '入队', 'queued',
    'Dot2API queues the prompt and assigns a job ID.', 'Dot2API 将提示词放入队列，并分配任务 ID。'],
  ['MCP Events', 'MCP 事件', 'job.ready',
    'An MCP event tells Dot which job is ready. It carries only the job ID.', 'MCP 事件通知 Dot 有新任务。事件数据中只有任务 ID。'],
  ['Claim', '领取', 'claim_job',
    'Dot claims the job and receives the prompt and a claim token.', 'Dot 领取任务，取得提示词和领取令牌。'],
  ['Answer', '回答', 'complete_job → 200',
    'Dot submits its answer. Dot2API returns it to the waiting client.', 'Dot 提交回答，Dot2API 将结果返回给等待中的客户端。']
]
const member = [
  ['Request', '请求', 'POST /v1/responses',
    'A member uses model “text”. This route has no access to Dot or private apps.', '成员使用模型“text”。这条路径无法访问 Dot 或私人应用。'],
  ['Route', '路由', 'model: "text"',
    'Dot2API routes the input to an independent local text provider.', 'Dot2API 将输入交给独立的本地文本服务商。'],
  ['Provider', '服务商', 'text',
    'The provider generates a text reply without calling tools.', '服务商生成纯文本回复，不调用工具。'],
  ['Answer', '回答', '200 · output_text',
    'The client receives the provider’s reply. The personal queue stays untouched.', '客户端收到服务商的回复。整个过程不经过个人队列。']
]
const offline = [
  ...member.slice(0, 2),
  ['Closed', '已阻止', '503 · text_unavailable',
    'The provider is offline. The request ends here, with no fallback to Dot or private apps.', '服务商离线，请求到此结束。不会转到 Dot 或私人应用。']
]

const byId = id => document.getElementById(id)
const steps = byId('steps')
const run = byId('run')
const provider = byId('provider')
const language = byId('language')
const staticText = [...document.querySelectorAll('[data-zh]')].map(el => [el, el.textContent])
const labels = [...document.querySelectorAll('[data-label-zh]')].map(el => [el, el.getAttribute('aria-label')])
const reduced = matchMedia('(prefers-reduced-motion: reduce)')
let zh = false
let personal = true
let online = true
let index = 0
let playing = false
let frame = 0
const route = () => personal ? owner : online ? member : offline
const local = (en, cn) => zh ? cn : en

// A projected ribbon of dots, drawn once per layout or route. Only the line
// and its travelling point need repainting during playback.
const wave = byId('wave')
const ctx = wave.getContext('2d')
const mesh = document.createElement('canvas')
const ink = '#1b1c19'
const accent = '#eb4d28'
let width, height, scale
const pathY = t => .5 - (personal ? .18 * Math.sin(2 * Math.PI * t) : .16 * Math.sin(Math.PI * t))
const xAt = t => width * (.5 + (t - .5) * (1 - 1 / route().length))

function drawRibbon() {
  const bounds = wave.getBoundingClientRect()
  width = bounds.width
  height = bounds.height
  scale = Math.min(3, window.devicePixelRatio || 1)
  wave.width = mesh.width = Math.round(width * scale)
  wave.height = mesh.height = Math.round(height * scale)
  const brush = mesh.getContext('2d')
  brush.scale(scale, scale)
  const rows = Math.round(Math.min(width / 30, 22))
  const columns = Math.round(width / 5)
  for (let col = 0; col <= columns; col++) {
    const u = col / columns
    const t = (u - .5) / (1 - 1 / route().length) + .5
    const theta = t * Math.PI * (personal ? 2 : 1)
    const envelope = Math.pow(Math.sin(Math.PI * u), .55)
    const twist = Math.sin(theta + (personal ? .29 : .65))
    for (let row = -rows; row <= rows; row++) {
      const v = row / rows
      const depth = Math.cos(theta) * v
      const x = width * u + height * .085 * envelope * depth
      const spread = .315 * twist * v + .115 * Math.cos(theta) * (1 - v * v)
      const y = height * (pathY(t) + envelope * spread)
      const radius = (.55 + .88 * envelope + depth * .35) * Math.min(1, width / 475)
      brush.fillStyle = (personal ? v > .34 : v < -.32) ? accent : ink
      brush.globalAlpha = (.59 + .28 * depth + .12 * Math.abs(v)) * Math.min(1, envelope * 2)
      brush.beginPath()
      brush.arc(x, y, radius, 0, 2 * Math.PI)
      brush.fill()
    }
  }
  paint(index)
}

function paint(position) {
  ctx.setTransform(scale, 0, 0, scale, 0, 0)
  ctx.clearRect(0, 0, width, height)
  ctx.drawImage(mesh, 0, 0, width, height)
  const progress = position / (route().length - 1)
  function line(end, color, size) {
    ctx.beginPath()
    for (let i = 0; i <= 160; i++) {
      const t = end * i / 160
      ctx.lineTo(xAt(t), pathY(t) * height)
    }
    ctx.strokeStyle = color
    ctx.lineWidth = size
    ctx.stroke()
  }
  line(1, '#f9f8f4', 4)
  line(1, ink, 1)
  line(progress, accent, 2)
  if (!Number.isInteger(position)) {
    ctx.fillStyle = accent
    ctx.beginPath()
    ctx.arc(xAt(progress), pathY(progress) * height, 5, 0, 2 * Math.PI)
    ctx.fill()
  }
}

function showStep() {
  const phases = route()
  const phase = phases[index]
  const last = index === phases.length - 1
  for (const [i, button] of [...steps.children].entries()) {
    button.classList.toggle('passed', i < index)
    if (i === index) button.setAttribute('aria-current', 'step')
    else button.removeAttribute('aria-current')
  }
  run.querySelector('use').setAttribute('href', playing ? '#pause' : last ? '#again' : '#play')
  run.querySelector('span').textContent = playing ? local('Pause', '暂停')
    : last ? local('Replay', '重播') : index ? local('Resume', '继续') : local('Run demo', '运行演示')
  byId('counter').textContent = '0' + (index + 1) + ' / 0' + phases.length
  byId('operation').textContent = phase[2]
  byId('description').textContent = phase[zh ? 4 : 3]
  paint(index)
}

function jump(to) {
  cancelAnimationFrame(frame)
  playing = false
  index = to
  showStep()
}

function buildRoute() {
  const phases = route()
  byId('personal').setAttribute('aria-pressed', personal)
  byId('member').setAttribute('aria-pressed', !personal)
  provider.hidden = personal
  provider.setAttribute('aria-checked', online)
  provider.firstElementChild.textContent = online ? local('Provider online', '服务商在线') : local('Provider offline', '服务商离线')
  steps.replaceChildren()
  phases.forEach((phase, i) => {
    const button = document.createElement('button')
    const station = document.createElement('span')
    const label = document.createElement('span')
    button.type = 'button'
    station.className = 'station'
    station.style.setProperty('--level', (pathY(i / (phases.length - 1)) * 44) + 'cqw')
    label.className = 'step-label'
    label.textContent = phase[zh ? 1 : 0]
    button.append(station, label)
    if (phases === offline && i === phases.length - 1) button.className = 'closed'
    button.addEventListener('click', () => jump(i))
    steps.append(button)
  })
  drawRibbon()
  showStep()
}

function chooseRoute(isPersonal) {
  if (personal === isPersonal) return
  cancelAnimationFrame(frame)
  playing = false
  personal = isPersonal
  index = 0
  buildRoute()
}

byId('personal').addEventListener('click', () => chooseRoute(true))
byId('member').addEventListener('click', () => chooseRoute(false))
provider.addEventListener('click', () => {
  cancelAnimationFrame(frame)
  playing = false
  online = !online
  index = online ? 0 : offline.length - 1
  buildRoute()
})
steps.addEventListener('keydown', event => {
  const from = [...steps.children].indexOf(event.target)
  const end = route().length - 1
  const keys = { ArrowRight: Math.min(from + 1, end), ArrowLeft: Math.max(from - 1, 0), Home: 0, End: end }
  if (!Object.hasOwn(keys, event.key)) return
  event.preventDefault()
  jump(keys[event.key])
  steps.children[index].focus()
})
run.addEventListener('click', () => {
  if (playing) return jump(index)
  if (index === route().length - 1) index = 0
  playing = true
  showStep()
  let start = performance.now()
  function tick(now) {
    const elapsed = now - start
    if (elapsed >= 2600) {
      start = now
      index++
      if (index === route().length - 1) return jump(index)
      showStep()
    } else if (elapsed > 1950 && !reduced.matches) {
      const t = (elapsed - 1950) / 650
      paint(index + t * t * (3 - 2 * t))
    }
    frame = requestAnimationFrame(tick)
  }
  frame = requestAnimationFrame(tick)
})
document.addEventListener('visibilitychange', () => {
  if (document.hidden && playing) jump(index)
})

language.addEventListener('click', () => {
  zh = !zh
  document.documentElement.lang = zh ? 'zh-Hans' : 'en'
  document.title = local('Dot2API — Turn your ChatGPT Dot into an API', 'Dot2API — 把你的 ChatGPT Dot 变成 API')
  language.lang = zh ? 'en' : 'zh-Hans'
  language.setAttribute('aria-label', local('切换到中文', 'Switch to English'))
  language.querySelector('span').textContent = local('中文', 'English')
  for (const [el, en] of staticText) el.textContent = local(en, el.dataset.zh)
  for (const [el, en] of labels) el.setAttribute('aria-label', local(en, el.dataset.labelZh))
  buildRoute()
})

const copy = byId('copy-command')
const commands = byId('commands')
let resetCopy
copy.addEventListener('click', async () => {
  let copied = false
  try {
    await navigator.clipboard.writeText(commands.textContent)
    copied = true
  } catch {
    const selection = window.getSelection()
    selection.selectAllChildren(commands)
    const plainText = event => {
      event.clipboardData.setData('text/plain', commands.textContent)
      event.preventDefault()
    }
    document.addEventListener('copy', plainText)
    try { copied = document.execCommand('copy') } catch { /* Leave the commands selected. */ }
    document.removeEventListener('copy', plainText)
    if (copied) selection.removeAllRanges()
  }
  clearTimeout(resetCopy)
  copy.querySelector('use').setAttribute('href', copied ? '#check' : '#copy')
  copy.querySelector('span').textContent = copied ? local('Copied', '已复制') : local('Copy selection manually', '请手动复制选中内容')
  resetCopy = setTimeout(() => {
    copy.querySelector('use').setAttribute('href', '#copy')
    copy.querySelector('span').textContent = local('Copy', '复制')
  }, 2600)
})

buildRoute()
new ResizeObserver(drawRibbon).observe(wave)
