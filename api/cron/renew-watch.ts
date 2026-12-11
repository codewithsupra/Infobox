import { serverRoute } from '../../src/http/route';
import { renewWatchHandler } from '../../src/routes/cron';

// GET /api/cron/renew-watch: triggered daily by the `crons` entry in vercel.json (Vercel Cron sends GET).
// POST is accepted too so the job can be run by hand with the same Bearer secret.
export default serverRoute(['GET', 'POST'], renewWatchHandler);
