import pino from 'pino';
import { config } from './config';
import { safeErr } from './safe-err';

/**
 * The one server logger (skill structured-logging, upstream-tracker#16): JSON lines with level, ISO time, msg,
 * service, errors through safeErr, secrets redacted. It writes to process.stdout so tests can read the
 * lines with a spy on process.stdout.write.
 */
// LOG_LEVEL: fatal, error, warn, info (default), debug, trace or silent; blank or anything else means info.
const level = config().LOG_LEVEL;

export const log = pino(
  {
    level,
    base: { service: 'retriever' },
    formatters: { level: (label) => ({ level: label }) },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [
        'token',
        'password',
        'secret',
        '*.token',
        '*.password',
        'req.headers.authorization',
        'req.headers.cookie',
      ],
      censor: '[redacted]',
    },
    serializers: { err: safeErr },
  },
  process.stdout,
);
