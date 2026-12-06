import * as logger from 'log-aws-lambda'

// log-aws-lambda registers a process-wide "master log writer" and throws if that
// happens twice. Each Lambda entry point used to call logger() itself, which broke as
// soon as one entry point imported another (admin -> deleteUser -> cleanup -> handler).
// Importing this module instead guarantees a single registration: Node caches modules,
// so the body below runs at most once per process.
logger()
