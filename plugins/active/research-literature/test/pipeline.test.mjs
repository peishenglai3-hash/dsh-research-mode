// End-to-end pipeline behaviour with an injected transport.
//
// These are the claims that matter, one test each: a real PDF is ingested with its hash;
// a closed access article stops at RESTRICTED without downloading; an HTML page is refused
// rather than stored; a transient download failure is retried and then succeeds; a second
// run of the same work reuses the record instead of downloading again; and a DOI that no
// agency knows never becomes a "verified" record.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { STATES, TRANSITIONS, runOne } from '../lib/pipeline.js'
import { openStore, listRecords } from '../lib/store.js'
import { fail, okBuffer, okJson, syntheticPdf } from './fixtures.mjs'

const DOI = '10.15195/v4.a19'
const DOI_HTTPS = `https://doi.org/${DOI}`

function openAlexWork(overrides = {}) {
  return {
    doi: DOI_HTTPS,
    display_name: 'How Black Are Lakisha and Jamal? Racial Perceptions from Names Used in Correspondence Audit Studies',
    publication_year: 2017,
    authorships: [{ author: { display_name: 'S. Michael Gaddis' } }],
    primary_location: { source: { display_name: 'Sociological Science' }, landing_page_url: DOI_HTTPS },
    open_access: { is_oa: true, oa_status: 'gold' },
    best_oa_location: { pdf_url: 'https://www.sociologicalscience.com/download/SocSci_v4_469to489.pdf', landing_page_url: DOI_HTTPS, version: 'publishedVersion', license: 'cc-by' },
    locations: [],
    type: 'article',
    cited_by_count: 120,
    ...overrides,
  }
}

function crossrefMessage(overrides = {}) {
  return {
    DOI,
    title: ['How Black Are Lakisha and Jamal? Racial Perceptions from Names Used in Correspondence Audit Studies'],
    author: [{ given: 'S. Michael', family: 'Gaddis' }],
    issued: { 'date-parts': [[2017]] },
    'container-title': ['Sociological Science'],
    URL: DOI_HTTPS,
    type: 'journal-article',
    'is-referenced-by-count': 120,
    ...overrides,
  }
}

