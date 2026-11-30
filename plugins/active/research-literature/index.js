// @peisheng_lai/dsh-research-literature — Host half.
//
// Five tools over one core module (./lib/pipeline.js): discover, verify, fetch, ingest,
// status. The same core is reachable without mounting anything at all through
// `node tools/w05/literature/cli.mjs …`, which is deliberate: the capability is useful the
// day it lands, and a profile that fails to load this bundle does not take the CLI with it.
//
// No DSH package is imported. Tool definitions use raw JSON Schema, so an rc upgrade that
// moves an internal export cannot break registration.
//
// Writes: the store lives at `<workspace>/.research/literature`, the same `.research` tree
// the rest of Research Mode uses, and `.research/` is already git-ignored. Payload bytes go
// through node:fs (ctx.fs has no binary write), so this bundle refuses to run at all unless
// the resolved store root is provably inside the workspace — the containment check is what
// makes a plain-fs write acceptable here.
import { searchOpenAlex, searchArxiv, searchCrossref, resolveDoiHandle, searchOsf, readLandingPage } from './lib/sources.js'
import { defaultDeps, discover, runOne } from './lib/pipeline.js'
import { openStore, readRecord, storeStatus } from './lib/store.js'
import { verifyMetadata } from './lib/verify.js'
import { join } from 'node:path'

export const name = 'research-literature'
export const inject = ['tools']

const OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value) }],
}

const MAX_TEXT = 200_000

function asText(value) {
  const text = JSON.stringify(value, null, 2)
  if (text.length <= MAX_TEXT) return text
  return JSON.stringify({ truncated: true, chars: text.length, note: `output truncated at ${MAX_TEXT} chars`, preview: text.slice(0, MAX_TEXT) }, null, 2)
}

function tool(name, description, properties, required, run, concurrencySafe = false) {
  return {
    name,
    description,
    parameters: { type: 'object', additionalProperties: false, properties, required },
    output: OUTPUT,
    isConcurrencySafe: () => concurrencySafe,
    async execute(args, exec) {
      return asText(await run(args ?? {}, exec))
    },
  }
}

const LOOKUP_PROPS = {
  query: { type: 'string', description: 'Free-text search. Use this or exactly one identifier.' },
  doi: { type: 'string', description: 'Exact DOI, with or without the https://doi.org/ prefix.' },
  arxivId: { type: 'string', description: 'arXiv identifier, e.g. 2403.14702 or 2403.14702v1.' },
  osfId: { type: 'string', description: 'SocArXiv/OSF preprint id, e.g. 7pmzb_v1.' },
  url: { type: 'string', description: 'Article landing page URL whose citation_* meta tags describe the work.' },
  mailto: { type: 'string', description: 'Optional contact for the OpenAlex polite pool.' },
  limit: { type: 'number', description: 'Candidates per channel, 1-25; default 8.' },
}

function lookupFrom(args) {
  const lookup = {}
  for (const key of ['query', 'doi', 'arxivId', 'osfId', 'url']) {
    if (typeof args[key] === 'string' && args[key].trim() !== '') lookup[key] = args[key].trim()
  }
  return lookup
}

async function workspaceRoot(exec) {
  const service = workingDirectoryGetter()
  if (!service || typeof service.ensure !== 'function') throw new Error('research-literature: the session working-directory provider is unavailable')
  if (!exec?.agent) throw new Error('research-literature: this tool requires a session agent')
  const cwd = await service.ensure(exec.agent, exec.signal)
  const match = String(cwd).match(/^(.*)[/\\]\.research[/\\]projects[/\\][^/\\]+$/)
  return match ? match[1] : cwd
}

let workingDirectoryGetter = () => undefined

async function storeRootFor(exec) {
  const workspace = await workspaceRoot(exec)
  const root = join(workspace, '.research', 'literature')
  return { workspace, root }
}

