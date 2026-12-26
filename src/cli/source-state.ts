import { reportSourceState } from '../jobs/state-report.js';

await reportSourceState(process.argv[2] ?? '');
