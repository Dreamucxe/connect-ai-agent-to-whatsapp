'use strict'

/**
 * Real picture fetching: finds an existing, relevant picture from the open
 * web or a shared link instead of making one up.
 *
 * Sources: Wikimedia Commons, Wikipedia (lead and article images), Openverse,
 * and Open Graph / Twitter Card / JSON-LD / article images from a linked page.
 * Every download is checked (public http(s) URL, type, size), converted to a
 * JPEG with sharp and returned with a short attribution caption.
 */

const MAX_HTML_BYTES = 600_000
const MAX_REDIRECTS = 4
const MAX_ATTEMPTS = 9

const STOPWORDS = new Set([
  'about', 'above', 'after', 'again', 'against', 'almost', 'along', 'already',
  'also', 'although', 'always', 'among', 'another', 'anything', 'around',
  'because', 'become', 'becomes', 'before', 'being', 'below', 'between', 'both',
  'cannot', 'could', 'does', 'doing', 'done', 'down', 'during', 'each', 'either',
  'else', 'enough', 'even', 'ever', 'every', 'everything', 'from', 'give',
  'goes', 'going', 'have', 'having', 'here', 'into', 'itself', 'just', 'keep',
  'like', 'made', 'make', 'makes', 'many', 'more', 'most', 'much', 'must',
  'need', 'only', 'other', 'others', 'over', 'please', 'quite', 'rather',
  'really', 'same', 'send', 'show', 'some', 'something', 'still', 'such',
  'take', 'than', 'that', 'their', 'them', 'then', 'there', 'these', 'they',
  'thing', 'things', 'this', 'those', 'through', 'under', 'until', 'very',
  'want', 'well', 'were', 'what', 'when', 'where', 'which', 'while', 'with',
  'without', 'would', 'your', 'yours', 'picture', 'pictures', 'photo', 'photos',
  'image', 'images', 'pic', 'pics', 'diagram', 'diagrams', 'illustration',
  'illustrations', 'get', 'fetch', 'find', 'grab', 'bring', 'pull', 'search',
  'looking', 'look', 'actual', 'real', 'explain', 'explains', 'explaining',
  'explanation', 'simply', 'simple', 'describe', 'describes', 'illustrate',
  'breaks', 'break', 'basically', 'concept', 'overview', 'tell', 'understand',
  'page', 'pages', 'link', 'links', 'article', 'articles', 'website', 'site',
  'url', 'source', 'sources', 'posted', 'shared', 'following', 'above',
  'the', 'and', 'for', 'are', 'was', 'were', 'with', 'has', 'have', 'had',
  'not', 'but', 'you', 'we', 'she', 'he', 'him', 'her', 'his', 'its', 'our',
  'onto', 'upon', 'is', 'am', 'be', 'been', 'do', 'did', 'can', 'will',
  'should', 'may', 'might', 'shall', 'of', 'to', 'in', 'on', 'at', 'by',
])

const LICENSE_NAMES = {
  cc0: 'CC0',
  pdm: 'Public domain',
  'public domain': 'Public domain',
  publicdomain: 'Public domain',
  by: 'CC BY',
  'by-sa': 'CC BY-SA',
  'by-nc': 'CC BY-NC',
  'by-nc-sa': 'CC BY-NC-SA',
  'by-nd': 'CC BY-ND',
  'by-nc-nd': 'CC BY-NC-ND',
}

const SOURCE_NAMES = {
  flickr: 'Flickr',
  wikimedia: 'Wikimedia Commons',
  'wikimedia commons': 'Wikimedia Commons',
  stocksnap: 'StockSnap',
  nasa: 'NASA',
  smithsonian: 'Smithsonian',
  rawpixel: 'Rawpixel',
  deviantart: 'DeviantArt',
  wordpress: 'WordPress',
  nappy: 'Nappy',
}

