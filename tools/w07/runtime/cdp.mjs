// W07 runtime lane: a dependency-free Chrome DevTools Protocol driver.
//
// Why hand-rolled: the isolated host serves a real web GUI, and the W07 authorisation requires
// driving it as a *browser* (real input events, real rendering, real screenshots). No Playwright
// package is installed in this workspace, but a Playwright-managed Chromium (151.x) and a system
// Chrome both exist; CDP over a WebSocket is the same protocol Playwright itself speaks, so this
// module is a thin, honest transport rather than a simulator.
//
// Everything here is real: Input.dispatchMouseEvent / Input.insertText go through the browser's
// own input pipeline, Page.captureScreenshot renders the actual page, Runtime.evaluate reads the
// actual DOM.
//
// Library:
//   const cdp = await connect({ port: 9333, chrome: '<chrome.exe>', userDataDir, url })
//   await cdp.eval('document.title')
//   await cdp.clickText('新会话')            // real mouse click on a text node's element
//   await cdp.clickSelector('button[data-x]')
//   await cdp.type('中文')
//   await cdp.shot('01-entry.png')
//   await cdp.close()
//
// CLI (for ad-hoc inspection):
//   node cdp.mjs --url <url> [--shot out.png] [--dump] [--port 9333] [--chrome <exe>]
//                [--steps steps.json]
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const DEFAULT_CHROME = `${process.env.LOCALAPPDATA}\\ms-playwright\\chromium-1234\\chrome-win64\\chrome.exe`

export function defaultChrome() {
  return DEFAULT_CHROME
}

async function fetchJson(url, init) {
  const response = await fetch(url, init)
  if (!response.ok) throw new Error(`${url} -> ${response.status}`)
  return response.json()
}

async function waitForEndpoint(port, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try {
      return await fetchJson(`http://127.0.0.1:${port}/json/version`)
    } catch (error) {
      lastError = error
      await new Promise(done => setTimeout(done, 300))
    }
  }
  throw new Error(`no CDP endpoint on ${port}: ${lastError?.message}`)
}

/** Launch a browser and attach to a fresh page target. */
export async function connect(options = {}) {
  const port = Number(options.port ?? 9333)
  const chrome = options.chrome ?? DEFAULT_CHROME
  const userDataDir = options.userDataDir ?? resolve('.dsh-scratch', 'w07', `chrome-${port}`)
  mkdirSync(userDataDir, { recursive: true })

  const chromeArgs = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,MediaRouter',
    '--window-size=1440,940',
    '--window-position=40,20',
    'about:blank',
  ]
  if (options.headless) chromeArgs.unshift('--headless=new')
  const browser = spawn(chrome, chromeArgs, { detached: false, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: false })
  let stderr = ''
  browser.stderr.on('data', chunk => { stderr += String(chunk) })

  const version = await waitForEndpoint(port)
  const page = await fetchJson(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  const pending = new Map()
  const events = []
  let seq = 0
  await new Promise((done, fail) => {
    ws.addEventListener('open', done, { once: true })
    ws.addEventListener('error', event => fail(new Error(`ws error: ${event?.message ?? 'unknown'}`)), { once: true })
  })
  ws.addEventListener('message', event => {
    const message = JSON.parse(String(event.data))
    if (message.id !== undefined && pending.has(message.id)) {
      const { done, fail } = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) fail(new Error(`${message.error.message} (${message.error.code})`))
      else done(message.result)
      return
    }
    events.push({ at: Date.now(), method: message.method, params: message.params })
  })

  const send = (method, params = {}) => new Promise((done, fail) => {
    seq += 1
    const id = seq
    pending.set(id, { done, fail })
    ws.send(JSON.stringify({ id, method, params }))
    setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); fail(new Error(`CDP timeout: ${method}`)) }
    }, Number(options.commandTimeoutMs ?? 60000))
  })

  await send('Page.enable')
  await send('Runtime.enable')
  await send('Network.enable')
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 940, deviceScaleFactor: 1, mobile: false })

  const shotsDir = options.shotsDir ?? resolve('.dsh-scratch', 'w07', 'shots')
  mkdirSync(shotsDir, { recursive: true })

  const api = {
    port,
    chromeVersion: version.Browser,
    pageId: page.id,
    userDataDir,
    events,
    send,
    stderr: () => stderr,

    async goto(url, { timeoutMs = 45000 } = {}) {
      await send('Page.navigate', { url })
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const state = await api.eval('document.readyState').catch(() => '')
        if (state === 'complete') break
        await new Promise(done => setTimeout(done, 250))
      }
      return api.eval('document.location.href')
    },

    async eval(expression, { awaitPromise = true } = {}) {
      const result = await send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise,
        userGesture: true,
      })
      if (result.exceptionDetails) {
        throw new Error(`eval failed: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`)
      }
      return result.result?.value
    },

    async waitFor(expression, { timeoutMs = 30000, intervalMs = 250, label = expression } = {}) {
      const deadline = Date.now() + timeoutMs
      let last
      while (Date.now() < deadline) {
        try {
          last = await api.eval(expression)
          if (last) return last
        } catch (error) { last = `error: ${error.message}` }
        await new Promise(done => setTimeout(done, intervalMs))
      }
      throw new Error(`waitFor timed out (${label}); last=${JSON.stringify(last)}`)
    },

    /** Real mouse click at the centre of an element found by a DOM expression string. */
    async clickAt(finder, { button = 'left', clickCount = 1 } = {}) {
      const box = await api.eval(`(() => {
        const el = ${finder};
        if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, tag: el.tagName, text: (el.innerText || '').slice(0, 80) };
      })()`)
      if (box === null) throw new Error(`click target not found: ${finder.slice(0, 160)}`)
      const point = { x: Math.round(box.x), y: Math.round(box.y) }
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y })
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button, clickCount })
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button, clickCount })
      return { ...point, tag: box.tag, text: box.text, w: box.w, h: box.h }
    },

    async clickSelector(selector, options = {}) {
      return api.clickAt(`document.querySelector(${JSON.stringify(selector)})`, options)
    },

    /** Click the smallest element whose trimmed innerText equals (or contains) the label. */
    async clickText(label, { exact = false, selector = 'button, a, [role="button"], [role="menuitem"], li, div, span' } = {}) {
      const finder = `(() => {
        const wanted = ${JSON.stringify(label)};
        const candidates = [...document.querySelectorAll(${JSON.stringify(selector)})]
          .filter(el => {
            const text = (el.innerText || '').trim();
            const ok = ${exact ? 'text === wanted' : 'text.includes(wanted)'};
            if (!ok) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          })
          .sort((a, b) => (a.innerText.length - b.innerText.length) || ((a.getBoundingClientRect().width * a.getBoundingClientRect().height) - (b.getBoundingClientRect().width * b.getBoundingClientRect().height)));
        const el = candidates[0];
        if (!el) return null;
        el.click === undefined ? null : null;
        return el;
      })()`
      const box = await api.clickAt(finder)
      return box
    },

    async type(text) {
      await send('Input.insertText', { text })
      return text
    },

    async key(key, modifiers = 0) {
      const codes = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8 }
      const windowsVirtualKeyCode = codes[key] ?? 0
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key, windowsVirtualKeyCode, modifiers, text: key === 'Enter' ? '\r' : undefined })
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key, windowsVirtualKeyCode, modifiers })
    },

    async shot(name) {
      const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
      const path = resolve(shotsDir, name.endsWith('.png') ? name : `${name}.png`)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, Buffer.from(data, 'base64'))
      return path
    },

    async bodyText() {
      return api.eval('document.body.innerText')
    },

    async close() {
      try { ws.close() } catch {}
      try { browser.kill() } catch {}
      return { stderrTail: stderr.split('\n').slice(-5).join('\n') }
    },
  }
  return api
}

