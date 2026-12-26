import { planRefresh } from '../config/sources.js';

process.stdout.write(`${JSON.stringify(planRefresh())}\n`);
