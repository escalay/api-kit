/**
 * The pages accounts serves itself, so an app can sign people in (and let them connect an AI app or a command line)
 * before it has a screen of its own: sign in, join a workspace, and the end of an export's link. No script; every value
 * escaped; never stored, indexed or framed.
 */
import type { Context } from 'hono'
import type { AgentBrand } from '../core/discovery.js'
import { originOf } from '../core/hal.js'

export const escape = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)

const STYLE = `:root{color-scheme:light dark;--bg:#fafaf9;--fg:#111;--muted:#ececeb;--mfg:#5f5f5f}@media(prefers-color-scheme:dark){:root{--bg:#0b0b0b;--fg:#f2f2f2;--muted:#1c1c1c;--mfg:#a3a3a3}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 Inter,ui-sans-serif,system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;padding:16px}
main{max-width:26rem;width:100%;background:var(--muted);border-radius:12px;padding:28px}h1{font-size:22px;font-weight:600;letter-spacing:-.01em;margin:0 0 8px;overflow-wrap:anywhere}p{color:var(--mfg);margin:0 0 16px;overflow-wrap:anywhere}
form{display:grid;gap:10px;margin:0 0 10px}label{display:grid;gap:6px;font-size:14px}button,input{font:inherit;border-radius:8px;border:0;padding:12px 16px;min-height:44px;width:100%}button{background:var(--fg);color:var(--bg);cursor:pointer}
input{background:var(--bg);color:var(--fg);box-shadow:inset 0 0 0 1px var(--mfg);font-size:16px}input.code{letter-spacing:.4em;text-align:center;font-variant-numeric:tabular-nums}button.quiet{background:transparent;color:var(--fg);box-shadow:inset 0 0 0 1px var(--mfg)}
:focus-visible{outline:3px solid var(--mfg);outline-offset:2px}.note{font-size:14px}.wrong{color:var(--fg);border-left:3px solid #d33;padding-left:10px}a{color:inherit}`

export type PageStatus = 200 | 400 | 401 | 403 | 404 | 410 | 429

export const createPages = ({ name, brand, terms, minimumAge }: { name: string; brand?: AgentBrand; terms?: { url: string; privacyUrl?: string }; minimumAge?: number }) => {
  const send = (c: Context, title: string, body: string, status: PageStatus = 200) => {
    const accent = brand?.accent && /^#[0-9a-f]{6}$/i.test(brand.accent) ? `button:not(.quiet){background:${brand.accent};color:#fff}` : ''
    const mark = brand ? `<header style="display:flex;align-items:center;gap:10px;margin:0 0 20px"><img src="/icon.svg" alt="" width="32" height="32"><span>${escape(brand.title)}</span></header>` : ''
    return c.html(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="same-origin"><title>${escape(title)}</title>${brand ? brand.headTags(originOf(c)) : ''}<style>${STYLE}${accent}</style></head><body><main>${mark}${body}</main></body></html>`, status, {
      // no-transform: Cloudflare would put “[email protected]” where a page shows an address
      'cache-control': 'no-store, no-transform', 'x-robots-tag': 'noindex', 'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self' https://accounts.google.com https://appleid.apple.com; frame-ancestors 'none'; base-uri 'none'",
    })
  }
  const wrong = (note?: string) => (note ? `<p class="wrong" role="alert">${escape(note)}</p>` : '')
  const back = (to: string) => `<input type="hidden" name="return_to" value="${escape(to)}">`
  const agree = terms || minimumAge
    ? `<p class="note">By continuing you${terms ? ` accept the <a href="${escape(terms.url)}">terms</a>${terms.privacyUrl ? ` and <a href="${escape(terms.privacyUrl)}">privacy policy</a>` : ''}` : ''}${terms && minimumAge ? ' and' : ''}${minimumAge ? ` confirm you are at least ${minimumAge}` : ''}.</p>`
    : ''
  return {
    send,
    email: (c: Context, { returnTo, providers, note, email = '' }: { returnTo: string; providers: ('apple' | 'google')[]; note?: string; email?: string }, status?: PageStatus) =>
      send(c, `Sign in to ${name}`, `<h1>Sign in to ${escape(name)}</h1><p>We’ll mail you a code. New here? The same code makes your account.</p>${wrong(note)}
<form method="post" action="/sign-in">${back(returnTo)}<label>Email address<input name="email" type="email" autocomplete="email" required maxlength="254" value="${escape(email)}" autofocus></label><button>Email me a code</button></form>
${providers.map((one) => `<form method="post" action="/sign-in/${one}">${back(returnTo)}<button class="quiet">Continue with ${one === 'apple' ? 'Apple' : 'Google'}</button></form>`).join('')}${agree}`, status),
    code: (c: Context, { returnTo, email, note }: { returnTo: string; email: string; note?: string }, status?: PageStatus) =>
      send(c, 'Type your code', `<h1>Check your mail</h1><p>If ${escape(email)} can sign in, a six-digit code is on its way. It works for 10 minutes.</p>${wrong(note)}
<form method="post" action="/sign-in/code">${back(returnTo)}<input type="hidden" name="email" value="${escape(email)}"><label>Code<input class="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" required autofocus></label><button>Sign in</button></form>
<form method="post" action="/sign-in">${back(returnTo)}<input type="hidden" name="email" value="${escape(email)}"><button class="quiet">Send another code</button></form><p class="note"><a href="/sign-in?return_to=${escape(encodeURIComponent(returnTo))}">Use another address</a></p>`, status),
    join: (c: Context, { code, workspace, email }: { code: string; workspace: string; email: string }) =>
      send(c, `Join ${workspace}`, `<h1>Join ${escape(workspace)}?</h1><p>You are signed in to ${escape(name)} as ${escape(email)}. Its people will see your name and address.</p><form method="post" action="/join"><input type="hidden" name="code" value="${escape(code)}"><button>Join</button></form>`),
    say: (c: Context, title: string, text: string, status: PageStatus, extra = '') => send(c, title, `<h1>${escape(title)}</h1><p>${escape(text)}</p>${extra}`, status),
  }
}

export type Pages = ReturnType<typeof createPages>