const REQUEST_PREFIXES = [
  /^(?:please\s+)?(?:can\s+you\s+|could\s+you\s+|would\s+you\s+|will\s+you\s+)?(?:get|fetch|find|send|show|give|grab|bring|pull|search(?:\s+for)?)\s+(?:me\s+|us\s+)?(?:a\s+|an\s+|the\s+)?(?:real\s+|actual\s+|good\s+)?(?:picture|photo|image|pic|diagram|illustration)s?(?![a-z0-9])\s*(?:of|showing|for|from|about)?\s*/i,
  /^(?:i\s+(?:want|need|would\s+like|'d\s+like)\s+)?(?:a\s+|an\s+|the\s+)?(?:real\s+|actual\s+)?(?:picture|photo|image|pic|diagram|illustration)s?(?![a-z0-9])\s*(?:of|showing|for|from|about)?\s*/i,
  /^(?:picture|photo|image|pic|diagram|illustration)s?(?![a-z0-9])\s*(?:of|showing|for|from|about)?\s*/i,
]

const REQUEST_PHRASES = [
  /\b(?:please\s+)?(?:can\s+you\s+|could\s+you\s+|would\s+you\s+|will\s+you\s+)?(?:get|fetch|find|send|show|give|grab|bring|pull|search(?:\s+for)?)\s+(?:me\s+|us\s+)?(?:a\s+|an\s+|the\s+)?(?:real\s+|actual\s+|good\s+)?(?:picture|photo|image|pic|diagram|illustration)s?\s*(?:of|showing|for|from|about)?(?:\s+(?:this|that|it|these|those|here|above|below))?(?=\s|$|[?.!,])/gi,
  /\b(?:i\s+(?:want|need|would\s+like|'d\s+like)\s+)?(?:a\s+|an\s+|the\s+)?(?:real\s+|actual\s+)?(?:picture|photo|image|pic|diagram|illustration)s?\s+(?:of|showing|for|from|about)\s+(?:this|that|it|these|those|here)?(?=\s|$|[?.!,])/gi,
  /\b(?:picture|photo|image|pic)\s+from\s+(?:this|that|it)(?=\s|$|[?.!,])/gi,
]

function settingsFrom(config = {}) {
  const raw = (config && config.imageFetch) || {}
  return {
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : true,
    timeoutMs: clampInt(raw.timeoutMs, 12_000, 2_000, 30_000),
    maxBytes: clampInt(raw.maxBytes, 15 * 1024 * 1024, 100_000, 25 * 1024 * 1024),
    maxSide: clampInt(raw.maxSide, 1600, 512, 2400),
    openverseToken: String(raw.openverseToken || '').trim(),
    userAgent: String(raw.userAgent || 'connect-ai-agent-to-whatsapp/1.0').trim(),
  }
}

function clampInt(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return fallback
  return Math.max(min, Math.min(Math.round(number), max))
}

function decodeEntities(value) {
  return String(value || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16)
      return Number.isFinite(code) ? String.fromCharCode(code) : ''
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec)
      return Number.isFinite(code) ? String.fromCharCode(code) : ''
    })
}

function cleanText(value, max = 0) {
  const text = decodeEntities(String(value || ''))
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return max > 0 ? text.slice(0, max) : text
}

function headerOf(res, name) {
  try {
    if (res && res.headers && typeof res.headers.get === 'function') {
      const value = res.headers.get(name)
      if (value !== null && value !== undefined) return String(value)
    }
    if (res && res.headers && typeof res.headers === 'object') {
      const key = Object.keys(res.headers).find((item) => item.toLowerCase() === name.toLowerCase())
      if (key && res.headers[key] !== undefined && res.headers[key] !== null) return String(res.headers[key])
    }
  } catch (_) {}
  return ''
}

function hostOf(rawUrl) {
  try {
    return new URL(String(rawUrl || '')).hostname.replace(/^www\./i, '')
  } catch (_) {
    return ''
  }
}

/** Public http(s) URLs only; localhost, private ranges, credentials are rejected. */
function safeUrl(raw) {
  let parsed
  try {
    parsed = new URL(String(raw || '').trim())
  } catch (_) {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (parsed.username || parsed.password) return null
  const host = parsed.hostname.toLowerCase()
  if (!host) return null
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || host === '0.0.0.0'
    || host === '::1'
    || host === '[::1]'
    || /^127\./.test(host)
    || /^10\./.test(host)
    || /^192\.168\./.test(host)
    || /^169\.254\./.test(host)
    || /^(fc|fd|fe8|fe9|fea|feb)/i.test(host)
  ) {
    return null
  }
  const private172 = host.match(/^172\.(\d+)\./)
  if (private172 && Number(private172[1]) >= 16 && Number(private172[1]) <= 31) return null
  return parsed.toString()
}

function normalizeUrl(raw) {
  let value = String(raw || '').trim()
  if (!value) return ''
  if (!/^https?:\/\//i.test(value)) {
    if (/^[\w.-]+\.[a-z]{2,}(?:[/:?#].*)?$/i.test(value)) value = `https://${value}`
    else return ''
  }
  return safeUrl(value) || ''
}

function extractUrls(text) {
  const out = []
  const re = /https?:\/\/[^\s<>"'`]+/gi
  let match
  while ((match = re.exec(String(text || '')))) {
    let value = match[0].replace(/[),.;:!?]+$/g, '')
    try {
      value = new URL(value).toString()
    } catch (_) {
      continue
    }
    if (!out.includes(value)) out.push(value)
  }
  return out
}

async function fetchWithRedirects(rawUrl, { fetchImpl = fetch, headers = {}, timeout = 12_000, userAgent } = {}) {
  let current = safeUrl(rawUrl)
  if (!current) throw new Error('that link cannot be opened')
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const res = await fetchImpl(current, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent': userAgent || 'connect-ai-agent-to-whatsapp/1.0',
        'Accept-Language': 'en-US,en;q=0.9',
        ...headers,
      },
      signal: AbortSignal.timeout(timeout),
    })
    const status = Number(res && res.status) || 200
    if ([301, 302, 303, 307, 308].includes(status)) {
      const location = headerOf(res, 'location')
      if (!location) throw new Error(`redirect without location (${status})`)
      let next = ''
      try {
        next = new URL(location, current).toString()
      } catch (_) {
        throw new Error('bad redirect target')
      }
      current = safeUrl(next)
      if (!current) throw new Error('redirect target is not a public link')
      continue
    }
    return { res, url: (res && res.url) || current }
  }
  throw new Error('too many redirects')
}

async function readBufferLimited(res, limit) {
  const declared = Number(headerOf(res, 'content-length') || 0)
  if (declared && declared > limit) throw new Error('image file is too large')
  if (res && res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    const chunks = []
    let total = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.length
      if (total > limit) {
        try { await reader.cancel() } catch (_) {}
        throw new Error('image file is too large')
      }
      chunks.push(Buffer.from(value))
    }
    return Buffer.concat(chunks)
  }
  const buffer = Buffer.from(await res.arrayBuffer())
  if (buffer.length > limit) throw new Error('image file is too large')
  return buffer
}

