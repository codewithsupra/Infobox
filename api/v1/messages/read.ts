import { clientRoute } from '../../../src/http/route';
import { batchReadHandler } from '../../../src/routes/messages';

// POST /api/v1/messages/read (Bearer JWT): batch mark-as-read
export default clientRoute(['POST'], batchReadHandler);