const DISCOVER = tool(
  'research_literature_discover',
  'Discover a work across independent channels: OpenAlex, arXiv, Crossref, doi.org handle registry, SocArXiv/OSF preprints, and a supplied landing page\'s citation_* tags. Read-only (metadata only, no download). A keyword query is ranked by RELEVANCE — topic, object, method, source type and time, each scored separately with its evidence — never by whether the work is downloadable; availability is reported in its own field next to every candidate and never enters the score. A high-relevance work with no open full text stays at its relevance position. Candidates whose script cannot be compared with the query are returned in a separate labelled block instead of being sorted as if they were irrelevant.',
  LOOKUP_PROPS,
  [],
  async (args) => {
    const lookup = lookupFrom(args)
    const result = await discover(lookup, defaultDeps(), { mailto: args.mailto, limit: args.limit })
    const ranking = result.ranking ?? null
    return {
      lookup,
      error: result.error,
      channels: result.channels,
      steps: result.steps,
      candidateCount: result.candidates.length,
      ranking: ranking
        ? {
            sort: ranking.sort,
            measurable: ranking.measurable,
            notMeasurable: ranking.notMeasurable,
            used: ranking.rankingUsed,
            ignored: ranking.rankingIgnored,
          }
        : null,
      candidates: result.candidates.slice(0, 25).map((candidate) => ({
        relevance: candidate.relevance ?? null,
        relevanceRank: candidate.relevanceRank ?? null,
        relevanceParts: candidate.relevanceDimensions ?? null,
        relevanceReasons: candidate.relevanceReasons ?? null,
        availability: candidate.availability ?? null,
        comparability: candidate.comparability ?? null,
        title: candidate.title,
        authors: candidate.authors,
        year: candidate.year,
        venue: candidate.venue,
        doi: candidate.doi,
        arxivId: candidate.arxivId,
        osfId: candidate.osfId,
        landingUrl: candidate.landingUrl,
        pdfUrl: candidate.pdfUrl,
        isOa: candidate.isOa,
        oaStatus: candidate.oaStatus,
        versionType: candidate.versionType,
        channels: candidate.channels,
        // The W05 acquisition-priority number, kept for continuity and labelled as what it is.
        legacyAvailabilityScore: candidate.score,
      })),
      note: 'Metadata only. Nothing was downloaded or written. A declared pdfUrl is a claim by the metadata source, not a verified file. `availability` describes what could be fetched and is not part of `relevance`.',
    }
  },
  true,
)

const VERIFY = tool(
  'research_literature_verify',
  'Verify the identity of one work without downloading anything: checks title/year/authors/a stable identifier, asks doi.org whether the DOI is registered, and cross-checks Crossref. Read-only. Returns the individual checks, warnings and whether the result reached METADATA_VERIFIED.',
  LOOKUP_PROPS,
  [],
  async (args) => {
    const lookup = lookupFrom(args)
    const deps = defaultDeps()
    const discovery = await discover(lookup, deps, { mailto: args.mailto, limit: args.limit })
    if (discovery.error) return { lookup, status: 'FAILED', error: discovery.error, channels: discovery.channels }
    const candidate = discovery.candidates.sort((left, right) => (right.score ?? 0) - (left.score ?? 0))[0]
    if (!candidate) return { lookup, status: 'FAILED', error: { reason: 'no_candidates' }, channels: discovery.channels }
    const verification = await verifyMetadata(candidate, deps)
    return {
      lookup,
      status: verification.status,
      identity: verification.identity,
      checks: verification.checks,
      warnings: verification.warnings,
      reasons: verification.reasons,
      doiHandle: verification.doiHandle,
      channels: discovery.channels,
      note: 'A verified DOI is not a full text. Use research_literature_fetch or _ingest for that.',
    }
  },
  true,
)

const FETCH = tool(
  'research_literature_fetch',
  'Download and structurally validate the open full text of one work, without writing a store record. Compliant only: arXiv PDFs, OSF preprint files, OA PDFs declared by the metadata source, or a PDF served directly by the DOI resolver. A paywalled work returns RESTRICTED; it is never fetched through credentials. Validates size, PDF/OOXML structure, completeness, gate pages, and whether the work\'s DOI/title appears in the file text. Returns the exact URL, bytes, sha256 and per-step timings.',
  LOOKUP_PROPS,
  [],
  async (args) => {
    const lookup = lookupFrom(args)
    const result = await runOne(lookup, { skipIngest: true, mailto: args.mailto, limit: args.limit })
    return shapeRun(result)
  },
)

