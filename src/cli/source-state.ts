import { printSourceStates } from '../jobs/state-report.js';

await printSourceStates(process.argv[2] ?? '');