function routes({ work = openAlexWork(), message = crossrefMessage(), handle = { responseCode: 1, values: [{ type: 'URL', data: { value: 'https://example.org/landing' } }] }, pdf = null, landing = null, downloadFails = 0 } = {}) {
  let downloads = 0
  return [
    { match: /^https:\/\/api\.openalex\.org\/works\/doi:/, reply: () => okJson(work) },
    { match: /^https:\/\/api\.crossref\.org\/works\//, reply: () => okJson({ message }) },
    { match: /^https:\/\/doi\.org\/api\/handles\//, reply: () => okJson(handle, { url: 'https://doi.org/api/handles/x' }) },
    { match: /^https:\/\/doi\.org\//, reply: () => landing ?? okBuffer(Buffer.from('<!DOCTYPE html><html><body>Sign in to continue</body></html>'), { contentType: 'text/html' }) },
    {
      match: /^https:\/\/www\.sociologicalscience\.com\//,
      reply: () => {
        downloads += 1
        if (downloads <= downloadFails) return fail({ kind: 'network', retryable: true, message: 'socket hang up' })
        return okBuffer(pdf ?? syntheticPdf('How Black Are Lakisha and Jamal? 10.15195/v4.a19'))
      },
    },
  ]
}

function depsFrom(routesTable) {
  const calls = []
  const resolve = (url) => {
    for (const route of routesTable) if (route.match.test(String(url))) return route.reply(String(url))
    throw new Error(`no fake route for ${url}`)
  }
  // The two transport shapes the pipeline actually consumes:
  //   getJson / getText → an envelope {ok, value, error, attempts} (retries already applied)
  //   httpGet          → the raw result, or a thrown HttpError-shaped value (withRetry owns
  //                      the retry loop for downloads, so this one must not pre-wrap it)
  const asThrown = (reply) => {
    const error = new Error(reply.error.message)
    error.kind = reply.error.kind
    error.status = reply.error.status
    error.retryable = reply.error.retryable
    return error
  }
  return {
    calls,
    deps: {
      getJson: async (url) => { calls.push(`json ${url}`); return resolve(url) },
      getText: async (url) => { calls.push(`text ${url}`); return resolve(url) },
      httpGet: async (url) => {
        calls.push(`http ${url}`)
        const reply = resolve(url)
        if (!reply.ok) throw asThrown(reply)
        return reply.value
      },
    },
  }
}

async function freshRoot() {
  return mkdtemp(join(tmpdir(), 'lit-pipeline-'))
}

test('the state machine is closed: every state is declared and the terminals are terminal', () => {
  assert.deepEqual(Object.keys(TRANSITIONS).sort(), [...STATES].sort())
  assert.deepEqual(TRANSITIONS.INGESTED, [])
  assert.deepEqual(TRANSITIONS.RESTRICTED, [])
  assert.deepEqual(TRANSITIONS.FAILED, [])
  for (const [from, targets] of Object.entries(TRANSITIONS)) {
    for (const to of targets) assert.ok(STATES.includes(to), `${from} → ${to} is not a declared state`)
  }
})

test('a DOI with a declared OA PDF is downloaded, verified and ingested', async () => {
  const root = await freshRoot()
  const { deps } = depsFrom(routes())
  const result = await runOne({ doi: DOI }, { deps, storeRoot: root })

  assert.equal(result.status, 'INGESTED')
  assert.equal(result.identity.doi, DOI)
  assert.equal(result.download.contentType, 'application/pdf')
  assert.equal(result.verification.status, 'FILE_VERIFIED')
  assert.ok(result.verification.evidence.some((entry) => entry.kind === 'doi_in_text'))
  assert.match(result.record.sha256, /^[0-9a-f]{64}$/)

  const listed = await listRecords(await openStore(root))
  assert.equal(listed.records.length, 1)
  assert.equal(listed.records[0].sha256, result.record.sha256)
  const order = result.steps.filter((entry) => entry.step.startsWith('state:')).map((entry) => entry.step.slice(6))
  assert.deepEqual(order, ['METADATA_VERIFIED', 'FULLTEXT_AVAILABLE', 'DOWNLOADED', 'FILE_VERIFIED', 'INGESTED'])
})

test('a closed-access DOI stops at RESTRICTED and stores nothing', async () => {
  const root = await freshRoot()
  const closed = openAlexWork({ open_access: { is_oa: false, oa_status: 'closed' }, best_oa_location: null, locations: [] })
  const { deps, calls } = depsFrom(routes({ work: closed }))
  const result = await runOne({ doi: DOI }, { deps, storeRoot: root })

  assert.equal(result.status, 'RESTRICTED')
  assert.equal(result.reason, 'closed_access_landing_page')
  assert.equal(result.download, null)
  assert.equal(result.record, null)
  assert.equal(calls.some((call) => call.startsWith('http https://www.sociologicalscience.com')), false)
  const listed = await listRecords(await openStore(root))
  assert.equal(listed.records.length, 0)
  assert.equal(listed.orphans.length, 0)
})

test('an HTML page served where a PDF was promised is refused, not ingested', async () => {
  const root = await freshRoot()
  const { deps } = depsFrom(routes({ pdf: Buffer.from('<!DOCTYPE html><html><body>Please log in to continue</body></html>') }))
  const result = await runOne({ doi: DOI }, { deps, storeRoot: root })

  assert.equal(result.status, 'FAILED')
  assert.equal(result.reason, 'downloaded_not_a_document')
  assert.equal(result.verification.format, 'html')
  assert.match(result.download.rejectedSample, /DOCTYPE html/i)
  const listed = await listRecords(await openStore(root))
  assert.equal(listed.records.length, 0)
})

test('a transient download failure is retried and then succeeds, with the attempt recorded', async () => {
  const root = await freshRoot()
  const { deps } = depsFrom(routes({ downloadFails: 1 }))
  const result = await runOne({ doi: DOI }, { deps, storeRoot: root })

  assert.equal(result.status, 'INGESTED')
  const entry = result.download.log[0]
  assert.equal(entry.retried, true)
  assert.equal(entry.attempts.length, 2)
  assert.equal(entry.attempts[0].ok, false)
  assert.equal(entry.attempts[1].ok, true)
})

test('a second run of the same work reuses the record and downloads nothing', async () => {
  const root = await freshRoot()
  const first = await runOne({ doi: DOI }, { deps: depsFrom(routes()).deps, storeRoot: root })
  assert.equal(first.status, 'INGESTED')

  const secondDeps = depsFrom(routes())
  const second = await runOne({ doi: DOI }, { deps: secondDeps.deps, storeRoot: root })
  assert.equal(second.status, 'INGESTED')
  assert.equal(second.dedupe.duplicate, true)
  assert.equal(second.dedupe.matchedRecordId, first.record.recordId)
  assert.equal(second.dedupe.skippedDownload, true)
  assert.equal(second.download, null)
  assert.equal(secondDeps.calls.some((call) => call.startsWith('http https://www.sociologicalscience.com')), false)

  const listed = await listRecords(await openStore(root))
  assert.equal(listed.records.length, 1)
})

test('a DOI that doi.org does not know never becomes verified', async () => {
  const root = await freshRoot()
  const table = [
    { match: /^https:\/\/doi\.org\/api\/handles\//, reply: () => fail({ kind: 'http', status: 404, message: 'HTTP 404 from doi.org' }) },
    { match: /^https:\/\/api\.openalex\.org\/works\/doi:/, reply: () => fail({ kind: 'http', status: 404, message: 'HTTP 404 from OpenAlex' }) },
    { match: /^https:\/\/api\.crossref\.org\/works\//, reply: () => fail({ kind: 'http', status: 404, message: 'HTTP 404 from Crossref' }) },
  ]
  const result = await runOne({ doi: '10.9999/w05d1.0000.0001' }, { deps: depsFrom(table).deps, storeRoot: root })
  assert.equal(result.status, 'FAILED')
  assert.equal(result.reason, 'doi_not_found')
  const listed = await listRecords(await openStore(root))
  assert.equal(listed.records.length, 0)
})

test('a syntactically invalid DOI fails before any network call', async () => {
  const { deps, calls } = depsFrom(routes())
  const result = await runOne({ doi: 'not-a-doi' }, { deps, storeRoot: null })
  assert.equal(result.status, 'FAILED')
  assert.equal(result.reason, 'invalid_doi')
  assert.equal(calls.length, 0)
})

test('a PDF whose text cannot be read stays DOWNLOADED instead of claiming verification', async () => {
  const root = await freshRoot()
  // A structurally valid, padded PDF carrying no readable text at all.
  const blank = syntheticPdf('')
  const { deps } = depsFrom(routes({ pdf: blank }))
  const result = await runOne({ doi: DOI }, { deps, storeRoot: root })
  assert.equal(result.status, 'FAILED')
  assert.match(result.reason, /file_identity_unverified/)
  const listed = await listRecords(await openStore(root))
  assert.equal(listed.records.length, 0)
})

test('a fetch-only run (no store root) verifies the file and writes nothing', async () => {
  const { deps } = depsFrom(routes())
  const result = await runOne({ doi: DOI }, { deps, skipIngest: true })
  assert.equal(result.status, 'FILE_VERIFIED')
  assert.equal(result.record, null)
  assert.equal(result.detail, 'download and file verification completed; ingest skipped by request')
})
