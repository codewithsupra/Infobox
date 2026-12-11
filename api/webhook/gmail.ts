import { serverRoute } from '../../src/http/route';
import { webhookHandler } from '../../src/routes/webhook';

// POST /webhook/gmail (rewritten to this function by vercel.json). Not under /api/v1: Google calls it, not a client.
export default serverRoute(['POST'], webhookHandler);
