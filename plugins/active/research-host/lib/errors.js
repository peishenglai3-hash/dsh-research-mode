// Error vocabulary for the evidence layer.
//
// `name` stays 'ScienceError' on every subclass on purpose: callers (and this repository's older
// tests) branch on the name, while `code` carries the machine-readable reason. A subclass that
// changed the name would silently change what "handled" means for existing callers.
export class ScienceError extends Error {
  /**
   * @param {string} message human-readable reason, including the subject that failed
   * @param {{ code?: string, retryable?: boolean, cause?: unknown }} [options]
   */
  constructor(message, options = {}) {
    super(message)
    this.name = 'ScienceError'
    if (options.code !== undefined) this.code = options.code
    if (options.retryable !== undefined) this.retryable = options.retryable
    if (options.cause !== undefined) this.cause = options.cause
  }
}

/** A guarded write lost the compare-and-swap. Retryable: the caller must re-read first. */
export const CAS_CONFLICT = 'SCIENCE_CAS_CONFLICT'
/** The (payload, sidecar) pair is incomplete, so reading it as an artifact would be a guess. */
export const TORN_ARTIFACT = 'SCIENCE_TORN_ARTIFACT'
/** The project id is not a single, canonical directory name. */
export const INVALID_PROJECT_ID = 'SCIENCE_INVALID_PROJECT_ID'
/** Content-addressed bytes no longer hash to the name they are stored under. */
export const INTEGRITY_FAILURE = 'SCIENCE_INTEGRITY_FAILURE'

/**
 * @param {string} message
 * @returns {ScienceError} an explicit, retryable CAS conflict
 */
export function casConflict(message) {
  return new ScienceError(message, { code: CAS_CONFLICT, retryable: true })
}

/**
 * @param {string} message
 * @returns {ScienceError} an incomplete artifact pair
 */
export function tornArtifact(message) {
  return new ScienceError(message, { code: TORN_ARTIFACT, retryable: false })
}

/**
 * @param {string} message
 * @returns {ScienceError} bytes that do not match their content address
 */
export function integrityFailure(message) {
  return new ScienceError(message, { code: INTEGRITY_FAILURE, retryable: false })
}

/** True for a host/node fs error that means "this target does not exist". */
export function isMissing(error) {
  return error?.code === 'ENOENT' || error?.code === 'FS_NOT_FOUND' || error?.code === 'ENOTDIR'
}

/** True when a write guard refused the write (stale version or an existing create target). */
export function isGuardRefusal(error) {
  return error?.code === 'FS_STALE_VERSION' || error?.code === 'FS_NOT_OBSERVED'
}
