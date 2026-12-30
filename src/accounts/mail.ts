/** The mails accounts sends (a code, an invite, an export), and a sender for any service that speaks Resend's `POST /emails`. */

export type AccountMail = { to: string; subject: string; text: string; html: string }
export type SendMail = (mail: AccountMail) => Promise<void>

const escape = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)
const mailOf = (to: string, subject: string, lines: string[], big?: string): AccountMail => ({
  to, subject,
  text: [...lines.slice(0, 1), ...(big ? [big] : []), ...lines.slice(1)].join('\n\n'),
  html: `<div style="font:16px/1.5 system-ui,sans-serif;max-width:32rem">${lines.slice(0, 1).map((line) => `<p>${escape(line)}</p>`).join('')}${big ? `<p style="font-size:${big.startsWith('http') ? 16 : 28}px;word-break:break-all">${big.startsWith('http') ? `<a href="${escape(big)}">${escape(big)}</a>` : `<b style="letter-spacing:.2em">${escape(big)}</b>`}</p>` : ''}${lines.slice(1).map((line) => `<p>${escape(line)}</p>`).join('')}</div>`,
})
/** A name someone typed, made safe for a subject line: one line, not long. */
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 60)

export const codeMail = (app: string, to: string, code: string) => mailOf(to, `${code} is your ${oneLine(app)} code`, [`Type this code to sign in to ${app}. It works for 10 minutes.`, 'If you did not ask for it, ignore this mail. Nobody at the app will ever ask you for a code.'], code)
export const inviteMail = (app: string, to: string, by: string, workspace: string, url: string) => mailOf(to, `Join ${oneLine(workspace)} on ${oneLine(app)}`, [`${by} invited you to ${workspace} on ${app}. Sign in with this address to join:`, 'The invite works for 7 days. If you don’t know who sent it, ignore this mail.'], url)
export const exportMail = (app: string, to: string, url: string) => mailOf(to, `Your ${oneLine(app)} data is ready`, [`Your copy of what ${app} holds about you is ready. Sign in to download it:`, 'The file is removed after 7 days. If you did not ask for it, sign out your other devices in your account.'], url)

/**
 * resendMail sends through Resend, or any service with its API: `url` is what stands before
 * `/emails`.
 *
 * @example
 * createAccounts({ …, sendMail: resendMail({ key: env.MAIL_KEY, from: 'Notes <hello@notes.example>', url: env.MAIL_URL }) })
 */
export const resendMail = ({ key, from, url = 'https://api.resend.com', fetchImpl = fetch }: { key: string; from: string; url?: string; fetchImpl?: typeof fetch }): SendMail => async (mail) => {
  const answer = await fetchImpl(`${url.replace(/\/$/, '')}/emails`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ from, ...mail, to: [mail.to] }), signal: AbortSignal.timeout(10_000) })
  // The body may repeat the address: only the status is said
  if (!answer.ok) throw new Error(`The mail service answered ${answer.status}`)
}

/** Prints a mail's text where the app runs, for signing in on your own computer. */
export const printMail: SendMail = async ({ to, subject, text }) => console.log(`\n── mail to ${to}: ${subject}\n${text}\n──`)