const INGEST = tool(
  'research_literature_ingest',
  'Run the whole literature loop for one work and ingest it into the research workspace: discover → verify identity → resolve a compliant full text → download → validate the file → write the record under `.research/literature` with payload, metadata sidecar, sha256 and event log. Duplicate detection is by DOI, then arXiv/OSF id, then normalized title+year; a duplicate reuses the existing record instead of downloading again.',
  LOOKUP_PROPS,
  [],
  async (args, exec) => {
    const { root } = await storeRootFor(exec)
    const lookup = lookupFrom(args)
    const result = await runOne(lookup, { storeRoot: root, mailto: args.mailto, limit: args.limit })
    const shaped = shapeRun(result)
    return { ...shaped, storeRoot: root }
  },
)

const STATUS = tool(
  'research_literature_status',
  'Report the literature store: counts by status, total payload bytes, index hash, recent events, committed records, and any ORPHAN_PAYLOAD left by an interrupted commit. Read-only.',
  {
    recordId: { type: 'string', description: 'Optional record id to read one record\'s full sidecar.' },
    limit: { type: 'number', description: 'Recent events to include, 0-100; default 20.' },
  },
  [],
  async (args, exec) => {
    const { root } = await storeRootFor(exec)
    const store = await openStore(root)
    if (typeof args.recordId === 'string' && args.recordId.trim() !== '') {
      const record = await readRecord(store, args.recordId.trim())
      return { storeRoot: root, recordId: args.recordId.trim(), found: Boolean(record), record }
    }
    const status = await storeStatus(store)
    return {
      storeRoot: root,
      recordCount: status.recordCount,
      orphanCount: status.orphanCount,
      orphans: status.orphans,
      byStatus: status.byStatus,
      payloadBytes: status.payloadBytes,
      indexSha256: status.indexSha256,
      events: { total: status.events.total, tail: status.events.tail.slice(-(Math.min(100, Math.max(0, args.limit ?? 20)))) },
      records: status.records,
    }
  },
  true,
)

function shapeRun(result) {
  return {
    runId: result.runId,
    request: result.request,
    status: result.status,
    reason: result.reason,
    detail: result.detail,
    elapsedMs: result.elapsedMs,
    // Why this work was chosen: relevance for a keyword query, fallback for an identifier
    // lookup. Never "because it was downloadable".
    pickedBy: result.pickedBy,
    ranking: result.ranking,
    identity: result.identity,
    channels: result.channels,
    candidateCount: result.candidateCount,
    candidate: result.candidate,
    variantsSeen: result.variantsSeen,
    dedupe: result.dedupe,
    fulltext: result.fulltext,
    download: result.download,
    verification: result.verification
      ? {
          status: result.verification.status,
          format: result.verification.format,
          bytes: result.verification.bytes,
          evidence: result.verification.evidence,
          checks: result.verification.checks,
          inspection: result.verification.inspection,
          // Graded identity evidence: which signal, and where in the document it was found.
          identityLocator: result.verification.identityLocator ?? null,
          reviewRequired: result.verification.reviewRequired ?? false,
          // Instruction-shaped text in the document itself. Reported, never obeyed.
          contentSafety: result.verification.contentSafety ?? null,
        }
      : null,
    metadata: result.metadata ? { status: result.metadata.status, checks: result.metadata.checks, warnings: result.metadata.warnings, filledFrom: result.metadata.filledFrom } : null,
    record: result.record,
    steps: result.steps,
  }
}

const TOOLS = [DISCOVER, VERIFY, FETCH, INGEST, STATUS]

export function apply(ctx) {
  workingDirectoryGetter = () => (ctx.get ? ctx.get('workingDirectory') : undefined)
  for (const definition of TOOLS) {
    try {
      ctx.effect(() => ctx.tools.register(definition), `research-literature:${definition.name}`)
    } catch (error) {
      // One bad schema must not take the whole profile down.
      ctx.logger?.warn?.(`research-literature: failed to register ${definition.name}: ${String(error)}`)
    }
  }
}

// Re-exported for tests and for the CLI, so both entries share one surface.
export { searchOpenAlex, searchArxiv, searchCrossref, resolveDoiHandle, searchOsf, readLandingPage }
