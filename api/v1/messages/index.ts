import { clientRoute } from '../../../src/http/route';
import { listHandler } from '../../../src/routes/messages';

// GET /api/v1/messages (Bearer JWT)
export default clientRoute(['GET'], listHandler);
