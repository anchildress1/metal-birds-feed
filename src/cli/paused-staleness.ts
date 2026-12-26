import { evaluatePausedStaleness } from '../jobs/refresh.js';

// CLI-only shell: the evaluation lives in jobs/refresh.ts where the unit suite exercises it.
await evaluatePausedStaleness();
