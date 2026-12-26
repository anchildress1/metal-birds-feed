import { markFeedDeployed } from '../feed/publish.js';

// CLI-only shell: records the deployed feed hash so the next scheduled run skips a redundant redeploy.
await markFeedDeployed(process.argv[2]);