// ---------------------------------------------------------------------------------------------
// CLI: node cdp.mjs --url <url> [--shot a.png] [--dump] [--steps file.json]

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('cdp.mjs')) {
  const argv = process.argv.slice(2)
  const arg = (name, fallback) => {
    const at = argv.indexOf(`--${name}`)
    return at === -1 ? fallback : argv[at + 1]
  }
  const flag = name => argv.includes(`--${name}`)
  const url = arg('url')
  if (!url) throw new Error('need --url')
  const driver = await connect({
    port: Number(arg('port', 9333)),
    chrome: arg('chrome', DEFAULT_CHROME),
    userDataDir: arg('profile-dir', resolve('.dsh-scratch', 'w07', 'chrome-cli')),
    shotsDir: arg('shots', resolve('.dsh-scratch', 'w07', 'shots')),
  })
  try {
    await driver.goto(url)
    await new Promise(done => setTimeout(done, Number(arg('settle', 4000))))
    if (flag('shot')) process.stdout.write(`shot: ${await driver.shot(arg('shot'))}\n`)
    if (flag('dump')) process.stdout.write(`url: ${await driver.eval('document.location.href')}\n--- body ---\n${await driver.bodyText()}\n`)
    if (arg('steps')) {
      const steps = JSON.parse((await import('node:fs')).readFileSync(arg('steps'), 'utf8'))
      for (const [index, step] of steps.entries()) {
        process.stdout.write(`step ${index}: ${JSON.stringify(step)}\n`)
        if (step.goto) await driver.goto(step.goto)
        if (step.click) await driver.clickSelector(step.click)
        if (step.text) await driver.clickText(step.text, { exact: step.exact === true })
        if (step.type) await driver.type(step.type)
        if (step.key) await driver.key(step.key)
        if (step.waitFor) await driver.waitFor(step.waitFor, { timeoutMs: step.timeoutMs ?? 30000 })
        if (step.sleep) await new Promise(done => setTimeout(done, step.sleep))
        if (step.eval) process.stdout.write(`  => ${JSON.stringify(await driver.eval(step.eval))}\n`)
        if (step.shot) process.stdout.write(`  shot ${await driver.shot(step.shot)}\n`)
      }
    }
  } finally {
    await driver.close()
  }
}
