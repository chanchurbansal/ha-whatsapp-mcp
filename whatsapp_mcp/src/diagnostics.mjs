import { randomUUID } from 'node:crypto'

const transientCodes = new Set([
  'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'EAI_AGAIN',
  'ENETUNREACH', 'ENOTFOUND', 'EPIPE', 'ETIMEDOUT', 'ERR_SOCKET_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'SQLITE_BUSY', 'SQLITE_LOCKED',
])
const permanentCodes = new Set([
  'EACCES', 'EINVAL', 'ENOENT', 'ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND',
  'SQLITE_CORRUPT', 'SQLITE_CONSTRAINT', 'SQLITE_MISMATCH', 'SQLITE_NOTADB',
])

export class DependencyError extends Error {
  constructor(message, { dependency, operation, code, status, retryable, publicMessage, cause } = {}) {
    super(message, { cause })
    this.name = 'DependencyError'
    if (dependency) this.dependency = dependency
    if (operation) this.operation = operation
    if (code) this.code = code
    if (status !== undefined) this.status = status
    if (retryable !== undefined) this.retryable = retryable
    if (publicMessage) this.publicMessage = publicMessage
  }
}

export function requestId() {
  return randomUUID()
}

export function routeName(path) {
  if (path.startsWith('/oauth/whatsapp/')) return 'oauth'
  if (path.startsWith('/api/webhook/')) return 'webhook'
  if (path.startsWith('/mcp/whatsapp/')) return 'mcp'
  if (path.startsWith('/api/accounts')) return 'admin'
  return 'other'
}

export function logEvent(logger, event, fields, level = 'info') {
  logger[level]?.(JSON.stringify({ timestamp: new Date().toISOString(), event, ...fields }))
}

function redact(value) {
  return String(value ?? '')
    .replace(/https?:\/\/[^\s)"']+/gi, '[url]')
    .replace(/[\d:-]+@(?:c\.us|g\.us|lid|s\.whatsapp\.net)/gi, '[chat]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
    .replace(/(["']?(?:access_token|refresh_token|id_token|token|code|state|verifier|authorization|password|secret)["']?\s*:\s*["']?)[^\s,"'}]+/gi, '$1[redacted]')
    .replace(/((?:access|refresh|id)_token|token|code|state|verifier|authorization|password|secret)(\s*[=:]\s*)[^\s&,;"']+/gi, '$1$2[redacted]')
    .replace(/\b[A-Za-z0-9_-]{43}\b/g, '[redacted]')
    .replace(/\+?\d{8,}/g, '[number]')
    .slice(0, 5000)
}

function diagnosticText(value, limit = 500) {
  return redact(String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ')).slice(0, limit)
}

export function classifyError(error) {
  const chain = []
  for (let current = error; current && !chain.includes(current); current = current.cause) chain.push(current)
  const status = chain.map(item => Number(item.status ?? item.statusCode)).find(Number.isFinite)
  const code = chain.map(item => item.code).find(value => typeof value === 'string')
  const explicit = chain.find(item => typeof item.retryable === 'boolean')?.retryable
  const timedOut = chain.some(item => item.name === 'TimeoutError' || /timed? ?out|timeout/i.test(String(item.message ?? '')))
  const sqliteCode = chain.map(item => Number(item.errcode)).find(Number.isInteger)
  const sqliteClass = sqliteCode === undefined ? undefined : sqliteCode & 0xff
  const permanentSqlite = sqliteClass !== undefined && [11, 19, 20, 26].includes(sqliteClass)
  const retryable = explicit ?? (status !== undefined
    ? status === 408 || status === 425 || status === 429 || status >= 500
    : (timedOut || chain.some(item => transientCodes.has(item.code)) || sqliteClass === 5 || sqliteClass === 6)
      && !chain.some(item => permanentCodes.has(item.code)) && !permanentSqlite)
  return { name: error?.name ?? 'Error', code, status, retryable,
    ...(sqliteCode === undefined ? {} : { sqlite_code: sqliteCode }) }
}

export function publicErrorMessage(error, fallback = 'The operation failed. Try again, and check the app logs if it continues.') {
  if (typeof error?.publicMessage === 'string') return error.publicMessage
  if (classifyError(error).retryable) return 'A temporary service problem prevented the operation. Try again shortly.'
  return fallback
}

export function logFailure(logger, operation, error, context = {}, level = 'error') {
  const facts = classifyError(error)
  const record = {
    event: 'operation_failed', timestamp: new Date().toISOString(),
    operation,
    ...(context.requestId ? { request_id: context.requestId } : {}),
    ...(context.account ? { account: context.account } : {}),
    ...(context.method ? { method: context.method } : {}),
    ...(context.path ? { route: routeName(context.path) } : {}),
    ...(context.phase ? { phase: context.phase } : {}),
    ...(error?.operation ? { dependency_operation: error.operation } : {}),
    ...facts,
    ...(error?.dependency ? { dependency: error.dependency } : {}),
    ...(error?.message ? { message: diagnosticText(error.message) } : {}),
    ...(error?.stack ? { frames: error.stack.split('\n').slice(1).filter(line => /^\s+at\s/.test(line))
      .slice(0, 2).map(line => diagnosticText(line, 300)) } : {}),
    ...(error?.cause ? { causes: errorChain(error.cause) } : {}),
  }
  const write = logger?.[level] ?? logger?.error
  if (typeof write === 'function') write.call(logger, JSON.stringify(record))
  return facts
}

function errorChain(error) {
  const chain = []
  const seen = new Set()
  for (let current = error; current && !seen.has(current) && chain.length < 5; current = current.cause) {
    seen.add(current)
    chain.push({ name: current.name ?? 'Error', ...(current.code ? { code: current.code } : {}),
      ...(Number.isInteger(current.errcode) ? { sqlite_code: current.errcode } : {}),
      ...(Number.isInteger(current.status) ? { status: current.status } : {}),
      ...(current.message ? { message: diagnosticText(current.message, 300) } : {}) })
  }
  return chain
}

export function retryDelay(attempt, { baseMs = 1000, maxMs = 60_000, jitter = 0.2 } = {}) {
  const ceiling = Math.min(maxMs, baseMs * (2 ** Math.max(0, attempt - 1)))
  return Math.max(1, Math.round(ceiling * (1 - jitter + Math.random() * jitter * 2)))
}

export async function retryTransient(operation, action, { attempts = 3, delay = retryDelay, onRetry } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await action()
    } catch (error) {
      const facts = classifyError(error)
      if (!facts.retryable || attempt >= attempts) throw error
      const waitMs = delay(attempt)
      onRetry?.({ attempt, waitMs, error })
      await new Promise(resolve => setTimeout(resolve, waitMs))
    }
  }
}