function cleanContextText(value) {
  const lines = []
  for (const raw of String(value || '').split('\n')) {
    const line = raw.trim()
    if (!line) continue
    if (/^Replying to .*:$/i.test(line)) continue
    const replyNote = line.match(/^\[Replying to a message:\s*"([\s\S]*)"\]$/i)
    if (replyNote) {
      lines.push(replyNote[1])
      continue
    }
    if (/^\[[\s\S]*\]$/.test(line)) {
      const vision = line.match(/a vision model saw it:\s*([\s\S]+?)\]$/i)
      if (vision) lines.push(vision[1].replace(/^(?:Image|Sticker):\s*/i, '').trim())
      continue
    }
    lines.push(line)
  }
  return lines
    .join(' ')
    .replace(/"""+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function stripRequestPhrases(value) {
  let text = cleanText(value, 1600)
  for (let i = 0; i < 3; i += 1) {
    const next = text
      .replace(REQUEST_PHRASES[0], ' ')
      .replace(REQUEST_PHRASES[1], ' ')
      .replace(REQUEST_PHRASES[2], ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (next === text) break
    text = next
  }
  return text.replace(/^[\s:,-]+|[\s?.!,]+$/g, '').trim()
}

function isDeictic(value) {
  const text = cleanText(value, 160)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return true
  if (/^(?:this|that|it|these|those|here|above|below|same|one)(?:\s+(?:one|thing|message|msg|link|page|article|post|text|chat|picture|image|photo|diagram|explanation|answer|topic|subject|video|file|document))?$/.test(text)) {
    return true
  }
  if (/^(?:from|of|about|for)\s+(?:this|that|it|the above|this one|this message|this link|this page|this post)$/.test(text)) {
    return true
  }
  if (/^(?:the|a|an)?\s*(?:picture|photo|image|pic|diagram|illustration)$/.test(text)) return true
  if (/^(?:what you (?:just )?said|what i (?:just )?said|your explanation|the explanation|this explanation)$/.test(text)) {
    return true
  }
  return false
}

function cleanRequestPhrase(value) {
  let text = cleanText(value, 1200)
  for (let i = 0; i < 3; i += 1) {
    let changed = false
    for (const re of REQUEST_PREFIXES) {
      const next = text.replace(re, '').trim()
      if (next !== text) {
        text = next
        changed = true
      }
    }
    if (!changed) break
  }
  text = text.replace(/^[\s:,-]+|[\s?.!,]+$/g, '').trim()
  return isDeictic(text) ? '' : stripRequestPhrases(text)
}

function contextTopic(value) {
  const cleaned = cleanContextText(value)
  if (!cleaned) return ''
  const withoutUrls = cleaned.replace(/https?:\/\/[^\s<>"'`]+/gi, ' ')
  const topic = stripRequestPhrases(withoutUrls)
  if (!topic || isDeictic(topic)) return ''
  return topic
}

function searchTerms(value) {
  let cleaned = cleanContextText(value)
  if (!cleaned) return ''
  cleaned = cleaned
    .replace(/^(?:please\s+)?(?:can\s+you\s+|could\s+you\s+)?(?:explain|describe|tell\s+me\s+about|tell\s+me|what\s+is|what\s+are|what's|how\s+does|how\s+do|how\s+to|why\s+does|why\s+do|why\s+is|show\s+me)\s+/i, '')
    .replace(/\s+(?:in\s+simple\s+terms|simply|briefly|for\s+me|please)$/i, '')
    .trim()
  cleaned = stripRequestPhrases(cleaned)
  if (!cleaned) return ''
  const words = cleaned.split(/\s+/)
  if (cleaned.length <= 80 && words.length <= 10) {
    const meaningful = words.some((word) => {
      const lower = word.toLowerCase().replace(/[^\p{L}\p{N}-]/gu, '')
      return lower.length >= 3 && !STOPWORDS.has(lower)
    })
    return meaningful ? cleaned : ''
  }
  const tokens = []
  for (const match of cleaned.matchAll(/[\p{L}\p{N}][\p{L}\p{N}-]*/gu)) {
    const raw = match[0]
    const lower = raw.toLowerCase()
    if (lower.length < 3 || STOPWORDS.has(lower)) continue
    if (tokens.some((token) => token.toLowerCase() === lower)) continue
    tokens.push(raw)
    if (tokens.length >= 8) break
  }
  return tokens.join(' ') || cleaned.slice(0, 80)
}

function queryTokens(value) {
  const out = []
  for (const match of String(value || '').toLowerCase().matchAll(/[\p{L}\p{N}][\p{L}\p{N}-]*/gu)) {
    const word = match[0]
    if (word.length < 3 || STOPWORDS.has(word)) continue
    if (!out.includes(word)) out.push(word)
  }
  return out
}

function tokenInHaystack(haystack, token) {
  if (!haystack || !token) return false
  if (haystack.includes(token)) return true
  return token.length > 4 && token.endsWith('s') && haystack.includes(token.slice(0, -1))
}

function resolveImageRequest({
  query = '',
  url = '',
  text = '',
  quotedText = '',
  history = [],
  userPrompt = '',
} = {}) {
  const rawQuery = String(query || '').trim()
  const quotedRaw = String(quotedText || '')
  const ownRaw = String(text || '')
  const promptRaw = String(userPrompt || '')
  const quoted = cleanContextText(quotedRaw)
  const own = cleanContextText(ownRaw)
  const promptText = cleanContextText(promptRaw)
  const recentHistory = Array.isArray(history) ? history.slice(-8) : []
  const lastAssistant = [...recentHistory]
    .reverse()
    .find((item) => item && item.role === 'assistant' && String(item.content || '').trim())
  const lastAssistantText = lastAssistant ? cleanContextText(lastAssistant.content) : ''

  const queryUrls = extractUrls(rawQuery)
  const bareQuery = cleanText(rawQuery, 500)
  if (!queryUrls.length && /^[\w.-]+\.[a-z]{2,}(?:[/:?#]\S*)?$/i.test(bareQuery)) {
    queryUrls.push(`https://${bareQuery}`)
  }
  const quotedUrls = extractUrls(quotedRaw)
  const ownUrls = extractUrls(ownRaw)
  const promptUrls = extractUrls(promptRaw)
  const historyUrls = []
  for (const item of [...recentHistory].reverse()) {
    const content = item && typeof item.content === 'string' ? item.content : ''
    for (const found of extractUrls(content)) {
      if (!historyUrls.includes(found)) historyUrls.push(found)
    }
  }

  let pageUrl = normalizeUrl(url)
  let queryWithoutBare = rawQuery.replace(/https?:\/\/[^\s<>"'`]+/gi, ' ')
  if (queryUrls.length && queryUrls[0] === `https://${bareQuery}`) {
    const absoluteBare = queryUrls[0]
    queryWithoutBare = queryWithoutBare
      .split(absoluteBare).join(' ')
      .split(absoluteBare.replace(/^https:\/\//i, '')).join(' ')
  }
  const queryWithoutUrls = cleanText(queryWithoutBare, 500)
  const explicitQuery = cleanRequestPhrase(queryWithoutUrls)
  const onlyUrlQuery = Boolean(queryUrls.length) && !explicitQuery
  const wantsFromLink = onlyUrlQuery
    || isDeictic(explicitQuery)
    || /\b(?:from this|this link|this page|this article|this post|the link|the page|the article)\b/i.test(`${rawQuery} ${own}`)

  if (!pageUrl) {
    if (queryUrls.length && (onlyUrlQuery || wantsFromLink || !explicitQuery)) pageUrl = normalizeUrl(queryUrls[0])
    if (!pageUrl && (wantsFromLink || !explicitQuery)) {
      const candidates = [...quotedUrls, ...ownUrls, ...promptUrls, ...historyUrls]
      pageUrl = candidates.map(normalizeUrl).find(Boolean) || ''
    }
  }

  const effectiveContexts = [quoted, promptText, own, lastAssistantText].filter(Boolean)
  const topicCandidates = [
    contextTopic(quotedRaw),
    contextTopic(promptRaw),
    contextTopic(ownRaw),
    contextTopic(lastAssistant ? lastAssistant.content : ''),
  ].filter(Boolean)
  let effectiveQuery = ''
  if (explicitQuery && !isDeictic(explicitQuery)) effectiveQuery = explicitQuery
  if (!effectiveQuery && topicCandidates.length) effectiveQuery = topicCandidates[0]
  if (!effectiveQuery && !pageUrl) {
    const fallback = cleanRequestPhrase(rawQuery)
    if (fallback && !isDeictic(fallback)) effectiveQuery = fallback
  }
  if (pageUrl && (!effectiveQuery || !searchTerms(effectiveQuery))) {
    try {
      const parsed = new URL(pageUrl)
      const slug = decodeURIComponent(parsed.pathname)
        .split('/')
        .filter(Boolean)
        .pop()
        .replace(/\.[a-z0-9]+$/i, '')
        .replace(/[-_]+/g, ' ')
        .trim()
      if (slug && slug.length >= 3 && !/^(?:index|home|wiki|page|article|post|watch|video|p)$/i.test(slug)) {
        effectiveQuery = slug
      }
    } catch (_) {}
  }
  return {
    query: effectiveQuery,
    pageUrl,
    context: effectiveContexts.join('\n'),
  }
}

function displaySource(value) {
  const raw = String(value || '').trim()
  if (!raw) return ''
  const mapped = SOURCE_NAMES[raw.toLowerCase()]
  if (mapped) return mapped
  return raw.replace(/^./, (char) => char.toUpperCase())
}

function licenseLabel(license, version) {
  const raw = String(license || '').toLowerCase().trim()
  if (!raw) return ''
  if (raw === 'pdm' || raw === 'publicdomain' || raw === 'public domain') return 'Public domain'
  const base = LICENSE_NAMES[raw] || (raw.startsWith('by')
    ? `CC ${raw.toUpperCase().replace(/-/g, ' ')}`
    : displaySource(raw))
  const ver = String(version || '').trim()
  return base && ver ? `${base} ${ver}` : base
}

function plainMetadata(value) {
  const text = String(value || '').replace(/<[^>]*>/g, ' ')
  return cleanText(text, 240)
}

function metadataValue(extmetadata, key) {
  const entry = extmetadata && extmetadata[key]
  if (!entry) return ''
  return typeof entry === 'string' ? entry : String(entry.value || '')
}

function isBlockedImageHost(rawUrl) {
  const host = hostOf(rawUrl).toLowerCase()
  if (!host) return false
  // Flickr's image CDN rejects cloud/datacenter clients with HTTP 403.
  return host === 'staticflickr.com'
    || host.endsWith('.staticflickr.com')
    || host === 'flickr.com'
    || host.endsWith('.flickr.com')
}

function biggestFromSrcset(value) {
  const parts = String(value || '').split(',').map((part) => part.trim()).filter(Boolean)
  let best = ''
  let bestScore = -1
  for (const part of parts) {
    const [href, descriptor = ''] = part.split(/\s+/)
    if (!href) continue
    let score = 1
    const width = /(\d+)w/i.exec(descriptor)
    const density = /(\d+(?:\.\d+)?)x/i.exec(descriptor)
    if (width) score = Number(width[1])
    else if (density) score = Number(density[1]) * 100
    if (score > bestScore) {
      best = href
      bestScore = score
    }
  }
  return best
}

function parseAttributes(tag) {
  const attrs = {}
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g
  let match
  while ((match = re.exec(String(tag || '')))) {
    attrs[match[1].toLowerCase()] = match[2] !== undefined
      ? match[2]
      : match[3] !== undefined ? match[3] : match[4]
  }
  return attrs
}

function resolvePageUrl(href, base) {
  const value = cleanText(href)
  if (!value || /^(?:data|blob|javascript):/i.test(value)) return ''
  try {
    const absolute = new URL(value, base).toString()
    if (/\.svg(?:[?#]|$)/i.test(absolute)) return ''
    return safeUrl(absolute) || ''
  } catch (_) {
    return ''
  }
}

function junkImageUrl(value, context = '') {
  const url = String(value || '')
  const text = `${url} ${context}`
  if (/(?:^|[/_.-])(?:favicon|sprite|spacer|pixel|tracking|clear\.gif|blank\.gif|1x1)(?:[/_.-]|$)/i.test(text)) return true
  return false
}

/** Pull page title, description and candidate image URLs out of HTML. */
function extractPageHtml(html, pageUrl, { query = '' } = {}) {
  const source = String(html || '').slice(0, MAX_HTML_BYTES)
  const candidates = []
  const seen = new Set()
  let pageTitle = ''
  let pageDescription = ''
  const metaItems = []

  for (const match of source.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = parseAttributes(match[0])
    const key = String(attrs.property || attrs.name || attrs.itemprop || '').toLowerCase()
    const content = attrs.content || ''
    if (!key || !content) continue
    if (!pageTitle && (key === 'og:title' || key === 'twitter:title')) pageTitle = cleanText(content, 200)
    if (!pageDescription && (key === 'og:description' || key === 'twitter:description' || key === 'description')) {
      pageDescription = cleanText(content, 320)
    }
    metaItems.push({ key, content })
  }
  if (!pageTitle) {
    const title = source.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)
    if (title) pageTitle = cleanText(title[1], 200)
  }

  const addCandidate = (href, opts = {}) => {
    if (candidates.length >= 16) return
    const imageUrl = resolvePageUrl(href, pageUrl)
    if (!imageUrl || seen.has(imageUrl)) return
    if (junkImageUrl(imageUrl, `${opts.title || ''} ${opts.description || ''}`)) return
    seen.add(imageUrl)
    candidates.push({
      url: imageUrl,
      title: cleanText(opts.title || pageTitle, 180),
      description: cleanText(opts.description || pageDescription, 280),
      width: Number(opts.width) || 0,
      height: Number(opts.height) || 0,
      provider: 'page',
      base: Number(opts.base) || 3,
      sourceLabel: hostOf(pageUrl),
      sourceUrl: pageUrl,
      creator: '',
      license: '',
      kind: opts.kind || 'img',
      query,
    })
  }

  for (const item of metaItems) {
    if (['og:image', 'og:image:url', 'og:image:secure_url', 'og:image:src'].includes(item.key)) {
      addCandidate(item.content, { kind: 'og', base: 10, title: pageTitle, description: pageDescription })
    } else if (['twitter:image', 'twitter:image:src'].includes(item.key)) {
      addCandidate(item.content, { kind: 'meta', base: 9, title: pageTitle, description: pageDescription })
    }
  }

  for (const match of source.matchAll(/<link\b[^>]*>/gi)) {
    const attrs = parseAttributes(match[0])
    const rel = String(attrs.rel || '').toLowerCase()
    if (rel === 'image_src') {
      addCandidate(attrs.href, { kind: 'meta', base: 8, title: pageTitle, description: pageDescription })
    } else if ((rel === 'icon' || rel === 'apple-touch-icon') && !candidates.length) {
      addCandidate(attrs.href, { kind: rel === 'icon' ? 'icon' : 'meta', base: rel === 'icon' ? 1 : 8, title: pageTitle, description: pageDescription })
    }
  }

  for (const match of source.matchAll(/<img\b[^>]*>/gi)) {
    if (candidates.length >= 16) break
    const attrs = parseAttributes(match[0])
    const srcset = biggestFromSrcset(attrs.srcset || attrs['data-srcset'])
    const src = srcset
      || attrs.src
      || attrs['data-src']
      || attrs['data-original']
      || attrs['data-lazy-src']
      || attrs['data-url']
    if (!src) continue
    const width = Number(attrs.width) || 0
    const height = Number(attrs.height) || 0
    if ((width && width < 80) || (height && height < 80)) continue
    const alt = cleanText(attrs.alt || attrs.title || '', 180)
    addCandidate(src, {
      kind: 'img',
      base: width >= 400 || height >= 300 ? 5 : 3,
      title: alt || pageTitle,
      description: pageDescription,
      width,
      height,
    })
  }

  for (const match of source.matchAll(/<script\b[^>]*type\s*=\s*(["'])application\/ld\+json\1[^>]*>([\s\S]*?)<\/script>/gi)) {
    if (candidates.length >= 16) break
    let data = null
    try { data = JSON.parse(match[2].trim()) } catch (_) {}
    const queue = Array.isArray(data) ? data.slice() : (data ? [data] : [])
    while (queue.length) {
      const item = queue.shift()
      if (!item || typeof item !== 'object') continue
      if (Array.isArray(item['@graph'])) queue.push(...item['@graph'])
      const image = item.image
      if (typeof image === 'string') {
        addCandidate(image, { kind: 'meta', base: 8, title: pageTitle, description: pageDescription })
      } else if (Array.isArray(image)) {
        for (const entry of image) {
          if (typeof entry === 'string') addCandidate(entry, { kind: 'meta', base: 8, title: pageTitle, description: pageDescription })
          else if (entry && typeof entry.url === 'string') addCandidate(entry.url, { kind: 'meta', base: 8, title: pageTitle, description: pageDescription })
        }
      } else if (image && typeof image === 'object' && typeof image.url === 'string') {
        addCandidate(image.url, { kind: 'meta', base: 8, title: pageTitle, description: pageDescription })
      }
    }
  }

  return { pageUrl, pageTitle, pageDescription, candidates }
}

function rankCandidates(list, { searchQuery = '', query = '' } = {}) {
  const tokens = queryTokens(searchQuery || query)
  const phrase = cleanText(searchQuery || query, 160).toLowerCase()
  const wantsDiagram = /\b(?:diagram|chart|map|illustration|drawing|schematic|graph|scheme|flowchart)\b/i.test(`${searchQuery} ${query}`)
  const wantsLogo = /\b(?:logo|icon|emblem|crest|flag)\b/i.test(`${searchQuery} ${query}`)
  const scored = []
  const seen = new Set()
  for (const candidate of Array.isArray(list) ? list : []) {
    if (!candidate || !candidate.url) continue
    const key = String(candidate.url).trim()
    if (!key || seen.has(key)) continue
    seen.add(key)
    const haystack = `${candidate.title || ''} ${candidate.description || ''} ${candidate.pageimage || ''} ${candidate.url || ''}`.toLowerCase()
    let score = Number(candidate.base) || 2
    for (const token of tokens) {
      if (tokenInHaystack(haystack, token)) score += 2
    }
    if (phrase && haystack.includes(phrase)) score += 4
    if (candidate.kind === 'og') score += 4
    if (candidate.kind === 'meta') score += 2
    if (candidate.width && candidate.height) {
      if (candidate.width < 200 || candidate.height < 200) score -= 4
      if (candidate.width >= 800 && candidate.height >= 600) score += 2
      else if (candidate.width >= 500 && candidate.height >= 350) score += 1
      const aspect = candidate.width / candidate.height
      if (aspect > 4 || aspect < 0.25) score -= 2
    }
    if (wantsDiagram && /\b(?:diagram|chart|map|illustration|drawing|schematic|graph|scheme|flowchart|\.svg)\b/i.test(haystack)) {
      score += 4
    }
    if (!wantsLogo && /\b(?:logo|icon|avatar|sprite|favicon)\b/i.test(`${candidate.title || ''} ${candidate.url || ''}`)) {
      score -= 4
    }
    scored.push({ ...candidate, score })
  }
  scored.sort((a, b) => b.score - a.score)
  return scored
}

function cleanCreator(value) {
  let text = cleanText(value, 180)
  if (!text) return ''
  text = text.replace(/^©\s*/, '')
  for (let i = 0; i < 3; i += 1) {
    const next = text
      .replace(/^(?:photo|image|picture|artist|author)\s+by\s+/i, '')
      .replace(/^(?:photo|image|picture|artist|author)\s*:?\s*/i, '')
      .replace(/^©\s*/, '')
      .trim()
    if (next === text) break
    text = next
  }
  text = text.split(/\s+\/\s+|;|\n/)[0].replace(/^©\s*/, '').replace(/©/g, '').trim()
  if (!text || /^(?:unknown|anonymous|user|uploader|wikimedia commons|wikipedia)$/i.test(text)) return ''
  return text.slice(0, 48).trim()
}

function captionFor(candidate, pageUrl) {
  if (candidate.provider === 'page') {
    const host = hostOf(pageUrl || candidate.sourceUrl || candidate.url)
    return host ? `Source: ${cleanText(host, 80)}` : 'Source: web'
  }
  const source = cleanText(candidate.sourceLabel || candidate.provider || '', 40) || 'Web'
  const creator = cleanCreator(candidate.creator)
  const license = cleanText(candidate.license || '', 36)
  let text = 'Image: '
  if (creator) text += `${creator} / `
  text += source
  if (license) text += ` (${license})`
  return cleanText(text, 140)
}

async function prepareImage(buffer, { maxSide = 1600 } = {}) {
  const sharp = require('sharp')
  const meta = await sharp(buffer, { animated: false, failOn: 'none' }).metadata()
  const width = Number(meta.width) || 0
  const height = Number(meta.height) || 0
  if (width < 120 || height < 120) throw new Error(`image too small (${width}x${height})`)
  const aspect = height > 0 ? width / height : 0
  if (!aspect || aspect > 8 || aspect < 0.125) throw new Error('unusable image shape')
  const side = clampInt(maxSide, 1600, 512, 2400)
  const out = await sharp(buffer, { animated: false, failOn: 'none' })
    .rotate()
    .resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 89, mozjpeg: true })
    .toBuffer()
  if (!out || !out.length) throw new Error('image conversion failed')
  if (out.length > 12 * 1024 * 1024) throw new Error('processed image is too large')
  const outMeta = await sharp(out).metadata().catch(() => ({}))
  return {
    buffer: out,
    mimetype: 'image/jpeg',
    width: Number(outMeta.width) || width,
    height: Number(outMeta.height) || height,
  }
}

function createImageFetcher({ config = {}, fetchImpl = fetch, log = () => {} } = {}) {
  const settings = settingsFrom(config)

  async function searchOpenverse(query) {
    const params = new URLSearchParams({
      q: query,
      page_size: '15',
      mature: 'false',
    })
    const url = `https://api.openverse.org/v1/images/?${params.toString()}`
    const headers = { Accept: 'application/json' }
    if (settings.openverseToken) headers.Authorization = `Bearer ${settings.openverseToken}`
    const { res } = await fetchWithRedirects(url, {
      fetchImpl,
      headers,
      timeout: settings.timeoutMs,
      userAgent: settings.userAgent,
    })
    if (!res.ok) throw new Error(`Openverse returned ${res.status}`)
    const data = JSON.parse(await res.text())
    const results = Array.isArray(data.results) ? data.results : []
    return results.map((item) => {
      const tags = Array.isArray(item.tags)
        ? item.tags.map((tag) => (typeof tag === 'string' ? tag : (tag && tag.name) || '')).filter(Boolean).join(' ')
        : ''
      return {
        url: String(item.url || item.thumbnail || '').trim(),
        title: cleanText(item.title, 180),
        description: cleanText(tags, 240),
        width: Number(item.width) || 0,
        height: Number(item.height) || 0,
        provider: 'openverse',
        base: 5,
        sourceLabel: displaySource(item.source) || 'Openverse',
        sourceUrl: String(item.foreign_landing_url || item.url || '').trim(),
        creator: cleanText(item.creator, 80),
        license: licenseLabel(item.license, item.license_version),
        kind: 'search',
      }
    }).filter((item) => item.url && !isBlockedImageHost(item.url))
  }

  async function searchWikimediaCommons(query) {
    const params = new URLSearchParams({
      action: 'query',
      generator: 'search',
      gsrnamespace: '6',
      gsrsearch: query,
      gsrlimit: '10',
      prop: 'imageinfo',
      iiprop: 'url|mime|size|extmetadata',
      iiurlwidth: '1280',
      format: 'json',
    })
    const url = `https://commons.wikimedia.org/w/api.php?${params.toString()}`
    let data = null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const { res } = await fetchWithRedirects(url, {
        fetchImpl,
        headers: { Accept: 'application/json' },
        timeout: Math.min(settings.timeoutMs, 9000),
        userAgent: settings.userAgent,
      })
      if (!res.ok) throw new Error(`Wikimedia Commons returned ${res.status}`)
      data = JSON.parse(await res.text())
      if (!data.error) break
      if (attempt === 0 && /too-busy/i.test(String(data.error.code || data.error.info || ''))) {
        await new Promise((resolve) => setTimeout(resolve, 450))
        continue
      }
      throw new Error(String(data.error.info || data.error.code || 'Wikimedia Commons search failed'))
    }
    const pages = Object.values((data && data.query && data.query.pages) || {})
      .sort((a, b) => (Number(a.index) || 0) - (Number(b.index) || 0))
    const out = []
    for (const page of pages) {
      const info = page.imageinfo && page.imageinfo[0]
      if (!info) continue
      const mime = String(info.mime || '').toLowerCase()
      const isSvg = mime === 'image/svg+xml'
      if (!isSvg && !/^image\/(?:jpeg|png|webp|gif)$/i.test(mime)) continue
      const imageUrl = String(info.thumburl || (isSvg ? '' : info.url) || '').trim()
      if (!imageUrl || isBlockedImageHost(imageUrl)) continue
      const extmetadata = info.extmetadata || {}
      const title = cleanText(String(page.title || '').replace(/^File:/i, '').replace(/\.[a-z0-9]+$/i, '').replace(/_/g, ' '), 180)
      const description = plainMetadata(metadataValue(extmetadata, 'ImageDescription'))
      const width = Number(info.thumbwidth) || Number(info.width) || 0
      const height = Number(info.thumbheight) || Number(info.height) || 0
      if (width && height && (width < 160 || height < 160)) continue
      out.push({
        url: imageUrl,
        title,
        description,
        width,
        height,
        provider: 'commons',
        base: 7,
        sourceLabel: 'Wikimedia Commons',
        sourceUrl: String(info.descriptionurl || `https://commons.wikimedia.org/wiki/${encodeURIComponent(page.title || '')}`),
        creator: plainMetadata(metadataValue(extmetadata, 'Artist')).slice(0, 80),
        license: cleanText(metadataValue(extmetadata, 'LicenseShortName'), 40),
        kind: 'commons',
      })
    }
    return out
  }

  async function wikipediaArticleImages(title, query) {
    const params = new URLSearchParams({
      action: 'query',
      titles: title,
      generator: 'images',
      gimlimit: '16',
      prop: 'imageinfo',
      iiprop: 'url|mime|size|extmetadata',
      iiurlwidth: '1280',
      redirects: '1',
      format: 'json',
    })
    const url = `https://en.wikipedia.org/w/api.php?${params.toString()}`
    const { res } = await fetchWithRedirects(url, {
      fetchImpl,
      headers: { Accept: 'application/json' },
      timeout: settings.timeoutMs,
      userAgent: settings.userAgent,
    })
    if (!res.ok) throw new Error(`Wikipedia images returned ${res.status}`)
    const data = JSON.parse(await res.text())
    const pages = Object.values((data && data.query && data.query.pages) || {})
    const wantsLogo = /\b(?:logo|icon|flag|emblem|crest|symbol)\b/i.test(query)
    const out = []
    for (const page of pages) {
      const info = page.imageinfo && page.imageinfo[0]
      if (!info) continue
      const mime = String(info.mime || '').toLowerCase()
      const isSvg = mime === 'image/svg+xml'
      if (!isSvg && !/^image\/(?:jpeg|png|webp|gif)$/i.test(mime)) continue
      const fileTitle = String(page.title || '')
      if (!wantsLogo && /(?:icon|logo|flag|symbol|commons|wiki|edit|ambox|padlock|question|disambig|portal|stub|arrow|bullet|button|blank|spacer|sound|speaker|folder|magnify|lock|emblem|seal|coat_of_arms)/i.test(fileTitle)) {
        continue
      }
      const imageUrl = String(info.thumburl || (isSvg ? '' : info.url) || '').trim()
      if (!imageUrl || isBlockedImageHost(imageUrl)) continue
      const extmetadata = info.extmetadata || {}
      const fileLabel = cleanText(fileTitle.replace(/^File:/i, '').replace(/\.[a-z0-9]+$/i, '').replace(/_/g, ' '), 160)
      const fileDesc = plainMetadata(metadataValue(extmetadata, 'ImageDescription'))
      const width = Number(info.thumbwidth) || Number(info.width) || 0
      const height = Number(info.thumbheight) || Number(info.height) || 0
      if (width && height && (width < 160 || height < 160)) continue
      out.push({
        url: imageUrl,
        title: fileLabel,
        description: cleanText(`${title} ${fileDesc}`.slice(0, 260)),
        width,
        height,
        provider: 'wikipedia',
        base: 7,
        sourceLabel: 'Wikipedia',
        sourceUrl: String(info.descriptionurl || `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`),
        creator: plainMetadata(metadataValue(extmetadata, 'Artist')).slice(0, 80),
        license: cleanText(metadataValue(extmetadata, 'LicenseShortName'), 40),
        kind: 'wikipedia-image',
      })
      if (out.length >= 6) break
    }
    return out
  }

  async function searchWikipediaImage(query) {
    const params = new URLSearchParams({
      action: 'query',
      generator: 'search',
      gsrsearch: query,
      gsrlimit: '2',
      prop: 'pageimages',
      piprop: 'thumbnail|original|name',
      pithumbsize: '1400',
      redirects: '1',
      format: 'json',
    })
    const url = `https://en.wikipedia.org/w/api.php?${params.toString()}`
    const { res } = await fetchWithRedirects(url, {
      fetchImpl,
      headers: { Accept: 'application/json' },
      timeout: settings.timeoutMs,
      userAgent: settings.userAgent,
    })
    if (!res.ok) throw new Error(`Wikipedia returned ${res.status}`)
    const data = JSON.parse(await res.text())
    const pages = Object.values((data.query && data.query.pages) || {})
      .sort((a, b) => (Number(a.index) || 0) - (Number(b.index) || 0))
    const out = []
    let topTitle = ''
    for (const page of pages) {
      const title = cleanText(page.title, 160)
      if (!title || /\(disambiguation\)$/i.test(title)) continue
      if (!topTitle) topTitle = title
      const thumb = page.thumbnail && page.thumbnail.source
      const original = page.original && page.original.source
      const imageUrl = String(thumb || original || '').trim()
      if (!imageUrl || isBlockedImageHost(imageUrl)) continue
      out.push({
        url: imageUrl,
        title,
        description: cleanText(page.pageimage || '', 160),
        width: Number(page.thumbnail && page.thumbnail.width) || Number(page.original && page.original.width) || 0,
        height: Number(page.thumbnail && page.thumbnail.height) || Number(page.original && page.original.height) || 0,
        provider: 'wikipedia',
        base: 8,
        sourceLabel: 'Wikipedia',
        sourceUrl: `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`,
        creator: '',
        license: '',
        kind: 'wikipedia',
        pageimage: page.pageimage || '',
      })
      if (out.length >= 2) break
    }
    if (topTitle) {
      try {
        out.push(...await wikipediaArticleImages(topTitle, query))
      } catch (err) {
        log(`[image-fetch] wikipedia article images failed: ${(err && err.message) || err}`)
      }
    }
    return out
  }

  async function extractPageImages(rawUrl, { query = '' } = {}) {
    const { res, url } = await fetchWithRedirects(rawUrl, {
      fetchImpl,
      headers: { Accept: 'text/html,application/xhtml+xml;q=0.9,text/plain;q=0.5,*/*;q=0.2' },
      timeout: settings.timeoutMs,
      userAgent: settings.userAgent,
    })
    if (!res.ok) throw new Error(`page returned ${res.status}`)
    const type = headerOf(res, 'content-type').toLowerCase()
    if (type && !type.includes('html') && !type.includes('text/plain')) {
      throw new Error(`link is not a web page (${type})`)
    }
    const html = String(await res.text()).slice(0, MAX_HTML_BYTES)
    return extractPageHtml(html, url, { query })
  }

  async function downloadImageBuffer(candidate) {
    const safe = safeUrl(candidate.url)
    if (!safe) throw new Error('blocked image URL')
    const { res } = await fetchWithRedirects(safe, {
      fetchImpl,
      headers: { Accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8' },
      timeout: settings.timeoutMs,
      userAgent: settings.userAgent,
    })
    if (!res.ok) throw new Error(`image returned ${res.status}`)
    const type = headerOf(res, 'content-type').toLowerCase()
    if (type && type.startsWith('text/')) throw new Error(`not an image (${type})`)
    if (type && type.includes('svg')) throw new Error('SVG image cannot be sent')
    if (type && !type.startsWith('image/') && !type.includes('octet-stream')) {
      throw new Error(`not an image (${type})`)
    }
    const buffer = await readBufferLimited(res, settings.maxBytes)
    if (!buffer || !buffer.length) throw new Error('empty image')
    return buffer
  }

  async function tryCandidates(candidates, { pageUrl, state }) {
    for (const candidate of candidates) {
      if (state.attempts >= MAX_ATTEMPTS) break
      const key = String(candidate.url || '').trim()
      if (!key || state.seen.has(key)) continue
      state.seen.add(key)
      state.attempts += 1
      try {
        const raw = await downloadImageBuffer(candidate)
        const prepared = await prepareImage(raw, { maxSide: settings.maxSide })
        return {
          buffer: prepared.buffer,
          mimetype: prepared.mimetype,
          width: prepared.width,
          height: prepared.height,
          title: cleanText(candidate.title || 'Picture', 160),
          source: candidate.sourceLabel || candidate.provider || 'web',
          sourceUrl: candidate.sourceUrl || candidate.url,
          imageUrl: candidate.url,
          license: candidate.license || '',
          creator: candidate.creator || '',
          caption: captionFor(candidate, pageUrl),
          provider: candidate.provider || '',
        }
      } catch (err) {
        state.lastReason = String((err && err.message) || err).slice(0, 160)
      }
    }
    return null
  }

  async function findImage({
    query = '',
    url = '',
    text = '',
    quotedText = '',
    history = [],
    userPrompt = '',
  } = {}) {
    if (!settings.enabled) throw new Error('image fetching is turned off')
    const request = resolveImageRequest({ query, url, text, quotedText, history, userPrompt })
    const searchQuery = searchTerms(request.query)
    const tasks = []

    if (request.pageUrl) {
      tasks.push({
        kind: 'page',
        run: async () => {
          const page = await extractPageImages(request.pageUrl, { query: searchQuery })
          return page.candidates.map((candidate) => ({
            ...candidate,
            sourceLabel: hostOf(page.pageUrl) || candidate.sourceLabel,
            title: candidate.title || page.pageTitle || '',
            description: candidate.description || page.pageDescription || '',
          }))
        },
      })
    }
    if (searchQuery) {
      tasks.push({ kind: 'search', run: () => searchWikimediaCommons(searchQuery) })
      tasks.push({ kind: 'search', run: () => searchWikipediaImage(searchQuery) })
      tasks.push({ kind: 'search', run: () => searchOpenverse(searchQuery) })
    }
    if (!tasks.length) throw new Error('no picture topic or link was found')

    const settled = await Promise.allSettled(tasks.map((task) => task.run()))
    const pageCandidates = []
    const searchCandidates = []
    settled.forEach((result, index) => {
      if (result.status !== 'fulfilled') {
        log(`[image-fetch] provider failed: ${String((result.reason && result.reason.message) || result.reason)}`)
        return
      }
      if (tasks[index].kind === 'page') pageCandidates.push(...result.value)
      else searchCandidates.push(...result.value)
    })
    const state = { seen: new Set(), attempts: 0, lastReason: '' }
    let found = null
    if (pageCandidates.length) {
      const rankedPage = rankCandidates(pageCandidates, { searchQuery, query: request.query })
      found = await tryCandidates(rankedPage.slice(0, 5), { pageUrl: request.pageUrl, state })
    }
    if (!found && searchCandidates.length) {
      const rankedSearch = rankCandidates(searchCandidates, { searchQuery, query: request.query })
      found = await tryCandidates(rankedSearch, { pageUrl: request.pageUrl, state })
    }
    if (!found) {
      const label = searchQuery || request.query || request.pageUrl || 'that request'
      throw new Error(state.lastReason
        ? `no usable picture found for "${cleanText(label, 80)}" (${state.lastReason})`
        : `no picture found for "${cleanText(label, 80)}"`)
    }
    return { ...found, query: request.query, pageUrl: request.pageUrl }
  }

  return {
    enabled: settings.enabled,
    settings,
    findImage,
    extractPageImages,
    searchOpenverse,
    searchWikimediaCommons,
    searchWikipediaImage,
    prepareImage: (buffer) => prepareImage(buffer, { maxSide: settings.maxSide }),
  }
}

module.exports = {
  createImageFetcher,
  safeUrl,
  resolveImageRequest,
  searchTerms,
  rankCandidates,
  captionFor,
  extractPageHtml,
  prepareImage,
  cleanRequestPhrase,
  isDeictic,
}
