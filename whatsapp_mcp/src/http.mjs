import { RequestError } from './accounts.mjs'
import { logFailure } from './diagnostics.mjs'

export function json(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  })
  res.end(body === undefined ? undefined : JSON.stringify(body))
}

export async function readJson(req, limit) {
  if (!/^application\/json(?:\s*;|\s*$)/i.test(req.headers['content-type'] ?? '')) {
    throw new RequestError(415, 'Content-Type must be application/json')
  }
  if (Number(req.headers['content-length']) > limit) {
    throw new RequestError(413, 'Request body exceeds the size limit')
  }

  let length = 0
  const chunks = []
  // Leave the socket writable so the caller can send an error response for an oversized request.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length
    if (length > limit) throw new RequestError(413, 'Request body exceeds the size limit')
    chunks.push(chunk)
  }

  try {
    return JSON.parse(Buffer.concat(chunks, length).toString('utf8'))
  } catch {
    throw new RequestError(400, 'Invalid JSON body')
  }
}

export function objectBody(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new RequestError(400, 'Request body must be an object')
  }
  return value
}

export function onError(res, error, logger, context = {}) {
  if (res.headersSent) {
    logFailure(logger, 'http.response', error, context)
    res.end()
    return
  }
  if (error instanceof RequestError && error.status < 500) {
    const headers = error.status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}
    if (error.status === 413) headers.Connection = 'close'
    return json(res, error.status, { error: error.message }, headers)
  }
  logFailure(logger, 'http.request', error, context)
  return json(res, error instanceof RequestError ? error.status : 500, {
    error: error instanceof RequestError ? error.message : 'Internal server error',
    ...(context.requestId ? { request_id: context.requestId } : {}),
  })
}
