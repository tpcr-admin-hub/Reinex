/* eslint-env node */
// GET /api/health/ready: see handler.js. The host accepts only a default export from this file.
import { createHandler } from './handler.js';

export default createHandler();
